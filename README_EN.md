<div align="center">

# ThoughtTour

**Turn Coding Agent black-box exploration and edits into an interactive, AST-verified, forkable code walkthrough workbench.**

<p>
  <a href="README.md">中文</a> · <strong>English</strong>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-10B981?style=flat-square" alt="MIT License" /></a>
  <a href="https://github.com/doudoudundun/thought-tour/actions/workflows/ci.yml"><img src="https://github.com/doudoudundun/thought-tour/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Desktop-Tauri%20v2%20(macOS%20%2F%20Windows)-24C8DB?style=flat-square&logo=tauri&logoColor=white" alt="Tauri v2 Desktop" />
  <img src="https://img.shields.io/badge/VS%20Code-Companion%20VSIX-007ACC?style=flat-square&logo=visualstudiocode&logoColor=white" alt="VS Code Companion" />
  <img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 5.7" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.15-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.15" />
  <img src="https://img.shields.io/badge/MCP-10%20Tools%20%2F%203%20Resources-111827?style=flat-square" alt="MCP Server" />
  <img src="https://img.shields.io/badge/OpenTelemetry-gen__ai.*-4F46E5?style=flat-square" alt="OpenTelemetry GenAI" />
</p>

<p>
  <a href="#quick-start">Quick Start</a> ·
  <a href="#key-capabilities">Capabilities</a> ·
  <a href="#three-ways-to-run">Desktop / VS Code / Web</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#benchmarks-pnpm-eval">Benchmarks</a> ·
  <a href="#release-notes">Release Notes</a> ·
  <a href="https://github.com/doudoudundun/thought-tour/releases">Releases</a>
</p>

<img src="docs/assets/thought-tour-demo.gif" alt="ThoughtTour Workbench Demo" width="100%" />

</div>

---

## Why ThoughtTour?

When **Claude Code, Codex, Gemini CLI, or DeepSeek** explores an unfamiliar codebase, tracks down a cross-module bug, or edits a dozen files, you usually end up with hundreds of lines of terminal logs and a one-paragraph summary. Merging feels risky, going off-track means restarting from scratch, and you still lack a mental map of the repo.

ThoughtTour combines **10-language static AST code graphs (including Rust) + live agent trace ingestion + dual-model verified narration + Git/PR topological diff walkthroughs & inline review write-back + step-level time-travel forking** into a **100% local-first** workbench:

| Everyday Coding Agent / Code-Reading Pain | How ThoughtTour Solves It |
| --- | --- |
| **You see *which* file was read/edited, not *why* or what was ruled out** | **Actor + Narrator dual-model workflow**: the actor investigates and edits while an asynchronous narrator explains intent, findings, pitfalls, architecture clues, and self-check prompts. |
| **Static dependency graphs dump a hairball of the whole repo at once** | **Attention-driven Mist Exploration Graph**: starts blank and reveals only visited nodes & call edges across `[0 .. current step]`, folding noise into `+N` pills, with one-click switching to the full Module Blueprint. |
| **LLM summaries hallucinate file paths, symbols, or line numbers** | **Deterministic AST Grounding Verifier + 1-Shot Self-Repair**: validates every narration against real AST symbols and file line bounds, automatically repairing grounded mismatches. |
| **Jumping across 40+ steps makes it hard to follow one file cleanly** | **Reading-Order Clustering & Physical Renumbering**: clusters edits/reads by file, shows per-file segment progress, supports targeted re-narration, and offers `⌘K` / `Ctrl+K` global quick jump. |
| **Hard to review a multi-file diff in logical order or feed issues back to the agent** | **Git/PR Topological Walkthrough & Inline Review Write-Back**: layers changed files from contracts → upstream core → entrypoints/UI → tests, and compiles inline review annotations into structured Fix Prompts you can copy or dispatch directly to the Actor. |
| **Agent drifts off-track at step #K, forcing a full restart** | **Time-Travel Fork (`Fork from Step #K`)**: freezes evidence and narrations from `[0 .. K-1]`, injects steering guidance or switches models, and produces a quantitative counterfactual diff. |

---

## Three Ways to Run

All three frontends share the same local-first daemon (`127.0.0.1:4318`) with multi-window isolation and single-owner session/log locks:

| Surface | Best For | Highlights |
| --- | --- | --- |
| **Desktop App (Tauri v2)** `apps/desktop` | Dedicated, distraction-free walkthroughs & live agent monitoring | Embedded server with zero setup; **macOS native Liquid Glass + floating toolbar islands**; Windows NSIS installer; native `CmdOrCtrl+O` open repo, multi-monitor window state persistence, drag-and-drop folders or static HTML tours, and native Save As export. |
| **VS Code Companion** `apps/vscode-extension` | Reviewing & steering agents right beside your editor | Self-contained `.vsix`; split-pane workbench synced with editor **CodeLens bridges**, **Overview Ruler markers**, **native Step Diff**, and send-selection/active-file to narrator. |
| **Standalone Web App** `apps/web` | Zero-install browser usage or remote dev | React 19 dockable binary-tree split workspace (5 presets + custom presets + 15-step undo). |

---

## Screenshots

### Three-Pane Synchronized Workbench (Code Spotlight + Mist Graph + Step Guide)

<p align="center">
  <img src="docs/assets/workbench-overview.png" alt="ThoughtTour Three-Pane Workbench" width="100%" />
</p>

### Time-Travel Fork Diff + Trajectory Health Diagnostics / OTel Export

<p align="center">
  <img src="docs/assets/fork-diff-and-intent.png" alt="ThoughtTour Fork Diff and Diagnostics" width="100%" />
</p>

---

## Key Capabilities

### 1. 14-Language Static AST Graph, Call Hierarchy & IDE-Grade Code Reading
- **Multi-language AST & syntax engine**: **TypeScript, JavaScript, Python, Go, Rust, Kotlin, Java, C, C++, C#, Swift, Dart, PHP, and Ruby**, supporting nearest `tsconfig`/`jsconfig` aliases, workspace package mappings, `Cargo.toml` / `Package.swift` / `pubspec.yaml` / `composer.json` PSR-4 / Ruby `require_relative`, barrel re-export resolution, JVM/Gradle & .NET structures, and two-tier incremental caching (`mtime + size + sha256`).
- **Function-Level Call Hierarchy & Graph Polish**: cycle-safe multi-hop **Incoming / Outgoing** call trees powered by cross-file `symbolEdges`; Mist Exploration Graph supports **per-module collapse/expand** (with cross-module edge re-routing) and **standalone vector SVG / 2x Retina PNG export**.
- **Hub-Damped PPR Context Packing**: IDF-saturated seeding, scale-invariant focus anchors, and inverse-degree damping prevent generic hubs like `types.ts` or `index.ts` from crowding core business logic out of Top-K context.
- **Responsive Code Viewer & Cross-Session Full-Text Search**: virtualized rendering, GPU spotlight sweep, **`Ctrl+F` / `⌘F` find bar**, **`Ctrl+Click` / `⌘+Click` go-to-definition**, selection occurrence highlighting, Overview Ruler markers, click-to-gloss symbols, bridge bookmarks, **`⌘K` / `Ctrl+K` Global Quick Jump**, and **v2 full-text session search** across files, symbols, pinned notes, and review annotations.

### 2. Dual-Model Collaboration (Actor + Narrator)
- **Open-CoT dual-protocol runtime**: supports both Chat Completions and Responses APIs, parsing `reasoning_content` and `<think>...</think>`, with bounded parallel read-only/Git tool batches and KV-cache-friendly discrete-epoch compaction (`PrefixStableContextManager`).
- **Zero-Key instant fallback + cursor-prioritized narration**: deterministic rule summaries run in 0ms without an API key; with a fast Narrator model configured, ThoughtTour prioritizes steps around your reading cursor and supports reading-order clustering and targeted re-narration.
- **Multimodal forensic chat & conversation handoff**: 6 read-only evidence tools, image paste/upload and active VS Code file attachments, plus an External Conversation Handoff drawer to turn prior chats into actionable agent tasks.

### 3. Live Multi-Agent Trace Ingestion, Subagents & Anti-Pattern Diagnostics
- **Auto-discover & live-watch 4 local agents**: **Claude Code**, **Codex**, **Gemini CLI**, and **DSH** (including multi-frame `.jsonl.zstd` decoding), with noise-step pruning enabled by default.
- **Collapsible lazy Subagent cards**: inspect delegated subagent trajectories and narrations on demand without cluttering the main thread.
- **Trajectory Health Score**: detects `doom_loop`, `blind_paging`, `unverified_hub_edit`, and `tool_error_streak`, with one-click forking from any problematic step.

### 4. Git/PR Walkthroughs, Zero-Prompt Onboarding, Async Offline Review & Live Hot-Refresh
- **Zero-Prompt Repo Onboarding Tour**: click **"Generate Repo Onboarding Tour"** in the empty graph view or run `thought-tour onboard` to deterministically plan a 4-stage architectural tour (`Entrypoints → Core Contracts → Core Backbone → UI & Integrations`) straight from the static AST graph — zero API keys required.
- **One-Step Git / GitHub PR Walkthroughs & CI Action**: run `thought-tour diff [main..HEAD]` or `thought-tour pr <num|url>` to layer changed files by dependency topology (`contracts → upstream-first core → entrypoints/UI → tests`); includes a reusable GitHub Actions workflow ([`.github/workflows/pr-walkthrough.yml`](.github/workflows/pr-walkthrough.yml)) that exports `pr-walkthrough.html` as a CI artifact and posts/updates a PR summary comment.
- **Inline Review Annotations → Diff Reconciliation / Fix Prompt / GitHub PR Pending Review**: attach `bug / risk / suggestion / question` annotations in Web CodeViewer or VS Code context menu (surfaced as gutter flags, Overview Ruler markers, VS Code CodeLenses, and `⌘K` Quick Jump items). After a PR re-push, click **Reconcile Latest Diff** in the Review Queue to classify annotations (`code_updated` / `file_touched_elsewhere` / `untouched` / `file_deleted`) and batch-resolve updated ones; then either dispatch a compiled **Fix Prompt** to the Actor, copy severity-grouped **GitHub PR Review Markdown**, or push unresolved items safely as a GitHub PR **PENDING** draft review via the UI or `thought-tour pr-review` (never auto-submitted).
- **One-Click Full LLM Narration + Async Offline HTML Collaborative Review Loop**: `GuideDock` shows live LLM narration progress with one-click **Narrate All Missing / Cancel / Export HTML**. Exported self-contained `.html` tours include global `⌘K` Quick Jump, syntax highlighting, and **offline inline review creation, toggling, deletion, and `localStorage` draft persistence** — teammates without ThoughtTour can double-click to review, click **Save Annotated HTML**, and send it back; dragging it into ThoughtTour (or running `thought-tour import`) **automatically merges new/updated annotations into the matching live session** without clobbering conversation state.
- **Live Single-File CodeViewer Hot-Refresh**: editing the active file in an external IDE or terminal pushes a debounced `file.changed` WebSocket event (plus incremental CodeGraph refresh) so CodeViewer reloads cleanly without flicker.

### 5. Time-Travel Fork, Hash-Invalidated Repo Memory & Open Protocols
- **Fork from Step #K**: freeze `[0 .. K-1]` evidence and narrations, steer with custom instructions or a different model/reasoning effort, and compare both runs quantitatively.
- **Self-invalidating cross-session memory**: persisted in `.thought-tour/repo-memory.json` and checked against file **SHA-256** and live **AST symbols** on every recall — stale facts are immediately invalidated when code changes.
- **Zero-dependency `stdio` MCP Server**: exposes **10 tools** (including multi-hop `get_call_hierarchy` and topological `plan_git_walkthrough`) and **3 resources** so Claude Code, Codex, or other MCP clients can reuse ThoughtTour's graph context packing, call hierarchy, Git review planning, and verified repo memory.
- **OpenTelemetry GenAI & FinOps**: OTLP/JSON export following `gen_ai.*` semantic conventions with per-session USD cost and KV-cache savings tracking.

---

## Quick Start

### Option 1: Download Prebuilt Binaries (Fastest)
Grab the latest macOS `.dmg` or VS Code `.vsix` from [**GitHub Releases**](https://github.com/doudoudundun/thought-tour/releases).

### Option 2: Build & Run from Source

Requires **Node.js `>= 22.15.0`** and **pnpm `10.x`** (plus Rust for building the Tauri v2 desktop app).

```bash
git clone https://github.com/doudoudundun/thought-tour.git
cd thought-tour
pnpm install
pnpm build
```

#### Launch Web Workbench (works with zero API keys)

```bash
# Open any local repository in ThoughtTour
node apps/server/dist/cli.js open /path/to/your/repo

# Generate a zero-prompt architectural onboarding tour for any repo
node apps/server/dist/cli.js onboard /path/to/your/repo

# Launch straight into a topological Git diff or GitHub PR walkthrough
node apps/server/dist/cli.js diff main..HEAD /path/to/your/repo
node apps/server/dist/cli.js pr 123 /path/to/your/repo

# Headless CLI export (no browser / CI-ready)
node apps/server/dist/cli.js export --diff main..HEAD --repo /path/to/your/repo -o review.html
node apps/server/dist/cli.js export --onboard --repo /path/to/your/repo -o onboarding.html
node apps/server/dist/cli.js export --pr 123 --repo /path/to/your/repo -o pr-123.html

# Safely push unresolved inline review annotations as a GitHub PR PENDING draft review (--dry-run supported)
node apps/server/dist/cli.js pr-review 123 --repo /path/to/your/repo --dry-run

# Restore a shared static HTML walkthrough (auto-merges offline annotations into a matching live session)
node apps/server/dist/cli.js import review-reviewed.html /path/to/your/repo

# Or run server + web in hot-reload dev mode
pnpm dev
```

Visit `http://127.0.0.1:4318` to immediately import & live-watch your local **Claude Code / Codex / Gemini CLI / DSH** sessions or explore any repo in **Local Graph Guided Mode**.

#### Launch or Package Desktop App (macOS Liquid Glass / Windows)

```bash
pnpm desktop             # Run Tauri v2 desktop app in dev mode
pnpm desktop:pack:mac    # Build macOS .dmg
pnpm desktop:pack:win    # Build Windows NSIS installer
```

#### Build & Install VS Code Companion Extension

```bash
pnpm build:vscode
pnpm --filter thought-tour-vscode package:vsix
code --install-extension apps/vscode-extension/thought-tour-vscode-0.1.1.vsix
```

#### Connect as an MCP Server (Claude Code / Codex)

```json
{
  "mcpServers": {
    "thought-tour": {
      "command": "node",
      "args": [
        "/abs/path/to/thought-tour/packages/mcp-server/dist/cli.js",
        "--repo",
        "/abs/path/to/your/target-repo"
      ]
    }
  }
}
```

---

## Architecture

ThoughtTour is a **10-package, 4-layer unidirectional DAG** monorepo where `@thought-tour/shared` maintains zero runtime dependencies across Node, browser, VS Code CJS, and Tauri v2:

```mermaid
flowchart TB
  subgraph L4["Layer 4 · Presentation & Native Shells"]
    DESKTOP["apps/desktop (Tauri v2 · macOS Liquid Glass / Windows)"]
    WEB["apps/web (React 19 · Dock · Mist Graph · Diff · QuickJump)"]
    VSIX["apps/vscode-extension (Companion VSIX · CodeLens · Step Diff)"]
  end

  subgraph L3["Layer 3 · Local Daemon & Protocols"]
    SRV["apps/server (Multi-Window HTTP/WS · Locks · Scheduler · SecretVault)"]
    MCP["packages/mcp-server (10 Tools / 3 Resources stdio MCP)"]
    EVAL["packages/eval (10 Eval Suites + Pareto Matrix)"]
  end

  subgraph L2["Layer 2 · Agent Runtime & Narration"]
    TI["packages/trace-ingest (Claude/Codex/Gemini/DSH · Subagents · Open-CoT · PrefixStable)"]
    NAR["packages/narrator (Verifier · 1-Shot Repair · 3D Judge · Diff · 6-Tool Chat)"]
  end

  subgraph L1["Layer 1 · Static Code Graph & Memory"]
    CG["packages/code-graph (10-Lang AST + Rust · Call Hierarchy · Hub-Damped PPR · GraphCache · RepoMemory)"]
  end

  subgraph L0["Layer 0 · Zero-Dep Pure TS Contracts"]
    SH["packages/shared (Types · Diff/Verify/ReadingOrder · OTel gen_ai.* · USD Pricing)"]
  end

  DESKTOP --> WEB
  DESKTOP --> SRV
  WEB <-->|"HTTP / WS"| SRV
  VSIX <-->|"HTTP / WS"| SRV
  SRV --> TI
  SRV --> NAR
  SRV --> CG
  MCP --> TI
  MCP --> NAR
  MCP --> CG
  EVAL --> TI
  EVAL --> NAR
  EVAL --> CG
  TI --> CG
  NAR --> CG
  WEB --> SH
  VSIX --> SH
  SRV --> SH
  TI --> SH
  NAR --> SH
  CG --> SH
```

---

## Benchmarks (`pnpm eval`)

Built-in `@thought-tour/eval` runs **10 deterministic & local E2E benchmark suites** (full report in [`benchmarks/EVAL_REPORT.md`](benchmarks/EVAL_REPORT.md)):

| Suite | Measured Baseline |
| --- | --- |
| **KV-Cache Prefix Stability** | 28-turn stability **`40.7% → 92.6%`**, only `2` discrete epoch rollovers, **`100.0%`** entity retention |
| **Hub-Damped PPR Graph-RAG** | Recall@5 jumps from Literal **`29.2%`** / Naive PPR **`32.3%`** to **`68.8%`** (Recall@8 **`81.3%`**) (`<= 2000` tok), MRR **`0.938`** |
| **Incremental AST Graph Cache** | 245-file cold vs. warm scan **`998ms → 147ms (6.79x)`**, `0` reparsed, `100%` graph equivalence |
| **AST Verifier & 1-Shot Repair** | 20-case labeled set **F1 `1.000`** (`0.0%` false positives); single-shot repair grounding **`0.389 → 1.000`** |
| **4-Agent Trace Fidelity & Diagnostics** | **`100.0%`** step/file attribution across DSH / Claude Code / Codex / Gemini CLI; 4 anti-patterns **F1 `1.000`** |
| **Time-Travel Fork & Memory Invalidation** | Fork at step 4 improves health score **`80 → 90`**; **`0.0%`** stale memory leakage after edits/deletions |

---

## Security & Local-First Privacy

- **Loopback only**: binds strictly to `127.0.0.1` with zero hidden telemetry or analytics (optional lightweight GitHub Release update check caches for 12h, fails silently offline, and can be disabled via `THOUGHT_TOUR_DISABLE_UPDATE_CHECK=1`).
- **Cross-chunk streaming secret redaction**: `SecretVault.redactStreamChunk` holds prefix lookahead buffers so API keys split across SSE packets are still fully redacted.
- **Filesystem safety boundaries**: validates `realpath` containment, `O_NOFOLLOW | O_NONBLOCK`, TOCTOU inode checks, and binary probing while excluding `.git`, `.env*`, `.ssh`, and `*.pem/*.key` by default.
- **Atomic `0o600` persistence**: configs, sessions, and repo memory are written atomically with restricted file permissions.

---

## Release Notes

- [**v0.2.0**](docs/releases/v0.2.0.md): Lossless static HTML-to-live dynamic session round-trip, one-step CLI (`diff` / headless `export` / `import`), end-to-end 3-surface Review Annotations (Web gutter/ruler + `⌘K` + VS Code CodeLens/context menu), Tauri v2 desktop polish (native open-repo, window state persistence, drag-and-drop, native Save As), Exploration Graph module folding & SVG/PNG export, 14 languages (adding Swift, Dart, PHP, Ruby), 10 MCP tools, and GitHub CI + optional Marketplace/Open VSX publish jobs.
- [**v0.1.1**](docs/releases/v0.1.1.md): Single-file offline interactive HTML tour export, Git Commit/PR topological walkthroughs, inline Review Annotations with structured Fix Prompt copy & direct Actor dispatch, Rust AST/syntax highlighting + multi-hop Call Hierarchy, cross-session v2 full-text search, lightweight GitHub Release update notification, and VS Code Marketplace / Open VSX publishing readiness.
- [**v0.1.0**](docs/releases/v0.1.0.md): Initial public cross-platform release (macOS Liquid Glass desktop app, Windows NSIS installer, self-contained VS Code Companion `.vsix`, synchronized 3-pane workbench, 4-agent live trace ingestion, time-travel forking, MCP server, and OpenTelemetry `gen_ai.*` export).

---

## License

Released under the [MIT License](LICENSE). If ThoughtTour helps you understand coding agents or unfamiliar codebases faster, consider giving it a **Star**!
