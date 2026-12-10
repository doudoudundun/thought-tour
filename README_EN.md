<div align="center">

# ThoughtTour

**Turn Coding Agent black-box exploration and edits into an interactive, AST-verified, forkable code walkthrough workbench.**

<p>
  <a href="README.md">中文</a> · <strong>English</strong>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-10B981?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Desktop-Tauri%20v2%20(macOS%20%2F%20Windows)-24C8DB?style=flat-square&logo=tauri&logoColor=white" alt="Tauri v2 Desktop" />
  <img src="https://img.shields.io/badge/VS%20Code-Companion%20VSIX-007ACC?style=flat-square&logo=visualstudiocode&logoColor=white" alt="VS Code Companion" />
  <img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 5.7" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.15-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.15" />
  <img src="https://img.shields.io/badge/MCP-8%20Tools%20%2F%203%20Resources-111827?style=flat-square" alt="MCP Server" />
  <img src="https://img.shields.io/badge/OpenTelemetry-gen__ai.*-4F46E5?style=flat-square" alt="OpenTelemetry GenAI" />
</p>

<p>
  <a href="#quick-start">Quick Start</a> ·
  <a href="#key-capabilities">Capabilities</a> ·
  <a href="#three-ways-to-run">Desktop / VS Code / Web</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#benchmarks-pnpm-eval">Benchmarks</a> ·
  <a href="https://github.com/doudoudundun/thought-tour/releases">Releases</a>
</p>

<img src="docs/assets/thought-tour-demo.gif" alt="ThoughtTour Workbench Demo" width="100%" />

</div>

---

## Why ThoughtTour?

When **Claude Code, Codex, Gemini CLI, or DeepSeek** explores an unfamiliar codebase, tracks down a cross-module bug, or edits a dozen files, you usually end up with hundreds of lines of terminal logs and a one-paragraph summary. Merging feels risky, going off-track means restarting from scratch, and you still lack a mental map of the repo.

ThoughtTour combines **9-language static AST code graphs + live agent trace ingestion + dual-model verified narration + unified Git Diff & command verification + step-level time-travel forking** into a **100% local-first** workbench:

| Everyday Coding Agent / Code-Reading Pain | How ThoughtTour Solves It |
| --- | --- |
| **You see *which* file was read/edited, not *why* or what was ruled out** | **Actor + Narrator dual-model workflow**: the actor investigates and edits while an asynchronous narrator explains intent, findings, pitfalls, architecture clues, and self-check prompts. |
| **Static dependency graphs dump a hairball of the whole repo at once** | **Attention-driven Mist Exploration Graph**: starts blank and reveals only visited nodes & call edges across `[0 .. current step]`, folding noise into `+N` pills, with one-click switching to the full Module Blueprint. |
| **LLM summaries hallucinate file paths, symbols, or line numbers** | **Deterministic AST Grounding Verifier + 1-Shot Self-Repair**: validates every narration against real AST symbols and file line bounds, automatically repairing grounded mismatches. |
| **Jumping across 40+ steps makes it hard to follow one file cleanly** | **Reading-Order Clustering & Physical Renumbering**: clusters edits/reads by file, shows per-file segment progress, supports targeted re-narration, and offers `⌘K` / `Ctrl+K` global quick jump. |
| **Hard to tell the net diff and whether build/tests actually passed** | **Unified Diff Overview (Net Diff + Workspace Git Diff) & Command Verification**: inline/split diff per step, workspace Git Diff panel, and test/build/typecheck command status pinned to the timeline. |
| **Agent drifts off-track at step #K, forcing a full restart** | **Time-Travel Fork (`Fork from Step #K`)**: freezes evidence and narrations from `[0 .. K-1]`, injects steering guidance or switches models, and produces a quantitative counterfactual diff. |

---

## Three Ways to Run

All three frontends share the same local-first daemon (`127.0.0.1:4318`) with multi-window isolation and single-owner session/log locks:

| Surface | Best For | Highlights |
| --- | --- | --- |
| **Desktop App (Tauri v2)** `apps/desktop` | Dedicated, distraction-free walkthroughs & live agent monitoring | Embedded server with zero setup; **macOS native Liquid Glass + floating toolbar islands**; Windows NSIS installer; multi-window project switching. |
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

### 1. 9-Language Static AST Graph & IDE-Grade Code Reading
- **Multi-language AST & syntax engine**: **TypeScript, JavaScript, Python, Go, Kotlin, Java, C, C++, and C#**, supporting nearest `tsconfig`/`jsconfig` aliases, workspace package mappings, barrel re-export resolution, JVM/Gradle & .NET project structures, and two-tier incremental caching (`mtime + size + sha256`).
- **Hub-Damped PPR Context Packing**: IDF-saturated seeding and inverse-degree damping prevent generic hubs like `types.ts` or `index.ts` from crowding core business logic out of Top-K context.
- **Responsive Code Viewer**: virtualized rendering, GPU spotlight sweep, **`Ctrl+F` / `⌘F` find bar**, **`Ctrl+Click` / `⌘+Click` go-to-definition**, selection occurrence highlighting with floating navigator, Overview Ruler markers, click-to-gloss symbols, bridge bookmarks, pinned notes with stale-note repair, and **`⌘K` / `Ctrl+K` Global Quick Jump**.

### 2. Dual-Model Collaboration (Actor + Narrator)
- **Open-CoT dual-protocol runtime**: supports both Chat Completions and Responses APIs, parsing `reasoning_content` and `<think>...</think>`, with bounded parallel read-only/Git tool batches and KV-cache-friendly discrete-epoch compaction (`PrefixStableContextManager`).
- **Zero-Key instant fallback + cursor-prioritized narration**: deterministic rule summaries run in 0ms without an API key; with a fast Narrator model configured, ThoughtTour prioritizes steps around your reading cursor and supports reading-order clustering and targeted re-narration.
- **Multimodal forensic chat & conversation handoff**: 6 read-only evidence tools, image paste/upload and active VS Code file attachments, plus an External Conversation Handoff drawer to turn prior chats into actionable agent tasks.

### 3. Live Multi-Agent Trace Ingestion, Subagents & Anti-Pattern Diagnostics
- **Auto-discover & live-watch 4 local agents**: **Claude Code**, **Codex**, **Gemini CLI**, and **DSH** (including multi-frame `.jsonl.zstd` decoding), with noise-step pruning enabled by default.
- **Collapsible lazy Subagent cards**: inspect delegated subagent trajectories and narrations on demand without cluttering the main thread.
- **Trajectory Health Score**: detects `doom_loop`, `blind_paging`, `unverified_hub_edit`, and `tool_error_streak`, with one-click forking from any problematic step.

### 4. Unified Diff Review & Verification Loop
- **Per-step & Net Diff**: inline/split diff rendering inside CodeViewer, automatic backfill of bash `git diff` commands, and a Changes Overview modal uniting **Session Net Diff** and **Workspace Git Diff** (staged, unstaged, or branch) with one-click send to Actor/Narrator.
- **Command Verification timeline**: surfaces build, test, and typecheck command outcomes directly on the walkthrough timeline.
- **Rich Markdown export**: export the full walkthrough, code highlights, diffs, and verification status into a shareable Markdown report.

### 5. Time-Travel Fork, Hash-Invalidated Repo Memory & Open Protocols
- **Fork from Step #K**: freeze `[0 .. K-1]` evidence and narrations, steer with custom instructions or a different model/reasoning effort, and compare both runs quantitatively.
- **Self-invalidating cross-session memory**: persisted in `.thought-tour/repo-memory.json` and checked against file **SHA-256** and live **AST symbols** on every recall — stale facts are immediately invalidated when code changes.
- **Zero-dependency `stdio` MCP Server**: exposes **8 tools** and **3 resources** so Claude Code, Codex, or other MCP clients can reuse ThoughtTour's graph context packing, impact analysis, and verified repo memory.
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
code --install-extension apps/vscode-extension/thought-tour-vscode-0.1.0.vsix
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
    MCP["packages/mcp-server (8 Tools / 3 Resources stdio MCP)"]
    EVAL["packages/eval (10 Eval Suites + Pareto Matrix)"]
  end

  subgraph L2["Layer 2 · Agent Runtime & Narration"]
    TI["packages/trace-ingest (Claude/Codex/Gemini/DSH · Subagents · Open-CoT · PrefixStable)"]
    NAR["packages/narrator (Verifier · 1-Shot Repair · 3D Judge · Diff · 6-Tool Chat)"]
  end

  subgraph L1["Layer 1 · Static Code Graph & Memory"]
    CG["packages/code-graph (9-Lang AST · Hub-Damped PPR · GraphCache · RepoMemory)"]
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
| **Hub-Damped PPR Graph-RAG** | Recall@5 jumps from Literal **`29.2%`** / Naive PPR **`45.8%`** to **`72.9%`** (`<= 2000` tok), MRR **`0.938`** |
| **Incremental AST Graph Cache** | 124-file cold vs. warm scan **`151ms → 10ms (15.1x)`**, `100%` graph equivalence |
| **AST Verifier & 1-Shot Repair** | 20-case labeled set **F1 `1.000`** (`0.0%` false positives); single-shot repair grounding **`0.389 → 1.000`** |
| **4-Agent Trace Fidelity & Diagnostics** | **`100.0%`** step/file attribution across DSH / Claude Code / Codex / Gemini CLI; 4 anti-patterns **F1 `1.000`** |
| **Time-Travel Fork & Memory Invalidation** | Fork at step 4 improves health score **`80 → 90`**; **`0.0%`** stale memory leakage after edits/deletions |

---

## Security & Local-First Privacy

- **Loopback only**: binds strictly to `127.0.0.1` with zero hidden telemetry or analytics.
- **Cross-chunk streaming secret redaction**: `SecretVault.redactStreamChunk` holds prefix lookahead buffers so API keys split across SSE packets are still fully redacted.
- **Filesystem safety boundaries**: validates `realpath` containment, `O_NOFOLLOW | O_NONBLOCK`, TOCTOU inode checks, and binary probing while excluding `.git`, `.env*`, `.ssh`, and `*.pem/*.key` by default.
- **Atomic `0o600` persistence**: configs, sessions, and repo memory are written atomically with restricted file permissions.

---

## License

Released under the [MIT License](LICENSE). If ThoughtTour helps you understand coding agents or unfamiliar codebases faster, consider giving it a **Star**!
