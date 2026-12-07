# ThoughtTour

**把开放思维链与 Coding Agent 的黑盒探索，变成可交互、可核验、可分叉重演的代码架构导读工作台。**

![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.15-339933?style=flat-square&logo=node.js&logoColor=white)
![pnpm](https://img.shields.io/badge/pnpm-10.0-F69220?style=flat-square&logo=pnpm&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-stdio%20Server-111827?style=flat-square)
![OpenTelemetry](https://img.shields.io/badge/OpenTelemetry-GenAI%20gen__ai.*-4F46E5?style=flat-square)
![VS Code](https://img.shields.io/badge/VS%20Code-Self--Contained%20VSIX-007ACC?style=flat-square)
![License: MIT](https://img.shields.io/badge/License-MIT-10B981?style=flat-square)

---

ThoughtTour 是一个**本地优先（Local-First）**的代码导读、Agent 轨迹审计与架构推演工作台。它不把代码仓一次性塞成令人头晕的节点蜘蛛网，而是把「静态 AST 代码图谱 + 增量推理轨迹 + 并发解说与事实验证 + 时间旅行分叉 + MCP / OTel 开放协议」串成一个左看源码、右长图谱、底部按需精讲的轻量工作台，并提供独立 Web 界面与自包含 VS Code 伴生扩展。

<p align="center">
  <img src="docs/assets/thought-tour-demo.gif" alt="ThoughtTour 工作台动态演示" width="100%" />
</p>

## 为什么需要 ThoughtTour

当你让大模型或 Coding Agent 接手一个陌生项目、排查跨模块 Bug 或审查一份大型改动时，常见体验往往是刷完一屏幕终端日志依然一头雾水：

| 传统读代码 / 刷 Agent 日志的痛点 | ThoughtTour 的做法 |
| --- | --- |
| **只看到“读了某文件”，不知道“为什么读、还排除了什么”** | **Actor + Narrator 双模型协作**：主模型专注搜读推演，解说模型异步提炼「动机 / 发现 / 易踩坑 / 架构线索 / 苏格拉底自测」。 |
| **传统依赖图一上来铺满全仓，反而看不清因果链** | **随注意力生长的迷雾探索图**：开局留白，仅随 `[0 .. 当前步]` 点亮访问节点与调用边，其余线索自动折叠为 `+N` 胶囊。 |
| **模型总结容易编造不存在的路径、符号或行号** | **确定性 AST 事实验证 + 1-Shot 自修复**：对照代码图谱与真实文件行号核验每一份解说，发现幻觉自动附带证据触发单轮自修复。 |
| **第 K 步开始盲目翻页走偏，只能推倒从头重跑** | **步骤级时间旅行分叉（Fork from Step #K）**：冻结前 K-1 步证据与已精讲卡片，注入纠偏指令或切换模型重跑并生成定量 Diff。 |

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

## 核心能力一览

### 1. 随注意力生长的迷雾探索图与轻量代码工作台
- **双视图图谱探索**：在「探索轨迹」与「模块蓝图（Blueprint）」间切换；底层使用支持最近外层 `tsconfig`/`jsconfig` 别名、Workspace 包映射与 Barrel 重导出穿透（`export * from` / `export * as`）的静态 AST 图谱（TypeScript / JavaScript / Python / Go），并配备两级缓存加快本地加载。
- **Hub-Damped PPR 上下文打包**：通过 IDF 饱和播种、逆度阻尼与边类型加权避免 `types.ts`、`index.ts` 等公共枢纽文件把核心实现挤出 Top-K。
- **渐进式 IDE 交互**：自研单遍状态机词法高亮器与 `>400` 行定高虚拟滚动（`23px`），代码焦点区平滑聚光灯定位；采用二叉树分屏工作区（5 种预设布局 + 6 个自定义预设 + 15 步撤销），次级抽屉按需弹出或一键停靠分屏。

### 2. 双模型协同：Actor 查仓 + Narrator 异步精讲与核验
- **开放思维链与双协议运行时**：主执行模型（Actor）支持 Chat Completions 与 Responses API 双协议、同时解析 `reasoning_content` 与 `<think>...</think>`，自带 11 个安全只读/Git 探索工具与有界并发批执行（按原始调用顺序回填状态）。
- **KV-Cache 友好的工作记忆与护栏**：`PrefixStableContextManager` 用双阈值滞后离散 Epoch 折叠代替逐轮滑动截断，最大程度保持前缀稳定复用厂商 Prompt Cache；`ToolCallGuard` 提供参数规范化幂等缓存、并发单飞去重与环路拦截。
- **游标就近调度与零延迟兜底**：即使不配置 Narrator API Key，也会由规则引擎 0ms 生成即时摘要；启用后按用户当前阅读光标 `[selected, selected+1, selected+2]` 抢占并发精讲，并在切换步骤或会话时立即取消在途请求。
- **事实验证与 6 工具取证对话**：每一份精讲都会经过 AST/Trace Grounding 核验（路径、符号、真实行号与步骤引用）并支持单轮诊断式自修复；拆解助手支持基于 6 个只读取证工具的多轮并发问答与流式工具进度展示。

### 3. 多源 Coding Agent 轨迹导入与反模式诊断
- **一次接入 4 类主流 Agent 日志**：自动发现、导入并支持实时增量监听本机 **DSH**（并发快照 + RFC 帧界切片解码多帧 `.jsonl.zstd`）、**Claude Code**、**Codex** 与 **Gemini CLI** 会话记录。
- **4 类探索反模式健康体检**：自动计算会话健康分（100 分起扣）并精准标记 `doom_loop`（重复空转）、`blind_paging`（对已有 AST 符号的文件连续整页盲翻）、`unverified_hub_edit`（修改高扇出枢纽文件后未核查调用方）与 `tool_error_streak`，支持一键从问题步直接分叉纠正。

### 4. 步骤级时间旅行分叉（Fork from Step #K）与反事实对比
- 当你在回放或推演中发现 Agent 在第 K 步开始走偏，点击「从当前步分叉重跑」即可冻结 `[0 .. K-1]` 步前缀证据、预热只读观测缓存、保留已完成的精讲卡片，并按目标模型协议无缝重建上下文。
- 你可以注入明确纠偏指令（`forkGuidance`），甚至单独切换新分支的 `actorModel`、`reasoningEffort` 与步数上限，完成后自动产出两条轨迹的**反事实定量 Diff**（健康分变化、步数与 Token 差异、已解决与新增反模式、模块覆盖对比）。

### 5. 会随代码变更自动失效的跨会话仓库记忆
- 探索完成时自动从已证实不变量、已推翻假设、已核验陷阱与高扇出核心角色中蒸馏结构化记忆，安全落盘于目标仓 `.thought-tour/repo-memory.json`。
- 每次新会话或 MCP 召回都会逐条校验锚定文件的 **SHA-256 摘要** 与实时 **CodeGraph AST 符号**；一旦锚定文件被改动、符号被重命名或文件被删除，对应记忆立即拦截失效，从根源避免“过期记忆污染后续会话”。

### 6. 开放协议与双端生态（VS Code 扩展 / MCP Server / OTel GenAI）
- **自包含 VS Code 伴生扩展**：将扩展宿主、本地服务、Web 前端与内置剧本直接打成单一 `.vsix`，在 VS Code 右侧原生分屏展开工作台，点选探索节点或步进时左侧编辑器自动高亮对应代码区间、展示语义悬浮提示并支持「划词问拆解助手」。详见 [VS Code 扩展说明](apps/vscode-extension/README.md)。
- **零依赖 `stdio` MCP Server**：对外暴露 **8 个工具**（`get_repo_overview`、`pack_context`、`find_symbol`、`read_symbol`、`find_references`、`inspect_dependencies`、`get_trajectory_diagnostics`、`recall_repo_memory`）与 **3 项资源**（`thought-tour://blueprint`、`thought-tour://sessions/recent`、`thought-tour://memory`），让外部 Coding Agent 直接复用图谱打包与跨会话记忆。
- **OpenTelemetry GenAI & USD FinOps**：内置符合 `gen_ai.*` 语义规范的 OTLP/JSON 链路导出（根 `invoke_agent` + `execute_tool` + `chat` Span 树），并内置多模型定价表精确计量单会话美元开销与 KV-Cache 节省额。

---

## 5 分钟快速上手

### 环境要求
- **Node.js**：`>= 22.15.0`
- **pnpm**：`10.x`（推荐 `corepack enable` 或自行安装）

### 1. 安装依赖与构建

```bash
pnpm install
pnpm build
```

### 2. 启动工作台（指向任意本地代码仓）

```bash
# 对当前仓库或任意指定目录启动独立工作台（默认自动打开浏览器）
node apps/server/dist/cli.js open /path/to/your/repo

# 或者在本仓开发模式下同时热更新运行服务端与前端
pnpm dev
```

默认本地监听地址：
- **Web 工作台**：`http://127.0.0.1:4318`（`pnpm dev` 热更新前端端口为 `http://127.0.0.1:5173`）
- **VS Code 协同 WebSocket**：`ws://127.0.0.1:4318/ws`

### 3. 四种常用打开方式

#### 方式 A：零 API Key 直接体验（本地导读 + 导入本机 Agent 日志）
- 不配置任何模型密钥即可使用右上角「模型配置」中的 **「本地图谱引导模式」**，基于真实 AST 图谱体验逐层架构漫游与代码联动高亮。
- 点击顶部 **「导入会话 / DSH」**，可直接导入并回放或 Live 监听本机已有的 DSH、Claude Code、Codex 或 Gemini CLI 会话轨迹，体验反模式体检与迷雾探索图。

#### 方式 B：接入双模型跑通开放思维链（Open-CoT）
点击界面右上角 **「模型配置」**（配置本地落盘于 `~/.thought-tour/config.json`，权限 `0600`）：
- **主执行模型（Actor）**：兼容 DeepSeek（`deepseek-reasoner`）、Qwen3、GLM、OpenAI（Chat Completions / Responses API）、Ollama、vLLM 等端点。
- **插件解说模型（Narrator）**：推荐配置轻量快模型（如 `deepseek-chat`、`gpt-4.1-mini`、`qwen-plus` 或本地小模型）承担异步精讲与划词取证问答。

#### 方式 C：作为 MCP Server 接入 Claude Code / Codex
构建完成后（`pnpm build`），将以下配置加入你的 MCP 客户端配置即可让外部 Agent 直接调用 ThoughtTour 的 Hub-Damped PPR 上下文打包、依赖影响分析与带失效校验的跨会话记忆：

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

#### 方式 D：构建并安装 VS Code 伴生扩展

```bash
pnpm build:vscode
pnpm --filter thought-tour-vscode package:vsix
```

在 VS Code 命令面板执行 **Extensions: Install from VSIX...**（或运行 `code --install-extension apps/vscode-extension/thought-tour-vscode-0.1.0.vsix`），即可通过命令 `ThoughtTour: 打开右侧导读工作台` 一键拉起嵌入式工作台并与左栏编辑器实时联动。

---

## 架构概览

ThoughtTour 采用 **4 层单向依赖 DAG** 的 9 包 Monorepo 架构，共享契约层 `@thought-tour/shared` 保持零运行时第三方依赖，确保同时兼容服务端 Node、浏览器端 Vite 与扩展端 CJS Bundle：

```mermaid
flowchart TB
  subgraph L4["Layer 4 · Presentation & IDE Companion"]
    WEB["apps/web (React 19 + Dock + Mist Graph)"]
    VSIX["apps/vscode-extension (Companion VSIX)"]
  end

  subgraph L3["Layer 3 · Local Daemon & Integrations"]
    SRV["apps/server (HTTP + WS + Scheduler + SecretVault)"]
    MCP["packages/mcp-server (8 Tools / 3 Resources stdio MCP)"]
    EVAL["packages/eval (10 Eval Suites + Pareto Matrix)"]
  end

  subgraph L2["Layer 2 · Agent Runtime & Narration"]
    TI["packages/trace-ingest (DSH/Claude/Codex/Gemini + Open-CoT + PrefixStable)"]
    NAR["packages/narrator (Verifier + 1-Shot Repair + 3D Judge + Diff + Chat)"]
  end

  subgraph L1["Layer 1 · Static Code Graph & Memory"]
    CG["packages/code-graph (AST + Hub-Damped PPR + GraphCache + RepoMemory)"]
  end

  subgraph L0["Layer 0 · Zero-Dep Pure TS Contracts"]
    SH["packages/shared (Types + OTel gen_ai.* Exporter + USD Pricing)"]
  end

  WEB <-->|"HTTP REST / WS /ws"| SRV
  VSIX <-->|"HTTP / WS /ws"| SRV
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

### 目录结构

```text
thought-tour/
├── apps/
│   ├── server/             # 本地 CLI、REST API、WebSocket 中心、跨片脱敏、遥测与会话存储
│   ├── web/                # React 19 工作台（二叉树分屏、迷雾图、虚拟化高亮代码窗、分叉对比 UI）
│   └── vscode-extension/   # 自包含 VS Code 伴生扩展（纯状态归约器 + 编辑器装饰同步）
├── packages/
│   ├── shared/             # 零依赖纯 TS 类型、WS 协议、W3C OTel gen_ai.* 导出与 USD 定价表
│   ├── code-graph/         # AST 图谱抽取、Hub-Damped PPR 打包器、增量缓存与 Hash 失效跨会话记忆
│   ├── trace-ingest/       # 4 类 Agent 日志解析、Open-CoT 双协议循环、PrefixStable 与 ToolCallGuard
│   ├── narrator/           # 规则/LLM 精讲、AST 核验自修复、3D Judge、反模式诊断、Diff 与 6 工具问答
│   ├── mcp-server/         # 零第三方依赖 JSON-RPC 2.0 stdio MCP Server（8 工具 / 3 资源）
│   └── eval/               # 10 套自动化评测基准（含 --live 多模型 Pareto 前沿矩阵）
├── skills/                 # 4 套可编辑拆解剧本与便携 skill（skills/thought-tour-trace/SKILL.md）
├── benchmarks/             # 最新自动生成的评测报告 (EVAL_REPORT.md / eval-report.json)
└── docs/                   # ARCHITECTURE.md 与 PRD-AND-UI-DESIGN.md 深度设计文档
```

---

## 自动化评测基线（`pnpm eval`）

为了避免“靠体感调 Prompt”，项目内置了 `@thought-tour/eval` **10 套自动化评测套件**（针对本仓 `124` 个文件、`315` 条导入边、`1,580` 条 AST 符号引用边、`9` 个模块，完整数据与口径详见 [`benchmarks/EVAL_REPORT.md`](benchmarks/EVAL_REPORT.md)）：

| 评测套件 | 核心实测结果 | 评测性质 |
| --- | --- | --- |
| **1. 上下文压缩消融** | 28 轮长任务 Prompt Prefix 稳定性 **`40.7% → 92.6%`**；仅 **`2`** 次离散 Epoch 翻转；平均字符 **`-48.5%`**；实体保留 **`100.0%`** | 离线确定性消融 |
| **2. Graph-RAG 三路消融** | 8 项架构查询（`<= 2000` tok）Recall@5 从 Literal **`29.2%`** / Naive PPR **`45.8%`** 跃升至 **`72.9%`**（R@8 **`79.2%`**），MRR **`0.692 → 0.938`** | 离线确定性消融 |
| **3. 增量图谱缓存** | 124 文件冷启 vs 暖命中 **`151ms → 10ms（15.1x）`**，复用 `124 / 0` 且图谱 **`100%`** 等价；60 文件单改 **`59 / 1（1ms）`** | 离线实仓基准 |
| **4. AST 事实核验器** | 20 例标注集 Precision / Recall / **F1 `1.000`**，Clean 误报率 **`0.0%`**（`1.000 vs 0.675`） | 离线确定性基准 |
| **5. 诊断与并发防环路** | 4 类反模式检测 **F1 `1.000`**；有界并发只读批耗时 **`18ms vs 35ms（1.94x）`** | 离线确定性基准 |
| **6. 1-Shot 自修复与取证对话** | 3 例坏稿一次自修复 Grounding **`0.389 → 1.000`**（**`100.0%`**）；多跳问答 **`100.0%`** 通过（均值 `2` 次调用） | 本地 Mock SSE E2E |
| **7. 步骤级分叉与反事实 Diff** | 第 4 步分叉重跑健康分 **`80 → 90（+10）`**，步数 **`8 → 6`（`improved`）**，消除 `blind_paging` | 本地 Mock SSE E2E |
| **8. 4-Agent 黄金轨迹基准** | 端到端解析 DSH / Claude Code / Codex / Gemini CLI 步数保真 **`100.0%`**、文件归因 **`100.0%`**、反模式 **F1 `1.000`** | 离线端到端基准 |
| **9. 跨会话记忆与 OTel 导出** | 蒸馏 `5` 条 / 新鲜召回 `100.0%`；改 1 删 1 后失效 `2` 条（陈旧泄露 **`0.0%`**）；OTLP `6` Span PASS；单会话 `$0.0064` / 省 `$0.0040` | 离线实仓 + OTLP 校验 |
| **10. AST 封顶 3D Judge & Pareto** | 3D 单调区分 **`4.820 > 3.232 > 1.732（PASS）`**，Mock `5.0` 裁判被硬封顶 **`factuality = 2.5`**；参考 Pareto 含 `deepseek-chat / gpt-4.1-mini / claude-sonnet-4` | 离线 + Mock Judge E2E |

你也可以一键复现全套评测，或针对真实上游模型跑多模型 Cost / Quality / Latency Pareto 矩阵对比：

```bash
# 运行 10 套确定性及本地端到端基线并刷新 benchmarks/EVAL_REPORT.md
pnpm eval

# 接入真实模型端点跑多模型 Pareto 评测矩阵（需要配置环境变量或对应 API Key）
pnpm --filter @thought-tour/eval eval --live --models=deepseek-chat,gpt-4.1-mini --judge-model=gpt-4.1-mini
```

---

## 本地优先与安全隐私设计

ThoughtTour 以“代码不擅自出域、密钥不漏进前端与日志”为工程底线：
- **纯本地环回运行**：服务默认仅监听 `127.0.0.1:4318`，无任何隐藏上报或第三方统计埋点。
- **跨 SSE 分片流式脱敏**：`SecretVault.redactStreamChunk` 为流式输出维护前缀扣留缓冲，即便一个 API Key 被网络分片从中间劈成两段，也会被拼接识别并完整替换为 `[redacted]`。
- **文件系统与只读边界防护**：目录遍历与文件读取均验证 `realpath` 归属、`O_NOFOLLOW | O_NONBLOCK`、`ino/dev` 防 TOCTOU 置换以及 4KB 二进制探针，默认过滤 `.git`、`.env*`、`.ssh`、`*.pem/*.key` 等敏感路径；模型探索工具默认只读，不会私自改写你的工作区源码。
- **原子安全落盘**：本地配置（`~/.thought-tour/config.json`）、历史会话与 `.thought-tour/repo-memory.json` 均以临时文件 + `0o600` 权限原子落盘。

---

## 常用开发命令 & 延伸文档

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 热更新并行启动本地守护进程与 React 前端工作台 |
| `pnpm build` | 全量构建所有 9 个 workspace 包、前端产物与 VS Code 扩展 |
| `pnpm build:vscode` | 构建打包 VS Code 扩展内置所需的全套前端、服务端与剧本产物 |
| `pnpm typecheck` | 全仓 9 包严格 TypeScript 类型检查 |
| `pnpm test` | 构建并运行全仓 25 套单元测试（166 例测试） |
| `pnpm eval` | 运行 10 套 AI Agent 工程评测基线并生成评测报告 |
| `pnpm mcp` | 构建并以 `stdio` 模式启动 ThoughtTour MCP Server |

延伸设计资料：
- [系统架构与 4 层 DAG 设计](docs/ARCHITECTURE.md)
- [产品与工作台交互设计](docs/PRD-AND-UI-DESIGN.md)
- [VS Code 伴生扩展构建与使用说明](apps/vscode-extension/README.md)
- [完整评测报告](benchmarks/EVAL_REPORT.md)

---

## License

本项目采用 [MIT License](LICENSE) 开源。
