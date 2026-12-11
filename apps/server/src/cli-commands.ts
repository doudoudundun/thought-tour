import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { scanCodeGraph } from "@thought-tour/code-graph";
import { DEFAULT_DISSECTION_SKILL_ID, loadDissectionSkills, NarratorEngine, resolveDissectionSkill } from "@thought-tour/narrator";
import {
  buildInteractiveTourHtml,
  hasSecretPathSegment,
  safeInteractiveHtmlSlug,
  type CodeGraph,
  type TourSession
} from "@thought-tour/shared";
import { readRepositoryText } from "@thought-tour/trace-ingest";
import type { CliOptions } from "./cli-options.js";
import { buildGitWalkthroughPlan } from "./git-walkthrough.js";
import { buildRepoOnboardingPlan } from "./onboarding-tour.js";
import {
  resolvePrDiffAndMetadata,
  submitGitHubPendingReview,
  type SubmitGitHubPendingReviewResult
} from "./pr-walkthrough.js";
import { SecretVault } from "./secrets.js";
import type { ThoughtTourServer } from "./server.js";
import { SessionHistory } from "./session-history.js";
import { buildWorkspaceGitDiff } from "./session-net-diff.js";
import { resolveDefaultSkillsDir } from "./shared-hub.js";
import { WorkbenchState } from "./state.js";

export interface HeadlessExportResult {
  mode: "diff" | "session" | "onboarding" | "pr";
  outputPath: string;
  bytes: number;
  title: string;
  stepCount: number;
  fileCount: number;
  llmNarratedSteps?: number;
  scope?: string;
  ref?: string;
  prNumber?: number;
}

export interface CliStartupSessionResult {
  summary: string;
  sessionId?: string;
}

function resolveSessionsDir(configPath?: string): string {
  if (configPath) return join(dirname(configPath), "sessions");
  return join(homedir(), ".thought-tour", "sessions");
}

async function loadSecretVault(configPath?: string): Promise<SecretVault> {
  const vault = new SecretVault();
  const cfgPath = configPath ?? join(homedir(), ".thought-tour", "config.json");
  try {
    const raw = await readFile(cfgPath, "utf8");
    const parsed = JSON.parse(raw) as {
      actor?: { apiKey?: string; headers?: Record<string, string> };
      narrator?: { apiKey?: string; headers?: Record<string, string> };
    };
    const values: string[] = [];
    for (const ep of [parsed.actor, parsed.narrator]) {
      if (typeof ep?.apiKey === "string" && ep.apiKey) values.push(ep.apiKey);
      if (ep?.headers && typeof ep.headers === "object") {
        for (const v of Object.values(ep.headers)) {
          if (typeof v === "string" && v) values.push(v);
        }
      }
    }
    vault.add(values);
  } catch {
    // Best-effort config load for redaction.
  }
  return vault;
}

async function collectFileSnippets(
  repoRoot: string,
  steps: TourSession["steps"],
  redact: (value: string) => string
): Promise<Map<string, string>> {
  const snippets = new Map<string, string>();
  if (!repoRoot) return snippets;
  const repoOk = await stat(repoRoot)
    .then((s) => s.isDirectory())
    .catch(() => false);
  if (!repoOk) return snippets;

  const uniqueFiles = [
    ...new Set(
      steps
        .map((s) => s.primaryFile)
        .filter((f): f is string => typeof f === "string" && f.length > 0 && !hasSecretPathSegment(f))
    )
  ].slice(0, 30);

  await Promise.all(
    uniqueFiles.map(async (relPath) => {
      try {
        const file = await readRepositoryText(repoRoot, relPath);
        snippets.set(relPath, redact(file.content));
      } catch {
        // Ignore files outside repo or deleted in the current checkout.
      }
    })
  );
  return snippets;
}

async function enrichExportSessionWithLlm(
  session: TourSession,
  graph: CodeGraph | null,
  options: CliOptions
): Promise<{ session: TourSession; llmNarratedSteps: number }> {
  const tmpSessionsDir = await mkdtemp(join(tmpdir(), "tt-export-narrate-"));
  let state: WorkbenchState | null = null;
  try {
    state = await WorkbenchState.create({
      configPath: options.configPath,
      skillsDir: options.skillsDir,
      sessionsDir: tmpSessionsDir
    });
    if (graph) state.graph = graph;
    state.session = session;
    const indices = session.steps
      .filter((s) => s.narrator.source !== "llm")
      .map((s) => s.index);
    const controller = new AbortController();
    const concurrency = 3;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, indices.length) }, async () => {
      while (cursor < indices.length) {
        const idx = indices[cursor++];
        await state!.narrate(session, idx, controller.signal).catch(() => undefined);
      }
    });
    await Promise.all(workers);
    await state.analyzeSession(session, true).catch(() => undefined);
    const safeSession = state.safe(session);
    const llmNarratedSteps = safeSession.steps.filter((s) => s.narrator.source === "llm").length;
    return { session: safeSession, llmNarratedSteps };
  } finally {
    await state?.close({ disposeGlobalPools: true }).catch(() => undefined);
    await rm(tmpSessionsDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Generates a self-contained offline interactive HTML walkthrough without starting
 * an HTTP server or opening a browser. Ideal for CI pipelines and PR reviews.
 */
export async function runHeadlessExport(options: CliOptions): Promise<HeadlessExportResult> {
  const vault = await loadSecretVault(options.configPath);
  const theme = options.theme ?? "dark";
  let session: TourSession;
  let graph: CodeGraph | null = null;
  let mode: HeadlessExportResult["mode"] = "diff";
  let usedScope: string | undefined;
  let usedRef: string | undefined;
  let prNumber: number | undefined;

  if (options.sessionId) {
    mode = "session";
    const history = new SessionHistory(resolveSessionsDir(options.configPath));
    let targetId = options.sessionId;
    if (targetId === "latest") {
      const list = await history.list();
      if (!list.length) {
        throw new Error("未找到任何已保存的历史导览会话。");
      }
      targetId = list[0].id;
    }
    const loaded = await history.load(targetId);
    if (!loaded) {
      throw new Error(`未找到 ID 为 "${options.sessionId}" 的历史导览会话。`);
    }
    session = vault.safe(loaded);
    if (session.repoRoot) {
      const repoOk = await stat(session.repoRoot)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (repoOk) {
        graph = await scanCodeGraph(session.repoRoot).catch(() => null);
      }
    }
  } else if (options.onboard) {
    mode = "onboarding";
    const repoRoot = options.repoRoot ?? resolve(".");
    const repoOk = await stat(repoRoot)
      .then((s) => s.isDirectory())
      .catch(() => false);
    if (!repoOk) {
      throw new Error(`代码库目录不存在：${repoRoot}`);
    }
    graph = await scanCodeGraph(repoRoot);
    const plan = buildRepoOnboardingPlan(graph, {
      title: options.title,
      maxSteps: options.maxSteps
    });
    const now = new Date().toISOString();
    const rawSession: TourSession = {
      id: randomUUID(),
      title: plan.title,
      task: plan.task,
      sourceKind: "onboarding-tour",
      repoRoot: graph.repoRoot,
      status: "completed",
      steps: plan.steps,
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: now,
      updatedAt: now
    };
    const narrator = new NarratorEngine();
    const skills = await loadDissectionSkills(options.skillsDir ?? resolveDefaultSkillsDir());
    const skill = resolveDissectionSkill(skills, DEFAULT_DISSECTION_SKILL_ID);
    rawSession.dossier = narrator.analyzeSessionInstant({
      session: { task: rawSession.task, steps: rawSession.steps },
      skill,
      graph,
      language: "zh"
    });
    session = vault.safe(rawSession);
  } else if (options.prRef) {
    mode = "pr";
    const repoRoot = options.repoRoot ?? resolve(".");
    const repoOk = await stat(repoRoot)
      .then((s) => s.isDirectory())
      .catch(() => false);
    if (!repoOk) {
      throw new Error(`代码库目录不存在：${repoRoot}`);
    }
    graph = await scanCodeGraph(repoRoot);
    const { diffResp, pr } = await resolvePrDiffAndMetadata(repoRoot, options.prRef, vault.redact);
    prNumber = pr.number;
    usedScope = diffResp.scope;
    usedRef = diffResp.ref;
    const plan = buildGitWalkthroughPlan(graph, diffResp, {
      title: options.title ?? `PR #${pr.number} · ${pr.title}`,
      maxSteps: options.maxSteps
    });
    const now = new Date().toISOString();
    const prTask = pr.url
      ? `审查 GitHub PR #${pr.number}「${pr.title}」（${pr.url}）`
      : `审查 GitHub PR #${pr.number}「${pr.title}」`;
    const rawSession: TourSession = {
      id: randomUUID(),
      title: plan.title,
      task: prTask,
      sourceKind: "git-diff",
      repoRoot: graph.repoRoot,
      status: "completed",
      steps: plan.steps,
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: now,
      updatedAt: now
    };
    const narrator = new NarratorEngine();
    const skills = await loadDissectionSkills(options.skillsDir ?? resolveDefaultSkillsDir());
    const skill = resolveDissectionSkill(skills, DEFAULT_DISSECTION_SKILL_ID);
    rawSession.dossier = narrator.analyzeSessionInstant({
      session: { task: rawSession.task, steps: rawSession.steps },
      skill,
      graph,
      language: "zh"
    });
    session = vault.safe(rawSession);
  } else {
    const repoRoot = options.repoRoot ?? resolve(".");
    const repoOk = await stat(repoRoot)
      .then((s) => s.isDirectory())
      .catch(() => false);
    if (!repoOk) {
      throw new Error(`代码库目录不存在：${repoRoot}`);
    }

    graph = await scanCodeGraph(repoRoot);
    const scope = options.diffScope ?? "worktree";
    let diffResp = await buildWorkspaceGitDiff(
      repoRoot,
      { scope, ref: options.diffRef },
      vault.redact
    );

    if (
      (!diffResp.available || !diffResp.diff?.files.length) &&
      scope === "worktree" &&
      !options.diffScopeExplicit
    ) {
      const headFallback = await buildWorkspaceGitDiff(repoRoot, { scope: "head" }, vault.redact);
      if (headFallback.available && headFallback.diff?.files.length) {
        diffResp = headFallback;
      }
    }

    if (!diffResp.available || !diffResp.diff?.files.length) {
      throw new Error(diffResp.reason || "当前 Git 范围内没有可用于导出的代码改动。");
    }

    usedScope = diffResp.scope;
    usedRef = diffResp.ref;
    const plan = buildGitWalkthroughPlan(graph, diffResp, {
      title: options.title,
      maxSteps: options.maxSteps
    });
    const now = new Date().toISOString();
    const rawSession: TourSession = {
      id: randomUUID(),
      title: plan.title,
      task: plan.task,
      sourceKind: "git-diff",
      repoRoot: graph.repoRoot,
      status: "completed",
      steps: plan.steps,
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: now,
      updatedAt: now
    };
    const narrator = new NarratorEngine();
    const skills = await loadDissectionSkills(options.skillsDir ?? resolveDefaultSkillsDir());
    const skill = resolveDissectionSkill(skills, DEFAULT_DISSECTION_SKILL_ID);
    rawSession.dossier = narrator.analyzeSessionInstant({
      session: { task: rawSession.task, steps: rawSession.steps },
      skill,
      graph,
      language: "zh"
    });
    session = vault.safe(rawSession);
  }

  let llmNarratedSteps: number | undefined;
  if (options.narrate) {
    const enriched = await enrichExportSessionWithLlm(session, graph, options);
    session = vault.safe(enriched.session);
    llmNarratedSteps = enriched.llmNarratedSteps;
  }

  const snippets = await collectFileSnippets(session.repoRoot, session.steps, vault.redact);
  const defaultName = `${safeInteractiveHtmlSlug(session.title || session.task || "thought-tour")}-interactive-tour.html`;
  const outputPath = options.outputPath ?? resolve(defaultName);
  const html = buildInteractiveTourHtml(session, {
    graph,
    fileSnippets: snippets,
    theme,
    suggestedFilename: basename(outputPath)
  });

  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, html, "utf8");
  const touchedFiles = new Set(session.steps.map((s) => s.primaryFile).filter(Boolean));

  return {
    mode,
    outputPath,
    bytes: Buffer.byteLength(html, "utf8"),
    title: session.title,
    stepCount: session.steps.length,
    fileCount: touchedFiles.size,
    ...(llmNarratedSteps !== undefined ? { llmNarratedSteps } : {}),
    ...(usedScope ? { scope: usedScope } : {}),
    ...(usedRef ? { ref: usedRef } : {}),
    ...(prNumber !== undefined ? { prNumber } : {})
  };
}

/**
 * Hydrates an initial live session on a freshly started ThoughtTour server
 * for `thought-tour diff` or `thought-tour import <file.html>`.
 */
export async function prepareCliStartupSession(
  service: ThoughtTourServer,
  options: CliOptions
): Promise<CliStartupSessionResult | null> {
  if (options.command === "diff") {
    const graph = service.state.graph;
    if (!graph) {
      throw new Error("未加载代码库，请不要对 thought-tour diff 使用 --no-scan。");
    }
    const scope = options.diffScope ?? "worktree";
    let diffResp = await service.state.getWorkspaceGitDiff({
      scope,
      ref: options.diffRef
    });
    if (
      (!diffResp.available || !diffResp.diff?.files.length) &&
      scope === "worktree" &&
      !options.diffScopeExplicit
    ) {
      const headFallback = await service.state.getWorkspaceGitDiff({ scope: "head" });
      if (headFallback.available && headFallback.diff?.files.length) {
        diffResp = headFallback;
      }
    }
    if (!diffResp.available || !diffResp.diff?.files.length) {
      throw new Error(diffResp.reason || "当前 Git 范围内没有可用的代码改动。");
    }
    const plan = buildGitWalkthroughPlan(graph, diffResp, {
      title: options.title,
      maxSteps: options.maxSteps
    });
    const session = await service.state.newSession(
      {
        title: plan.title,
        task: plan.task,
        repoRoot: graph.repoRoot,
        sourceKind: "git-diff",
        status: "completed"
      },
      plan.steps
    );
    service.state.refreshDossier(session);
    return {
      sessionId: session.id,
      summary: `已生成 Git/PR 拓扑导览：${session.title}（${session.steps.length} 步，+${plan.summary.totalAdditions}/-${plan.summary.totalDeletions}）`
    };
  }

  if (options.command === "onboard") {
    const graph = service.state.graph;
    if (!graph) {
      throw new Error("未加载代码库，请不要对 thought-tour onboard 使用 --no-scan。");
    }
    const plan = buildRepoOnboardingPlan(graph, {
      title: options.title,
      maxSteps: options.maxSteps
    });
    const session = await service.state.newSession(
      {
        title: plan.title,
        task: plan.task,
        repoRoot: graph.repoRoot,
        sourceKind: "onboarding-tour",
        status: "completed"
      },
      plan.steps
    );
    service.state.refreshDossier(session);
    return {
      sessionId: session.id,
      summary: `已生成仓库入门导览：${session.title}（${session.steps.length} 步，覆盖 ${plan.summary.coveredModules.length} 个核心模块）`
    };
  }

  if (options.command === "pr") {
    const graph = service.state.graph;
    if (!graph) {
      throw new Error("未加载代码库，请不要对 thought-tour pr 使用 --no-scan。");
    }
    if (!options.prRef) {
      throw new Error("缺少 GitHub PR 编号或链接。");
    }
    const { diffResp, pr } = await resolvePrDiffAndMetadata(
      graph.repoRoot,
      options.prRef,
      service.state.redact
    );
    const plan = buildGitWalkthroughPlan(graph, diffResp, {
      title: options.title ?? `PR #${pr.number} · ${pr.title}`,
      maxSteps: options.maxSteps
    });
    const prTask = pr.url
      ? `审查 GitHub PR #${pr.number}「${pr.title}」（${pr.url}）`
      : `审查 GitHub PR #${pr.number}「${pr.title}」`;
    const session = await service.state.newSession(
      {
        title: plan.title,
        task: prTask,
        repoRoot: graph.repoRoot,
        sourceKind: "git-diff",
        status: "completed"
      },
      plan.steps
    );
    service.state.refreshDossier(session);
    return {
      sessionId: session.id,
      summary: `已生成 GitHub PR #${pr.number} 拓扑导览：${session.title}（${session.steps.length} 步，+${plan.summary.totalAdditions}/-${plan.summary.totalDeletions}）`
    };
  }

  if (options.command === "import") {
    if (!options.importHtmlPath) {
      throw new Error("缺少要导入的 HTML 导览文件路径。");
    }
    const html = await readFile(options.importHtmlPath, "utf8");
    const result = await service.state.importInteractiveHtml(html, {
      filename: basename(options.importHtmlPath)
    });
    const { matchedFiles, totalFiles } = result.workspaceMatch;
    if (result.mergeMode === "merged") {
      return {
        sessionId: result.session.id,
        summary: `已将离线评审批注增量合并到当前会话：${result.session.title}（新增 ${result.addedReviewsCount} 条、更新 ${result.updatedReviewsCount} 条批注）`
      };
    }
    return {
      sessionId: result.session.id,
      summary: `已将离线 HTML 回导为动态会话：${result.session.title}（${result.session.steps.length} 步，本地匹配 ${matchedFiles.length}/${totalFiles} 个文件）`
    };
  }

  return null;
}

/**
 * Headlessly creates a GitHub Pull Request PENDING draft review from a saved ThoughtTour session's
 * unresolved inline review annotations.
 */
export async function runHeadlessPrReview(options: CliOptions): Promise<SubmitGitHubPendingReviewResult> {
  if (!options.prRef) {
    throw new Error("缺少 GitHub PR 编号或链接。");
  }
  const vault = await loadSecretVault(options.configPath);
  const history = new SessionHistory(resolveSessionsDir(options.configPath));
  let targetId = options.sessionId ?? "latest";
  if (targetId === "latest") {
    const list = await history.list();
    if (!list.length) throw new Error("未找到任何已保存的 ThoughtTour 会话。");
    targetId = list[0].id;
  }
  const loaded = await history.load(targetId);
  if (!loaded) {
    throw new Error(`未找到 ID 为 "${targetId}" 的历史会话。`);
  }
  const session = vault.safe(loaded);
  const repoRoot = options.repoRoot ?? session.repoRoot ?? resolve(".");
  return submitGitHubPendingReview(
    repoRoot,
    options.prRef,
    session.reviewAnnotations ?? [],
    vault.redact,
    {
      sessionTitle: session.title,
      dryRun: Boolean(options.dryRun)
    }
  );
}
