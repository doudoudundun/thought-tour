import type { IncomingMessage, ServerResponse } from "node:http";
import { writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import {
  computeCallHierarchy,
  hasSecretPathSegment,
  reconcileReviewAnnotationsWithDiff,
  type CodeGraph,
  type ReviewAnnotationKind,
  type WorkspaceGitDiffScope
} from "@thought-tour/shared";
import {
  DirectoryPickerError,
  pickSystemSaveFilePath,
  type PickDirectoryResult,
  type PickSaveFileOptions
} from "../directory-picker.js";
import { buildGitWalkthroughPlan } from "../git-walkthrough.js";
import { buildRepoOnboardingPlan } from "../onboarding-tour.js";
import {
  buildExternalPatchWalkthrough,
  buildSyntheticPatchGraph,
  parseExternalPatchDiff
} from "../patch-walkthrough.js";
import { parsePrIdentifier, submitGitHubPendingReview } from "../pr-walkthrough.js";
import { validateGitDiffRef, WORKSPACE_GIT_DIFF_SCOPES } from "../session-net-diff.js";
import { InputError, type WorkbenchState } from "../state.js";
import type { WindowSlot } from "../window-manager.js";

export interface TourRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  path: string;
  slot: WindowSlot;
  state: WorkbenchState;
  chatBodyLimit: number;
  isClosing: () => boolean;
  scanWorkspace?: (repoRoot: string) => Promise<CodeGraph>;
  pickSaveFile?: (options: PickSaveFileOptions) => Promise<PickDirectoryResult>;
  getActivePickerAbort: () => AbortController | null;
  setActivePickerAbort: (controller: AbortController | null) => void;
  json: (status: number, body: unknown) => void;
  readJson: (req: IncomingMessage, limit?: number) => Promise<Record<string, unknown>>;
  requiredText: (value: unknown, field: string, max?: number) => string;
  optionalText: (value: unknown, field: string, max?: number) => string | undefined;
  optionalInteger: (value: unknown, field: string, min: number, max?: number) => number | undefined;
  optionalBoolean: (value: unknown, field: string) => boolean | undefined;
  relativeRepositoryPath: (value: unknown) => string | undefined;
}

/**
 * Handles tour generation (Git/PR diff, Zero-Prompt Onboarding), interactive HTML import/export,
 * inline review annotation CRUD, call hierarchy queries, and cross-session search.
 * Returns `true` when the request has been handled.
 */
export async function handleTourRoutes(ctx: TourRouteContext): Promise<boolean> {
  const {
    req,
    res,
    url,
    method,
    path,
    slot,
    state,
    chatBodyLimit,
    isClosing,
    scanWorkspace,
    pickSaveFile,
    getActivePickerAbort,
    setActivePickerAbort,
    json,
    readJson,
    requiredText,
    optionalText,
    optionalInteger,
    optionalBoolean,
    relativeRepositoryPath
  } = ctx;

  if (method === "GET" && path === "/api/graph/call-hierarchy") {
    const graph = state.graph;
    if (!graph) throw new InputError("Select a workspace first", 409);
    const rawFile = url.searchParams.get("file");
    const file = relativeRepositoryPath(rawFile);
    if (!file) throw new InputError("File is outside allowed workspace paths", 403);
    const symbol = requiredText(url.searchParams.get("symbol"), "symbol", 256);
    const rawDepth = url.searchParams.get("depth");
    const maxDepth = rawDepth === null ? 3 : Number(rawDepth);
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 5) {
      throw new InputError("Invalid depth");
    }
    json(200, computeCallHierarchy(graph, file, symbol, { maxDepth }));
    return true;
  }

  if (method === "GET" && path === "/api/sessions/search") {
    const q = (url.searchParams.get("q") ?? "").trim().slice(0, 256);
    const repoRoot = optionalText(url.searchParams.get("repoRoot") ?? undefined, "repoRoot", 4096);
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? 20 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new InputError("Invalid limit");
    json(200, await state.searchSavedSessions(q, { repoRoot, limit }));
    return true;
  }

  if (method === "POST" && path === "/api/tour/git-diff") {
    if (slot.workspaceBusy || slot.startingTask || state.session?.status === "running") {
      throw new InputError("An operation is already running", 409);
    }
    const graph = state.graph;
    if (!graph) throw new InputError("Select a workspace first", 409);
    slot.workspaceBusy = true;
    try {
      const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || Boolean(req.headers["transfer-encoding"]);
      const body = hasBody ? await readJson(req) : {};
      if (!hasBody) req.resume();
      const rawScope = optionalText(body.scope, "scope", 32) ?? "worktree";
      if (!WORKSPACE_GIT_DIFF_SCOPES.has(rawScope as WorkspaceGitDiffScope)) {
        throw new InputError("Invalid git diff scope");
      }
      const scope = rawScope as WorkspaceGitDiffScope;
      const rawRef = optionalText(body.ref, "ref", 128);
      const ref = scope === "ref" ? validateGitDiffRef(rawRef) ?? undefined : undefined;
      if (scope === "ref" && !ref) throw new InputError("Invalid git diff ref");
      const title = optionalText(body.title, "title", 120);
      const maxSteps = optionalInteger(body.maxSteps, "maxSteps", 1, 40);
      const diffResp = await state.getWorkspaceGitDiff({ scope, ref });
      if (!diffResp.available || !diffResp.diff?.files.length) {
        throw new InputError(diffResp.reason || "当前 Git 范围内没有可用的代码改动", 409);
      }
      const plan = buildGitWalkthroughPlan(graph, diffResp, { title, maxSteps });
      const session = await state.newSession(
        {
          title: plan.title,
          task: plan.task,
          repoRoot: graph.repoRoot,
          sourceKind: "git-diff",
          status: "completed"
        },
        plan.steps
      );
      state.refreshDossier(session);
      json(200, { session, summary: plan.summary });
      return true;
    } finally {
      slot.workspaceBusy = false;
    }
  }

  if (method === "POST" && path === "/api/tour/patch") {
    if (slot.workspaceBusy || slot.startingTask || state.session?.status === "running") {
      throw new InputError("An operation is already running", 409);
    }
    slot.workspaceBusy = true;
    try {
      const body = await readJson(req, chatBodyLimit);
      const unifiedDiff = requiredText(body.unifiedDiff, "unifiedDiff", chatBodyLimit);
      const title = optionalText(body.title, "title", 180);
      const repoRootInput = optionalText(body.repoRoot, "repoRoot", 4096);
      const repoName = optionalText(body.repoName, "repoName", 160);
      const refLabel = optionalText(body.refLabel, "refLabel", 160);
      const branch = optionalText(body.branch, "branch", 160);
      const context = optionalText(body.context, "context", 16_000);
      const maxSteps = optionalInteger(body.maxSteps, "maxSteps", 1, 40);

      const diffResp = parseExternalPatchDiff(unifiedDiff, state.redact, { branch, refLabel });
      if (!diffResp.available || !diffResp.diff?.files.length) {
        throw new InputError(diffResp.reason || "传入的 Patch 中没有可用的代码改动", 400);
      }

      let effectiveGraph: CodeGraph | null = null;
      let usedLocalRepo = false;
      if (repoRootInput && scanWorkspace) {
        const resolvedRoot = resolve(repoRootInput);
        const fast = await state.resolveGraphFast(resolvedRoot, {
          scanner: scanWorkspace,
          fallbackGraph: () =>
            buildSyntheticPatchGraph(diffResp.diff!.files, {
              repoRoot: resolvedRoot,
              repoName: repoName || basename(resolvedRoot) || title
            }),
          budgetMs: 180
        });
        if (fast.graph) {
          if (!fast.reused) {
            await state.setGraph(fast.graph, { cacheGraph: !fast.provisional });
          }
          effectiveGraph = fast.graph;
          usedLocalRepo = true;
        }
      }

      if (!effectiveGraph) {
        const synthetic = buildSyntheticPatchGraph(diffResp.diff.files, {
          repoRoot: "",
          repoName: repoName || title
        });
        await state.setGraph(synthetic);
        effectiveGraph = synthetic;
      }

      const plan = buildExternalPatchWalkthrough(
        effectiveGraph,
        diffResp,
        { title, context, maxSteps },
        state.redact
      );
      const session = await state.newSession(
        {
          title: plan.title,
          task: plan.task,
          repoRoot: effectiveGraph.repoRoot,
          sourceKind: "git-diff",
          status: "completed"
        },
        plan.steps
      );

      let importedAnnotationCount = 0;
      const rawAnnotations = Array.isArray(body.annotations) ? body.annotations.slice(0, 60) : [];
      const validKinds = new Set<ReviewAnnotationKind>(["bug", "risk", "question", "suggestion"]);
      const stepByFile = new Map<string, number>();
      for (const step of session.steps) {
        if (step.primaryFile && !stepByFile.has(step.primaryFile)) {
          stepByFile.set(step.primaryFile, step.index);
        }
      }

      for (const rawItem of rawAnnotations) {
        if (!rawItem || typeof rawItem !== "object") continue;
        const item = rawItem as Record<string, unknown>;
        const rawFile = typeof item.file === "string" ? item.file.trim().replace(/\\/g, "/").replace(/^\/+/, "") : "";
        const rawComment = typeof item.comment === "string" ? item.comment.trim() : "";
        if (!rawFile || !rawComment || rawFile.includes("..") || hasSecretPathSegment(rawFile)) {
          continue;
        }
        const startLine = Number.isFinite(Number(item.startLine)) && Number(item.startLine) >= 1
          ? Math.floor(Number(item.startLine))
          : 1;
        const endLine = Number.isFinite(Number(item.endLine)) && Number(item.endLine) >= startLine
          ? Math.floor(Number(item.endLine))
          : startLine;
        const rawKind = typeof item.kind === "string" ? item.kind : "question";
        const kind: ReviewAnnotationKind = validKinds.has(rawKind as ReviewAnnotationKind)
          ? (rawKind as ReviewAnnotationKind)
          : "question";
        const author = typeof item.author === "string" && item.author.trim()
          ? item.author.trim().slice(0, 64)
          : undefined;
        try {
          state.addReviewAnnotation(session, {
            file: rawFile,
            startLine,
            endLine,
            kind,
            comment: rawComment,
            stepIndex: stepByFile.get(rawFile),
            ...(author ? { author } : {})
          });
          importedAnnotationCount += 1;
        } catch {
          // Skip invalid annotation entries without failing patch import.
        }
      }

      state.refreshDossier(session);
      json(200, {
        session,
        summary: plan.summary,
        usedLocalRepo,
        repoRoot: effectiveGraph.repoRoot,
        importedAnnotationCount
      });
      return true;
    } finally {
      slot.workspaceBusy = false;
    }
  }

  if (method === "POST" && path === "/api/tour/onboarding") {
    if (slot.workspaceBusy || slot.startingTask || state.session?.status === "running") {
      throw new InputError("An operation is already running", 409);
    }
    const graph = state.graph;
    if (!graph) throw new InputError("Select a workspace first", 409);
    slot.workspaceBusy = true;
    try {
      const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || Boolean(req.headers["transfer-encoding"]);
      const body = hasBody ? await readJson(req) : {};
      if (!hasBody) req.resume();
      const title = optionalText(body.title, "title", 120);
      const maxSteps = optionalInteger(body.maxSteps, "maxSteps", 1, 24);
      const plan = buildRepoOnboardingPlan(graph, { title, maxSteps });
      const session = await state.newSession(
        {
          title: plan.title,
          task: plan.task,
          repoRoot: graph.repoRoot,
          sourceKind: "onboarding-tour",
          status: "completed"
        },
        plan.steps
      );
      state.refreshDossier(session);
      json(200, { session, summary: plan.summary });
      return true;
    } finally {
      slot.workspaceBusy = false;
    }
  }

  if (method === "POST" && path === "/api/session/import-html") {
    if (slot.workspaceBusy || slot.startingTask || state.session?.status === "running") {
      throw new InputError("An operation is already running", 409);
    }
    slot.workspaceBusy = true;
    try {
      const body = await readJson(req, chatBodyLimit);
      const html = requiredText(body.html, "html", chatBodyLimit);
      const filename = optionalText(body.filename, "filename", 260);
      const mergeIntoCurrent = body.mergeIntoCurrent === undefined
        ? undefined
        : optionalBoolean(body.mergeIntoCurrent, "mergeIntoCurrent");
      await state.refreshProviders();
      const result = await state.importInteractiveHtml(html, { filename, mergeIntoCurrent });
      json(200, result);
      return true;
    } finally {
      slot.workspaceBusy = false;
    }
  }

  if (method === "POST" && path === "/api/export/save-html") {
    if (getActivePickerAbort()) {
      throw new InputError("系统文件对话框已打开，请先在弹窗中完成或取消操作", 409);
    }
    const body = await readJson(req, chatBodyLimit);
    const html = requiredText(body.html, "html", chatBodyLimit);
    const rawFilename = optionalText(body.filename, "filename", 200) ?? "thought-tour-walkthrough.html";
    const safeName = basename(rawFilename).replace(/[\\/:*?"<>|\0]/g, "-") || "thought-tour-walkthrough.html";
    const defaultFilename = /\.html?$/i.test(safeName) ? safeName : `${safeName}.html`;
    const abortController = new AbortController();
    setActivePickerAbort(abortController);
    req.setTimeout(0);
    res.setTimeout(0);
    const onClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    req.once("aborted", onClose);
    res.once("close", onClose);
    try {
      const picker = pickSaveFile ?? pickSystemSaveFilePath;
      const picked = await picker({
        defaultFilename,
        initialDir: state.graph?.repoRoot,
        title: "导出离线交互式 HTML 导览",
        signal: abortController.signal
      });
      if (isClosing() || res.writableEnded) return true;
      if (picked.canceled || !picked.path) {
        json(200, { canceled: true });
        return true;
      }
      const targetPath = /\.html?$/i.test(picked.path) ? picked.path : `${picked.path}.html`;
      await writeFile(targetPath, html, "utf8");
      json(200, { savedPath: targetPath, canceled: false });
      return true;
    } catch (err) {
      if (err instanceof DirectoryPickerError) {
        json(err.statusCode, { error: err.message, ...(err.code ? { code: err.code } : {}) });
        return true;
      }
      throw err;
    } finally {
      req.off("aborted", onClose);
      res.off("close", onClose);
      if (getActivePickerAbort() === abortController) setActivePickerAbort(null);
    }
  }

  if (method === "POST" && path === "/api/session/reviews") {
    const session = state.session;
    if (!session) throw new InputError("No active session", 404);
    const body = await readJson(req);
    const file = relativeRepositoryPath(body.file);
    if (!file) throw new InputError("File is outside allowed workspace paths", 403);
    const startLine = optionalInteger(body.startLine, "startLine", 1);
    const endLine = optionalInteger(body.endLine, "endLine", 1) ?? startLine;
    if (startLine === undefined || endLine === undefined || endLine < startLine) {
      throw new InputError("Invalid review line range");
    }
    const kindRaw = optionalText(body.kind, "kind", 32) ?? "risk";
    if (!["bug", "risk", "question", "suggestion"].includes(kindRaw)) {
      throw new InputError("Invalid review kind");
    }
    const comment = requiredText(body.comment, "comment", 8_000);
    const codeSnippet = optionalText(body.codeSnippet, "codeSnippet", 8_000);
    const stepIndex = optionalInteger(body.stepIndex, "stepIndex", 0, 10_000);
    const author = optionalText(body.author, "author", 64);
    json(
      200,
      state.addReviewAnnotation(session, {
        file,
        startLine,
        endLine,
        kind: kindRaw as ReviewAnnotationKind,
        comment,
        codeSnippet,
        stepIndex,
        author
      })
    );
    return true;
  }

  const reviewToggleMatch = /^\/api\/session\/reviews\/([^/]+)\/toggle$/.exec(path);
  if (reviewToggleMatch && method === "POST") {
    const session = state.session;
    if (!session) throw new InputError("No active session", 404);
    let id: string;
    try { id = decodeURIComponent(reviewToggleMatch[1]); }
    catch { throw new InputError("Invalid review ID"); }
    const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || Boolean(req.headers["transfer-encoding"]);
    const body = hasBody ? await readJson(req) : {};
    if (!hasBody) req.resume();
    const resolved = body.resolved === undefined ? undefined : optionalBoolean(body.resolved, "resolved");
    json(200, { reviewAnnotations: state.toggleReviewAnnotation(session, id, resolved) });
    return true;
  }

  const reviewDeleteMatch = /^\/api\/session\/reviews\/([^/]+)$/.exec(path);
  if (reviewDeleteMatch && method === "DELETE") {
    const session = state.session;
    if (!session) throw new InputError("No active session", 404);
    let id: string;
    try { id = decodeURIComponent(reviewDeleteMatch[1]); }
    catch { throw new InputError("Invalid review ID"); }
    json(200, { reviewAnnotations: state.deleteReviewAnnotation(session, id) });
    return true;
  }

  if (method === "GET" && path === "/api/session/reviews/reconcile") {
    const session = state.session;
    if (!session) throw new InputError("No active session", 404);
    const graph = state.graph;
    if (!graph) throw new InputError("Select a workspace first", 409);
    const rawScope = optionalText(url.searchParams.get("scope") ?? undefined, "scope", 32);
    const scopeExplicit = Boolean(rawScope);
    const scope = (rawScope ?? "worktree") as WorkspaceGitDiffScope;
    if (!WORKSPACE_GIT_DIFF_SCOPES.has(scope)) {
      throw new InputError("Invalid git diff scope");
    }
    const rawRef = optionalText(url.searchParams.get("ref") ?? undefined, "ref", 128);
    const ref = scope === "ref" ? validateGitDiffRef(rawRef) ?? undefined : undefined;
    if (scope === "ref" && !ref) throw new InputError("Invalid git diff ref");

    let diffResp = await state.getWorkspaceGitDiff({ scope, ref });
    if ((!diffResp.available || !diffResp.diff?.files.length) && scope === "worktree" && !scopeExplicit) {
      const headFallback = await state.getWorkspaceGitDiff({ scope: "head" });
      if (headFallback.available && headFallback.diff?.files.length) {
        diffResp = headFallback;
      }
    }
    const report = reconcileReviewAnnotationsWithDiff(
      session.reviewAnnotations ?? [],
      diffResp.diff?.files ?? [],
      { scope: diffResp.scope, ref: diffResp.ref }
    );
    json(200, {
      report,
      diffAvailable: diffResp.available,
      ...(diffResp.reason ? { reason: diffResp.reason } : {})
    });
    return true;
  }

  if (method === "POST" && path === "/api/session/reviews/resolve-batch") {
    const session = state.session;
    if (!session) throw new InputError("No active session", 404);
    const body = await readJson(req);
    if (!Array.isArray(body.ids) || body.ids.length > 200) {
      throw new InputError("Invalid ids array");
    }
    const ids = body.ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0 && id.length <= 120);
    const resolved = body.resolved === undefined ? true : Boolean(optionalBoolean(body.resolved, "resolved"));
    json(200, state.resolveReviewAnnotationsBatch(session, ids, resolved));
    return true;
  }

  if (method === "POST" && path === "/api/pr/pending-review") {
    const session = state.session;
    if (!session) throw new InputError("No active session", 404);
    const repoRoot = state.graph?.repoRoot || session.repoRoot;
    if (!repoRoot) throw new InputError("Select a workspace first", 409);
    const body = await readJson(req);
    const prRef = requiredText(body.prRef, "prRef", 256);
    if (!parsePrIdentifier(prRef)) {
      throw new InputError("无效的 GitHub PR 编号或链接");
    }
    const dryRun = body.dryRun === undefined ? false : Boolean(optionalBoolean(body.dryRun, "dryRun"));
    const result = await submitGitHubPendingReview(
      repoRoot,
      prRef,
      session.reviewAnnotations ?? [],
      state.redact,
      { sessionTitle: session.title, dryRun }
    );
    json(200, result);
    return true;
  }

  if (method === "POST" && path === "/api/steps/narrate-cancel") {
    const session = state.session;
    if (!session) throw new InputError("No active session", 404);
    const resetCount = state.cancelNarrationQueue(session);
    json(200, { ok: true, resetCount });
    return true;
  }

  return false;
}
