# ThoughtTour Engineering & Narrative Quality Rules

This repository is a multi-package TypeScript monorepo (`packages/*`, `apps/*`). Every agent or contributor modifying narrative generation, session dossier synthesis, trace ingestion, or exploration views MUST follow the rules below.

## 1. Single Source of Truth for Hygiene & Quality Rules
- **Canonical rule module**: `packages/shared/src/hygiene-rules.ts`.
- **Never duplicate noise regexes**: Always import `NOISE_PATH_RE`, `isNoisePath`, and `isNoiseModule` from `@thought-tour/shared` across `trace-ingest`, `narrator`, `server`, and `web`. Do not copy-paste ad-hoc `tests/|runs/` regexes into individual files.
- **Never patch single-step symptoms with one-off string checks**: Express step readability, anti-jargon, English CoT filtering, Markdown-dump prevention, and dossier hygiene inside `auditNarratorNote` / `auditDossierQuality` so every runtime path (`heuristic.ts`, `llm-narrator.ts`, `dossier.ts`, `state.ts`) enforces the exact same contract.

## 2. Versioned Narrative & Dossier Cache Invalidation
- Increment `NARRATOR_RULE_VERSION` or `DOSSIER_RULE_VERSION` in `packages/shared/src/hygiene-rules.ts` whenever prompt rules, required fields (such as `codeExplanation`), or anti-jargon policies change materially.
- `apps/server/src/state.ts` invalidates cached LLM notes and dossiers on session load via `auditNarratorNote` and `auditDossierQuality`. Do not rely on manual step-by-step re-narration to hide outdated cached sessions.

## 3. Narrative Readability Contract (Chinese Default)
- **Plain-language first**: Never emit telegraph jargon (`主 Δ`, `算主 Δ`, `串联落盘`, `按需挂载`, `末段涵盖`, `截窗滤空`, `降级体`, `启算阶段`, `早退返`) or raw internal retrieval scores (`ppr=0.7576`) without plain Chinese explanation.
- **Explain domain terms & metrics on first mention**: Whenever introducing project-specific classes/concepts (`EventBus`, `AdbRunner`, `variant`, `protocol`) or domain abbreviations (`pp`, `absMs`, `pct`, `INCOMPLETE`, `cv`), explain what they mean in plain Chinese inline.
- **Code walkthroughs on read steps**: Every `read` step with non-trivial source preview must populate `codeExplanation` with concrete line-range walkthroughs—never repetitive boilerplate (`是当前片段的核心逻辑入口`) or truncated raw English docstrings.
- **Zero English CoT / raw Markdown dumps**: Never leak English chain-of-thought fragments (`Actually memory says...`, `Let me look at...`, `The task is vague`) into `why`, `whatFound`, `discardedHypothesis`, or `dossier.pivots`, and never dump raw Markdown tables (`|---|---|`) or `##` headings into `whatFound` or `dossier.summary`.

## 4. `glob` vs `read` Step Semantics
- `list_files` and `get_repo_overview` (`actionKind === "glob"`) represent directory or module-level overviews, NOT single-file reads.
- Never let a `glob` step's alphabetical first file hijack:
  - next-step bridges (`pickPreferredStepFileForLink` in `apps/server/src/narration-scheduler.ts`, `heuristic.ts`, `stepPresentation.ts`),
  - `CodeViewer` bridge bookmarks (`extractCodeBridgeBookmarks`),
  - dossier phase `keyFiles` or phase titles when the stage also contains concrete `read`/`edit`/`grep` steps.
- Never emit `tests/`, `runs/`, `tmp/`, or other noise modules as standalone `subGoals` when core implementation modules exist.

## 5. Multi-Turn Separation & History-Read Filtering
- **Filter historical conversation reads from dissection**: The working model (Actor) may read historical transcripts, session logs, or conversation JSON files to continue prior work, but the dissector/narrator pipeline MUST classify those reads as `"history-context"` via `isHistoryConversationStep` (`packages/shared/src/hygiene-rules.ts`) and exclude them from code analysis, steps, dossier phases, and exploration graph nodes.
- **Never muddle distinct conversation turns**: Stamp every step with 1-based `turnIndex` and concise `turnPrompt`, split dossier phases cleanly at turn boundaries (`mixed_turn_phase` audit rule), and render explicit new-turn dividers across step cards, timeline lists, and graph trails.
- **Default live sync & in-place continuation**: External session imports and saved sessions linked to a valid `dshLogPath` sync incrementally by default and preserve existing narrations and pinned notes.

## 6. Full-Session Verification Gate (Mandatory Before Done)
- **Never declare victory after inspecting only 1–2 steps.**
- After modifying narrator, dossier, trace-ingest, or workbench logic:
  1. Run `pnpm build` (whenever `@thought-tour/shared` or upstream packages change) and `pnpm typecheck`.
  2. Run relevant Vitest suites across `narrator`, `trace-ingest`, `server`, and `web` (including `packages/narrator/src/hygiene-rules.test.ts`).
  3. When verifying against a live saved session on the server, inspect **every step** and run `GET /api/session/audit` to confirm `audit.passed === true` (`highCount === 0`) across all steps and the dossier.
- On Windows PowerShell 5.1, use `;` with `$LASTEXITCODE` checks instead of `&&`/`||`.
- Preserve secret-path `403` guards and redaction across all attachment, note, and session endpoints.
