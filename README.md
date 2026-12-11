<div align="center">

# ThoughtTour

**让 Coding Agent 的黑盒思考与改代码过程，变成可交互、可核验、可分叉重演的代码架构导读工作台**

*A local-first interactive code walkthrough, agent trajectory auditing, and time-travel workbench for Claude Code, Codex, Gemini CLI, DSH, and Open-CoT reasoning models.*

<p>
  <strong>中文</strong> · <a href="README_EN.md">English</a>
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
  <a href="#3-分钟快速上手">快速上手</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#三端协同形态">三端形态</a> ·
  <a href="#架构与目录结构">架构设计</a> ·
  <a href="#自动化评测基线pnpm-eval">评测基线</a> ·
  <a href="#版本发布说明-release-notes">更新日志</a> ·
  <a href="https://github.com/doudoudundun/thought-tour/releases">下载安装包</a>
</p>

<img src="docs/assets/thought-tour-demo.gif" alt="ThoughtTour 工作台动态演示" width="100%" />

</div>

---

## 为什么做 ThoughtTour？

当你让 **Claude Code / Codex / Gemini CLI / DeepSeek** 接手一个陌生仓库、排查跨模块 Bug 或一口气改了十几个文件时，终端里哗哗滚完几百行工具调用日志，最后往往只剩下一句总结——**代码改完你不敢合，思路走偏你只能重来，陌生仓看完还是没建立起心理地图**。

ThoughtTour 把「**多语言静态 AST 代码图谱 + 实时轨迹流 + 双模型精讲与事实验证 + 统一 Diff/命令校验闭环 + 步骤级时间旅行分叉**」做成一个**100% 本地优先（Local-First）**的工作台：

| 刷 Agent 日志 / 啃陌生仓的常见痛点 | ThoughtTour 给出的解法 |
| --- | --- |
| **只看到“读/改了某文件”，不知道“为什么读、排除了什么”** | **Actor + Narrator 双模型协同**：干活模型专注探索与修改，解说模型异步输出通俗中文步骤精讲（「动机 / 发现 / 易踩坑 / 架构线索 / 苏格拉底自测」）。 |
| **依赖图一上来铺满全仓蜘蛛网，根本看不清因果链** | **随注意力生长的迷雾探索图**：开局留白，仅随 `[0 .. 当前步]` 点亮访问节点与引用边，噪声节点自动折叠为 `+N` 胶囊；支持一键切到「项目蓝图」。 |
| **模型总结容易编造不存在的路径、符号或行号** | **确定性 AST 事实验证 + 1-Shot 自修复**：逐条对照真实代码图谱与文件行号核验解说内容，检出幻觉自动附带证据触发单轮自修复。 |
| **几十步反复跳来跳去，看完头晕找不到重点** | **阅读序聚类 + 物理重编真序号**：按同一文件段落聚类整理步进顺序、展示文件阅读进度，支持定向重解说与 `⌘K` / `Ctrl+K` 全局秒跳。 |
| **Agent 改了一堆文件，不知道净改动、审查顺序和测试过没过** | **Git/PR 拓扑导览 + 改动总览 + 行内 Review 批注回写**：按契约 → 核心 → 入口 → 测试分层编排 Git Diff；支持行内批注一键编译为结构化 Fix Prompt 派发给干活模型修复。 |
| **第 K 步开始盲目翻页走偏，只能推倒从头重跑** | **步骤级时间旅行分叉（Fork from Step #K）**：冻结前 `K-1` 步证据与已精讲卡片，注入纠偏指令或切换模型重跑并生成定量对比 Diff。 |

---

## 三端协同形态

同一套本地核心服务（默认监听 `127.0.0.1:4318`，支持多窗口守护进程与单主锁隔离），按你的日常习惯自由切换三种形态：

| 形态 | 适用场景 | 特色体验 |
| --- | --- | --- |
| **桌面端（Tauri v2）** `apps/desktop` | 独立高专注度代码导读 & Agent 监看 | 内嵌服务端一键启动；**macOS 原生 Liquid Glass 液态玻璃 + 悬浮工具岛**；Windows NSIS 轻量安装包；原生 `CmdOrCtrl+O` 打开仓库、多屏安全窗口记忆、拖放目录 / 静态 HTML 自动打开或回导，以及原生另存为导出。 |
| **VS Code 伴生扩展** `apps/vscode-extension` | 边写代码边让 Agent 拆解 / 联动审查 | 自包含 `.vsix`；右侧分屏工作台 + 左侧编辑器 **CodeLens 跳转**、**Overview Ruler 标记**、**原生 Step Diff**、划词/当前编辑器一键发给拆解助手。 |
| **独立 Web 工作台** `apps/web` | 任意浏览器零安装体验 / 远程开发调试 | React 19 + 二叉树可拖拽分屏工作区（5 套预设 + 自定义预设 + 15 步撤销），支持多窗口切换。 |

---

## 界面一览

### 三栏联动主工作台（源码聚光灯 + 迷雾探索图 + 步骤精讲）

<p align="center">
  <img src="docs/assets/workbench-overview.png" alt="ThoughtTour 三栏联动主工作台" width="100%" />
</p>

### 步骤级时间旅行分叉对比 + 轨迹健康诊断 / OTel 链路导出

<p align="center">
  <img src="docs/assets/fork-diff-and-intent.png" alt="ThoughtTour 时间旅行分叉对比与轨迹健康诊断" width="100%" />
</p>

---

## 核心能力

### 1. 多语言静态 AST 图谱与 IDE 级代码阅读体验
- **14 门主流语言 AST / 符号抽取与语法高亮**：覆盖 **TypeScript / JavaScript / Python / Go / Rust / Kotlin / Java / C / C++ / C# / Swift / Dart / PHP / Ruby**（支持 `tsconfig` 路径别名、Workspace 包映射、`Cargo.toml` / `Package.swift` / `pubspec.yaml` / `composer.json` PSR-4 / Ruby `require_relative` 解析、Barrel 重导出穿透以及 JVM/Gradle 与 .NET 工程识别），配两级持久化增量缓存（`mtime + size + sha256`）。
- **函数级调用链（Call Hierarchy）与探索图增强**：基于跨文件 `symbolEdges` 提供带环检测的多跳「被调用（Incoming）/ 向外调用（Outgoing）」树状面板；迷雾探索图支持**按模块一键折叠/展开**（自动重路由跨模块边并抑制内部自环）与**高清矢量 SVG / 2x PNG 架构图导出**。
- **Hub-Damped PPR 上下文打包**：通过 IDF 饱和播种、规模自适应焦点锚点、逆度阻尼与边类型加权，避免 `types.ts`、`index.ts` 等公共枢纽文件把核心业务逻辑挤出 Top-K。
- **IDE 级代码窗交互**：定高虚拟滚动、GPU 聚光灯扫光高亮、**`Ctrl+F` / `⌘F` 页内查找**、**`Ctrl+Click` / `⌘+Click` 定义跳转**、**选中词全篇高亮与悬浮导航器**、**Overview Ruler 缩略标记**、点击符号即现中文释义、桥接书签与可自动修复过期的钉选笔记。
- **`⌘K` / `Ctrl+K` 全局快速跳转与跨会话全文检索**：工作台内秒跳步骤/文件/符号/笔记；历史库支持 `v2` 全文索引，跨会话检索文件名、符号、置顶笔记与 Review 批注。

### 2. 双模型协作：干活（Actor）+ 拆解（Narrator）
- **开放思维链与双协议运行时**：主执行模型兼容 Chat Completions 与 Responses API，同时解析 `reasoning_content` 与 `<think>...</think>`，内置安全只读/Git 探索工具、有界并发批执行与 KV-Cache 友好的离散 Epoch 上下文折叠（`PrefixStableContextManager`）。
- **游标就近抢占 + 暖池批量精讲**：无 Narrator API Key 时 0ms 规则兜底；配置后围绕阅读光标抢占并发精讲，并支持多轮对话分段、按文件聚类**阅读序重排**及定向重新解说。
- **多模态取证问答与外部对话交接**：拆解助手内置 6 个只读取证工具，支持粘贴图片或直接挂载当前 VS Code 活动编辑器上下文提问；内置「外部对话交接」抽屉，可将外部历史对话整理为可执行任务直接交接给 Agent。

### 3. 主流 Coding Agent 实时监听、子代理展开与反模式体检
- **一键发现与 Live 同步 4 类本机 Agent 会话**：支持 **Claude Code**、**Codex**、**Gemini CLI** 与 **DSH**（支持多帧 `.jsonl.zstd` 流式解码），默认开启实时增量监听与噪音步骤裁剪。
- **可折叠 Subagent 轨迹卡片**：自动识别并按需懒加载子代理委托轨迹与解说，主线清晰不被子任务淹没。
- **4 类探索反模式体检（Health Score）**：自动检测 `doom_loop`（重复空转）、`blind_paging`（无视符号盲翻整页）、`unverified_hub_edit`（改动高扇出枢纽文件未核查调用方）与 `tool_error_streak`，一键从问题步分叉重跑。

### 4. 统一改动审查（Git/PR 拓扑导览 + 零 Prompt 仓入门导览 + 离线异步协同评审）
- **零 Prompt 一键生成仓库入门导览**：空态探索图点击「一键生成仓库入门导览」或运行 `thought-tour onboard`，直接基于静态 AST 图谱与架构分层确定性编排「入口启动 → 核心契约 → 核心主干 → 界面集成」全仓入门路线，零 API Key 也能立刻建立陌生代码仓心理地图。
- **Git Commit / GitHub PR 一步式拓扑导览与 CI Action**：支持 `thought-tour diff [main..HEAD]` 与 `thought-tour pr <编号|PR链接>` 一步生成按「契约/配置 → 上游优先 Kahn 拓扑核心逻辑 → 入口/UI → 测试/文档」分层编排的导览；内置可复用 GitHub Actions 工作流 [`.github/workflows/pr-walkthrough.yml`](.github/workflows/pr-walkthrough.yml)，自动在 PR 上产出离线交互式审阅包 Artifact 并更新摘要评论。
- **行内 Review 批注 → 改动自动核销 / Fix Prompt / GitHub PR 行内草稿三出口**：在 Web 源码/Diff 或 VS Code 编辑器右键选区添加 `缺陷 / 风险 / 建议 / 疑问` 行内批注，支持行号旗标、Overview Ruler 缩略标记、VS Code CodeLens 与 `⌘K` 全局秒跳；PR 二次推送后可在「Review 清单」一键「核对最新改动」自动标记 `改动已更新 / 同文件其他位置变更 / 仍未修改` 并批量核销；支持一键编译结构化 **Fix Prompt** 派发给干活模型修复，一键复制 **GitHub PR Review Markdown**，或通过「推送 PR 草稿」/ `thought-tour pr-review` 将行内批注安全创建为 GitHub PR **PENDING** 草稿评审（不会自动提交或发通知）。
- **一键全量 LLM 精讲 + 单文件离线 HTML 异步协同评审闭环**：在步进导览顶栏支持实时查看精讲进度条、点击「一键全量精讲」/「取消」并一键导出交互式 `.html`。导出的零外部依赖 `.html` 内置 `⌘K` 全局秒跳、语法高亮与**离线行内批注/草稿持久化**——同事无需安装 ThoughtTour，双击即可点击行号添加/勾选批注，点击「保存带批注 HTML」回传后，拖入工作台或 `thought-tour import` 若命中当前活动会话将**自动增量合并批注与状态**（不会覆盖当前对话与进度），实现「离线异步 Review → 本地自动合并 → 自动核销或派发 Agent 修复」完整闭环。
- **CodeViewer 单文件实时热刷新**：外置 IDE 或终端保存当前查看文件后，服务端通过单文件防抖监听即时推送 `file.changed` 并在后台增量更新代码图谱，CodeViewer 零闪烁热更新最新源码。

### 5. 时间旅行分叉、防过期仓记忆与开放协议
- **Fork from Step #K**：冻结前 `K-1` 步证据与精讲，注入纠偏指令或更换模型/推理强度重跑，输出两版轨迹的定量对比报告。
- **自动失效的跨会话仓库记忆**：沉淀至 `.thought-tour/repo-memory.json`，每次召回逐条比对锚定文件 **SHA-256** 与实时 **AST 符号**，代码一改自动失效，杜绝过期记忆幻觉。
- **零依赖 `stdio` MCP Server**：对外暴露 **10 个工具**（含多跳 `get_call_hierarchy` 与 `plan_git_walkthrough` 变更拓扑规划）与 **3 项资源**，让 Claude Code / Codex 直接复用 ThoughtTour 的图谱上下文打包、调用链分析、Git 审查规划与防过期仓库记忆。
- **OpenTelemetry GenAI & FinOps**：支持符合 `gen_ai.*` 语义规范的 OTLP/JSON 链路导出，精确统计单会话美元成本与 KV-Cache 节省额。

---

## 3 分钟快速上手

### 环境要求
- **Node.js** `>= 22.15.0`
- **pnpm** `10.x`（桌面端打包额外需要 Rust 工具链）

### 1. 安装与构建

```bash
git clone https://github.com/doudoudundun/thought-tour.git
cd thought-tour
pnpm install
pnpm build
```

### 2. 选择你喜欢的打开方式

#### 方式 A：启动 Web 工作台（最快体验，无需任何 API Key）

```bash
# 对任意本地代码仓启动工作台（默认自动打开浏览器）
node apps/server/dist/cli.js open /path/to/your/repo

# 零 Prompt 一键生成陌生仓库架构入门导览
node apps/server/dist/cli.js onboard /path/to/your/repo

# 一步打开当前改动、Git 提交范围或 GitHub PR 拓扑导览
node apps/server/dist/cli.js diff main..HEAD /path/to/your/repo
node apps/server/dist/cli.js pr 123 /path/to/your/repo

# 无头模式（无需浏览器，适合 CI / PR 归档）直接导出离线交互式 HTML 审阅包
node apps/server/dist/cli.js export --diff main..HEAD --repo /path/to/your/repo -o review.html
node apps/server/dist/cli.js export --onboard --repo /path/to/your/repo -o onboarding.html
node apps/server/dist/cli.js export --pr 123 --repo /path/to/your/repo -o pr-123.html

# 将当前会话的未解决行内批注安全推送为 GitHub PR PENDING 草稿评审（支持 --dry-run 预演）
node apps/server/dist/cli.js pr-review 123 --repo /path/to/your/repo --dry-run

# 将同事分享或已离线批注的静态 HTML 一键回导（命中当前会话自动增量合并批注）
node apps/server/dist/cli.js import review-reviewed.html /path/to/your/repo

# 或者开发模式热更新运行服务端 + 前端
pnpm dev
```

打开 `http://127.0.0.1:4318` 后：
- **零 Key 立刻可玩**：右上角「历史与日志导入」可直接导入并 Live 监听你本机的 **Claude Code / Codex / Gemini CLI / DSH** 会话，或切到「本地图谱引导模式」体验 AST 架构漫游。
- **配置双模型**：右上角「模型配置」填入 Actor（DeepSeek / OpenAI / Qwen / GLM / Ollama / vLLM 等）与 Narrator 轻量快模型即可跑通完整开放思维链导读。

#### 方式 B：启动轻量级桌面端（macOS Liquid Glass / Windows）

```bash
# 开发模式直接运行 Tauri v2 桌面应用
pnpm desktop

# 打包 macOS .dmg 安装包
pnpm desktop:pack:mac

# 打包 Windows NSIS 安装包
pnpm desktop:pack:win
```

#### 方式 C：安装 VS Code 伴生扩展

```bash
pnpm build:vscode
pnpm --filter thought-tour-vscode package:vsix
code --install-extension apps/vscode-extension/thought-tour-vscode-0.1.1.vsix
```

安装后在 VS Code 命令面板执行 **`ThoughtTour: 打开右侧导读工作台`** 即可与编辑器实时联动（详看 [apps/vscode-extension/README.md](apps/vscode-extension/README.md)）。

#### 方式 D：作为 MCP Server 接入 Claude Code / Codex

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

## 架构与目录结构

ThoughtTour 采用 **4 层单向依赖 DAG** 的 **10 包 Monorepo** 架构，共享契约层 `@thought-tour/shared` 保持零第三方运行时依赖，统一支撑 Node 守护进程、React Web、VS Code CJS 扩展与 Tauri v2 桌面端：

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

<details>
<summary>展开查看完整目录结构与常用开发命令</summary>

```text
thought-tour/
├── apps/
│   ├── desktop/            # Tauri v2 轻量跨平台桌面端（macOS Liquid Glass 悬浮工具岛 / Windows NSIS）
│   ├── server/             # 多窗口守护进程、REST/WS 中心、跨分片脱敏、会话与日志单主锁、Git Diff API
│   ├── web/                # React 19 工作台（二叉树分屏、迷雾图、虚拟化代码/Diff窗、⌘K 快速跳转）
│   └── vscode-extension/   # 自包含 VS Code 伴生扩展（CodeLens、Overview Ruler、原生 Step Diff）
├── packages/
│   ├── shared/             # 零依赖纯 TS 契约、Diff/命令验证/阅读序算法、OTel gen_ai.* 与定价表
│   ├── code-graph/         # 14 门语言 AST（含 Rust/Swift/Dart/PHP/Ruby）抽取、调用链、Hub-Damped PPR 与防过期记忆
│   ├── trace-ingest/       # 4 类 Agent 轨迹解析与 Live 监听、子代理抽取、Open-CoT 与 PrefixStable
│   ├── narrator/           # 规则/LLM 精讲、AST 事实验证与自修复、3D Judge、反模式诊断与取证问答
│   ├── mcp-server/         # 零第三方依赖 JSON-RPC 2.0 stdio MCP Server（10 工具 / 3 资源）
│   └── eval/               # 10 套自动化评测基准（含 --live 多模型 Pareto 前沿矩阵）
├── skills/                 # 内置可编辑拆解剧本与便携 skill（skills/thought-tour-trace/SKILL.md）
├── benchmarks/             # 自动生成的评测报告（EVAL_REPORT.md / eval-report.json）
└── docs/                   # ARCHITECTURE.md 与 PRD-AND-UI-DESIGN.md 深度设计文档
```

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 热更新并行启动本地守护进程与 React 前端工作台 |
| `pnpm desktop` | 构建资源并以开发模式启动 Tauri v2 桌面端 |
| `pnpm desktop:pack:mac` / `desktop:pack:win` | 打包 macOS `.dmg` 或 Windows NSIS 安装包 |
| `pnpm build` | 全量构建各 workspace 包、前端产物与 VS Code 扩展 |
| `pnpm build:vscode` | 构建 VS Code 扩展内置所需的全套前端、服务端与剧本产物 |
| `pnpm typecheck` | 全仓 10 包严格 TypeScript 类型检查 |
| `pnpm test` | 全仓构建并运行单元测试套件 |
| `pnpm eval` | 运行 10 套 AI Agent 工程评测基线并刷新评测报告 |
| `pnpm mcp` | 构建并以 `stdio` 模式启动 ThoughtTour MCP Server |

</details>

---

## 自动化评测基线（`pnpm eval`）

项目内置 `@thought-tour/eval` **10 套自动化评测套件**，不靠体感调 Prompt，所有关键能力均有离线确定性基准与本地端到端复现数据（完整报告见 [`benchmarks/EVAL_REPORT.md`](benchmarks/EVAL_REPORT.md)）：

| 评测维度 | 关键实测指标 |
| --- | --- |
| **Prompt Prefix 稳定性（KV-Cache）** | 28 轮长任务前缀稳定性 **`40.7% → 92.6%`**，离散翻转仅 `2` 次，实体保留 **`100.0%`** |
| **Hub-Damped PPR Graph-RAG** | 8 项架构查询（`<= 2000 tok`）Recall@5 从 Literal **`29.2%`** / Naive PPR **`32.3%`** 提升至 **`68.8%`**（Recall@8 **`81.3%`**），MRR **`0.938`** |
| **增量 AST 图谱缓存** | 245 文件冷启 vs 暖命中 **`998ms → 147ms（6.79x）`**，暖命中 `0` 重解析，输出 `100%` 等价 |
| **AST 事实验证 & 1-Shot 自修复** | 20 例标注集 **F1 `1.000`**（误报 `0.0%`）；坏稿一次自修复 Grounding **`0.389 → 1.000`** |
| **反模式体检 & 4-Agent 保真解析** | DSH / Claude Code / Codex / Gemini CLI 步数与文件归因 **`100.0%`**，4 类反模式 **F1 `1.000`** |
| **步骤分叉 Diff & 记忆失效防泄露** | 第 4 步分叉健康分 **`80 → 90`**；锚定文件改 1 删 1 后陈旧记忆泄露 **`0.0%`** |

```bash
# 一键复现 10 套离线 + 本地端到端基线
pnpm eval

# 接入真实模型端点跑多模型 Cost / Quality / Latency Pareto 矩阵
pnpm --filter @thought-tour/eval eval --live --models=deepseek-chat,gpt-4.1-mini --judge-model=gpt-4.1-mini
```

---

## 本地优先与安全隐私

- **纯环回运行**：服务默认仅监听 `127.0.0.1`，无任何隐藏上报、遥测采集或第三方统计埋点；可选轻量 GitHub Release 版本提醒（12h 缓存、4s 超时、离线静默，可通过 `THOUGHT_TOUR_DISABLE_UPDATE_CHECK=1` 关闭）。
- **跨 SSE 分片流式脱敏**：`SecretVault.redactStreamChunk` 维护前缀扣留缓冲，即便密钥被网络分片从中间截断也能完整脱敏为 `[redacted]`。
- **文件系统与只读边界防护**：目录与文件访问均校验 `realpath` 归属、`O_NOFOLLOW | O_NONBLOCK`、`ino/dev` 防置换与二进制探针，默认屏蔽 `.git`、`.env*`、`.ssh`、`*.pem/*.key` 等敏感路径。
- **原子安全落盘**：本地配置（`~/.thought-tour/config.json`）、历史会话与 `.thought-tour/repo-memory.json` 均以临时文件 + `0o600` 权限原子落盘。

---

## 版本发布说明 (Release Notes)

- [**v0.2.0**](docs/releases/v0.2.0.md)：静态 HTML 无损回导为动态会话、CLI 一步式 `diff` / 无头 `export` / `import`、三端行内 Review 批注闭环（Web 旗标/标尺 + `⌘K` + VS Code CodeLens/右键批注）、Tauri v2 桌面端原生打开仓库/窗口记忆/拖放与另存为、探索图谱模块折叠与 SVG/PNG 导出、14 门语言（新增 Swift/Dart/PHP/Ruby）、10 MCP Tools 与日常 CI/商店发布流水线。
- [**v0.1.1**](docs/releases/v0.1.1.md)：新增单文件离线交互式 HTML 导览导出、Git Commit/PR 拓扑导览模式、行内 Review 批注与结构化 Fix Prompt 一键派发、Rust 10 语言 AST/高亮与多跳函数调用链（Call Hierarchy）、跨会话全文检索（v2 索引）、轻量更新提醒及 VS Code Marketplace / Open VSX 商店打包就绪。
- [**v0.1.0**](docs/releases/v0.1.0.md)：首个公开跨平台发布版（macOS Liquid Glass 桌面端、Windows NSIS 安装包、自包含 VS Code Companion `.vsix`、三栏联动工作台、4 类 Agent 实时监听、时间旅行分叉与 OTel/MCP 开放协议）。

---

## 延伸文档 & License

- [系统架构与 4 层 DAG 设计](docs/ARCHITECTURE.md)
- [产品与工作台交互设计](docs/PRD-AND-UI-DESIGN.md)
- [VS Code 伴生扩展说明](apps/vscode-extension/README.md)
- [完整评测报告](benchmarks/EVAL_REPORT.md)
- [版本发布日志（v0.2.0）](docs/releases/v0.2.0.md)

本项目基于 [MIT License](LICENSE) 开源。如果 ThoughtTour 帮你更轻松地看懂了 Coding Agent 的工作过程或陌生代码库，欢迎点一颗 **Star** 支持！
