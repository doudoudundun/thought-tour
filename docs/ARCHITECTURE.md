# ThoughtTour 架构设计

ThoughtTour 采用 **本地守护进程为核心、Web 与 VS Code 各自作为轻客户端** 的解耦架构，完全独立于任何宿主编辑器或外部平台。

## 1. 四层核心架构

```text
+-------------------------------------------------------------------+
|  4. 协同展示层 (Presentation & IDE Bridge)                        |
|     - apps/web: SVG 结构图路径高亮 + 聚焦代码视图 + 思维卡片      |
|     - apps/vscode-extension: 行区间高亮 + 行尾批注 + 侧边栏控制   |
+---------------------------------+---------------------------------+
                                  | HTTP REST + WebSocket (/ws)
+---------------------------------v---------------------------------+
|  3. 守护进程编排层 (apps/server)                                  |
|     - 状态管理 (CodeGraph / TourSession / DualModelConfig)        |
|     - 实时增量广播 step.added / step.narrated / step.active       |
+----------------+--------------------------------+-----------------+
                 |                                |
+----------------v----------------+  +------------v-----------------+
|  2. 轨迹采集与执行层             |  |  1. 静态架构底座层            |
|     (packages/trace-ingest)      |  |     (packages/code-graph)     |
|  - DSH 多帧 zstd 解析 & Live监听 |  |  - TS/JS AST + Py/Go 解析    |
|  - Open-CoT API 工具循环执行     |  |  - PageRank 核心文件排序      |
|  - 零 Key 本地图谱引导执行器     |  |  - 上下游 Blast Radius 影响面 |
+----------------+----------------+  +------------+-----------------+
                 |                                |
                 +---------------+----------------+
                                 |
+--------------------------------v----------------------------------+
|  插件解说层 (packages/narrator)                                   |
|  - 即时层: 基于原始 CoT + 工具证据 + 图谱邻域零延迟生成规则解说   |
|  - 插件模型层: 独立快模型异步蒸馏「为什么要这么做」与苏格拉底问题 |
+-------------------------------------------------------------------+
```

## 2. 插件解说模型（Dual-Model）设计

1. **即时兜底（0 延迟、无额外 Token）**：每当模型完成一次思考或工具调用，先基于 `rawReasoning` 的动机/转折片段、工具参数输出和 `CodeGraph` 邻域信息，立即生成一份可读 `NarratorNote`（`source: "heuristic"`），保证前端与 VS Code 第一时间亮起。
2. **异步精讲升级（Narrator Plugin LLM）**：当用户启用插件解说模型时，后台并发调用配置的轻量模型（自动剥离模型自身可能带有的 `<think>...</think>` 与 Markdown 围栏），产出结构化 JSON 后通过 `step.narrated` 覆盖更新卡片与 VS Code 行内批注。

## 3. WebSocket 协同协议 (`/ws`)

### 客户端 -> 服务端 (`ClientWsCommand`)
- `client.hello`: `{ type: "client.hello", role: "web" | "vscode" }`
- `nav.select`: `{ type: "nav.select", stepIndex: number }`
- `nav.next`: `{ type: "nav.next" }`
- `nav.prev`: `{ type: "nav.prev" }`
- `nav.liveFollow`: `{ type: "nav.liveFollow", liveFollow: boolean }`

### 服务端 -> 客户端 (`ServerWsEvent`)
- `session.state`: `{ type: "session.state", graph, session, clients }`
- `graph.ready`: `{ type: "graph.ready", graph }`
- `step.added`: `{ type: "step.added", step, activeStepIndex }`
- `step.narrated`: `{ type: "step.narrated", stepIndex, narrator }`
- `step.active`: `{ type: "step.active", activeStepIndex, liveFollow }`
- `session.status`: `{ type: "session.status", status, error? }`
- `clients.status`: `{ type: "clients.status", clients }`
