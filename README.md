# ThoughtTour · 开放思维链代码导读与架构推演工作台

**ThoughtTour** 是一个完全独立运行在本地的代码导读与架构引导工作台，面向具备开放思维链（`reasoning_content` / `<think>`）的开源推理模型与 **DSH (DeepSeek Harness)** 会话轨迹。

核心工作流：

1. **先生成代码结构图**：基于静态 AST 与依赖分析（TypeScript / JavaScript / Python / Go）自动构建模块分区、PageRank 核心入口与影响面（Blast Radius）图谱。
2. **让模型执行/推演任务（或导入 DSH 真实会话）**：支持直连 OpenAI 兼容开放思维链模型（DeepSeek / Qwen3 / GLM / Ollama / vLLM）、导入并实时监听本机 `~/.dsh/sessions` 轨迹，或零 Key 的本地图谱导读模式。
3. **插件解说模型实时解释「为什么要这么做」**：模型每思考一步、每搜索或阅读一段代码，独立的插件解说模型（Narrator Plugin）将其蒸馏成易懂的「动机 + 发现 + 重点关注行 + 影响面 + 苏格拉底自测问题」（无 Key 时自动使用实时规则解说，有 Key 时自动异步升级为插件模型精讲）。
4. **UI 全联动高亮 + 上一步 / 下一步漫游**：结构图自动点亮思考路径序号与影响面、代码视图自动滚动高亮行并展示行内提示，同时可通过 WebSocket 与独立 VS Code 插件双向同步。

---

## 目录结构

```text
packages/
  shared/            跨端统一数据类型与 WebSocket 协同协议
  code-graph/        AST / 静态依赖分析、PageRank 核心入口与 Blast Radius
  narrator/          插件解说模型（即时规则引擎 + LLM 苏格拉底精讲）
  trace-ingest/      DSH 多帧 zstd 日志解析/监听、Open-CoT 执行器、本地图谱导读
apps/
  server/            独立 CLI + HTTP API + WebSocket 协同守护进程
  web/               React + SVG 沉浸式代码结构图与分步导读工作台
  vscode-extension/  薄 VS Code 配套插件（高亮区间、行内提示、上/下一步联动）
docs/
  ARCHITECTURE.md    4 层架构与 WebSocket 协同协议说明
```

---

## 快速开始

### 1. 安装依赖并构建

```bash
pnpm install
pnpm build
```

### 2. 启动工作台

```bash
# 对当前目录或任意本地仓库启动服务
node apps/server/dist/cli.js open /path/to/your/repo

# 或者在开发模式下同时热更新启动后端 + 前端
pnpm dev
```

默认监听：
- Web 工作台：`http://127.0.0.1:4318`（`pnpm dev` 时 Vite 代理端口为 `http://127.0.0.1:5173`）
- VS Code WebSocket 端点：`ws://127.0.0.1:4318/ws`

### 3. 配置双模型（主执行模型 Actor + 插件解说模型 Narrator）

在 Web 工作台右上角点击 **「模型配置」**（配置文件保存在 `~/.thought-tour/config.json`，权限 `0600`）：

- **主执行模型（Actor · Open-CoT）**：支持 DeepSeek Reasoner、Qwen3、GLM、Ollama、vLLM 等兼容 `/v1/chat/completions` 的开放思维链端点（同时解析 `reasoning_content` 与 `<think>...</think>`）。不配置 API Key 时，也可使用 **「本地图谱引导模式」** 在真实代码库中体验完整图谱高亮与分步导读。
- **插件解说模型（Narrator Plugin）**：专门负责把原始 CoT 翻译成「为什么要这么做」的轻量快模型（如 `deepseek-chat`、`qwen-plus` 或本地 Ollama 模型）。即使关闭或未配置 Key，也会立即产出规则解说保障流畅交互。

### 4. 导入本机 DSH 真实会话（回放 / 实时监听）

点击顶部 **「导入 DSH 会话」**，会自动扫描本机 `~/.dsh/sessions` 下的历史与进行中会话（原生支持 DSH 多帧 `session.v4.jsonl.zstd` 追加格式）：
- **回放模式**：一键将完整思考与工具调用链映射为结构图步进导读。
- **实时监听（Live Watch）**：随 DSH 继续执行实时增量解析新步骤并同步高亮。

### 5. VS Code 配套插件联调

1. 已通过 `pnpm build` 自动打包生成 `apps/vscode-extension/dist/extension.js`。
2. 在 VS Code 中打开 `/Users/chengzi/Code/GitHub/thought-tour/apps/vscode-extension` 目录，按 `F5` 启动 Extension Development Host（或使用 `vsce package` 打包安装）。
3. 在新窗口中打开目标项目，侧边栏会出现 **ThoughtTour** 指南图标，状态栏点击即可连接 `ws://127.0.0.1:4318/ws`：
   - 在 Web 工作台点 **「上一步 / 下一步」**（或键盘 `←` / `→`），VS Code 会自动打开对应文件、居中滚动并高亮目标代码行区间、在行尾显示 `💡` 思维提示。
   - 在 VS Code 侧边栏点击 **「上一步 / 下一步」**，Web 端结构图与工作台也会同步切换。

---

## 常用脚本

```bash
pnpm test        # 构建 packages 并运行 code-graph / narrator / trace-ingest 单元测试
pnpm typecheck   # 全量 workspace TypeScript 类型检查
pnpm build       # 构建全部 packages、server、web 前端与 VS Code 插件
```
