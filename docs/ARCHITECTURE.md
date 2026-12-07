# ThoughtTour 架构设计

ThoughtTour 采用 **本地守护进程为核心、Web 与 VS Code 各自作为轻客户端** 的解耦架构，完全独立于任何宿主编辑器或外部平台。

---

## 1. Monorepo 四层单向依赖 DAG

```text
+-------------------------------------------------------------------+
|  4. 展示与 IDE 协同层 (Presentation & IDE Bridge)                 |
|     - apps/web: 模块化工作台（Dock 分屏 + 弹出式总览/对话）         |
|     - apps/vscode-extension: 行间高亮 + 行尾批注 + 侧边栏指南     |
+---------------------------------+---------------------------------+
                                  | HTTP REST + WebSocket (/ws)
+---------------------------------v---------------------------------+
|  3. 守护进程编排层 (apps/server)                                  |
|     - WorkbenchState 门面协同配置、会话、广播、队列与落盘           |
+----------------+--------------------------------+-----------------+
                 |                                |
+----------------v----------------+  +------------v-----------------+
|  2. 轨迹采集与执行层             |  |  1. 静态架构底座层            |
|     (packages/trace-ingest)      |  |     (packages/code-graph)     |
|  - DSH / Claude / Codex 增量流   |  |  - TS/JS AST + Py/Go 解析    |
|  - Open-CoT API 工具循环执行     |  |  - 模块分层蓝图 & PageRank    |
|  - 零 Key 本地图谱引导执行器     |  |  - 上下游 Blast Radius 影响面 |
+----------------+----------------+  +------------+-----------------+
                 |                                |
                 +---------------+----------------+
                                 |
+--------------------------------v----------------------------------+
|  插件解说层 (packages/narrator)                                   |
|  - 即时层: CoT + 工具证据 + 图谱邻域 0 延迟规则解说与阶段巩固      |
|  - 插件模型层: 异步蒸馏 step 精讲、全局意图、假设账本与覆盖缺口   |
+--------------------------------+----------------------------------+
                                 |
+--------------------------------v----------------------------------+
|  0. 共享契约层 (packages/shared) — 零运行时第三方依赖 (`pricing.ts`, `otel-export.ts`, `types.ts`) |
+-------------------------------------------------------------------+
```

---

## 2. 服务端内部服务划分 (`apps/server/src/`)

`WorkbenchState` ([state.ts](../apps/server/src/state.ts)) 作为统一编排门面，将横向关注点拆分为 7 个单职责模块：

- [secrets.ts](../apps/server/src/secrets.ts) (`SecretVault`)：维护已发现凭证集合与正则脱敏器，提供 `redact`、`safe` 与跨 chunk 流式前缀缓存脱敏 `redactStreamChunk`。
- [config-store.ts](../apps/server/src/config-store.ts)：配置校验 (`InputError`, `updateConfig`)、端点脱敏摘要 (`summarizeEndpoint`) 与 `O_NOFOLLOW` + `0o600` 原子读写 (`loadPersistedConfig`, `writeConfig`)。
- [ws-hub.ts](../apps/server/src/ws-hub.ts) (`WsClientHub`)：跟踪 `web` / `vscode` 客户端连接数，统一经 `SecretVault.safe` 脱敏后发送或广播。
- [chat-stream.ts](../apps/server/src/chat-stream.ts) (`ChatStreamBuffer`)：按 60ms 窗口合并流式 `contentDelta` / `reasoningDelta` 增量并在消息结束时冲刷尾部分片。
- [narration-scheduler.ts](../apps/server/src/narration-scheduler.ts) (`NarrationScheduler`, `buildNarratorInput`)：聚合符号重叠、AST 下一步调用边 (`symbolEdges`)、前置步骤摘要及匹配到的跨会话仓库记忆 (`repoMemories`)，并以游标就近优先和有界并发执行 LLM 精讲。
- [telemetry-store.ts](../apps/server/src/telemetry-store.ts) (`SessionTelemetryTracker`)：基于 [`pricing.ts`](../packages/shared/src/pricing.ts) 聚合单会话各角色 LLM Token 消耗、Prompt Cache 命中率、美元预估成本 (`estimatedCostUsd`) 与 KV-Cache 节省 (`cacheSavingsUsd`)、Avg / P95 延迟、TTFT、Grounding 得分与 Loop Guard 拦截统计，并暴露 `GET /api/telemetry` 与 OTLP 链路导出 `GET /api/session/otel`、`GET /api/sessions/:id/otel`。
- [session-history.ts](../apps/server/src/session-history.ts) (`SessionHistory`)：最多保留 30 份历史会话，结合 `.index.json` 轻量元数据缓存实现快速列表与原子清理。

---

## 3. VS Code 扩展伴侣划分 (`apps/vscode-extension/src/`)

[extension.ts](../apps/vscode-extension/src/extension.ts) 作为纯组装根（Composition Root），负责注册命令并连接以下独立模块：

- [ws-client.ts](../apps/vscode-extension/src/ws-client.ts) (`DaemonWsClient`, `reduceSessionEvent`)：纯事件归约器（不依赖 `vscode` API，可直接单元测试）与指数退避重连 WebSocket 客户端。
- [editor-sync.ts](../apps/vscode-extension/src/editor-sync.ts) (`EditorSyncController`)：管理 5 类编辑器装饰器，执行工作区路径校验、行区间焦点定位、词级语义高亮与悬停恢复。
- [sidebar-webview.ts](../apps/vscode-extension/src/sidebar-webview.ts) & [sidebar-template.ts](../apps/vscode-extension/src/sidebar-template.ts)：一次性注入侧栏 Shell HTML，并通过 `postMessage` 增量推送 `SidebarRenderState`。
- [workbench.ts](../apps/vscode-extension/src/workbench.ts) & [local-server.ts](../apps/vscode-extension/src/local-server.ts)：嵌入式工作台 `iframe` 桥接与随扩展按需拉起的本地后台服务管理。

---

## 4. 前端分层与「渐进式弹出 + 按需停靠」设计 (`apps/web/src/`)

### 目录职责边界

- `shell/` — 应用级协调与交互壳层：
  - [overlayState.ts](../apps/web/src/shell/overlayState.ts) & [useOverlayManager.ts](../apps/web/src/shell/useOverlayManager.ts)：单一活跃抽屉状态机 (`none | intent | chat | tool | dsh | config`)，统一 `Escape` 优先级（抽屉 → 最大化分屏）及与停靠态的互斥收敛 (`reconcileDrawerOnDock`)。
  - [useWorkbenchLayout.ts](../apps/web/src/shell/useWorkbenchLayout.ts)：管理 `DockWorkspace` 二叉分屏/多标签树、15 步撤销栈、自定义预设及 `Alt+Shift+1–5 / Z / M` 快捷键。
  - [useVsCodeBridge.ts](../apps/web/src/shell/useVsCodeBridge.ts)：处理 VS Code 主题变量注入、`ask-selection`、`open-drawer` 及防抖 `hover-target` 同步。
  - [OverlayHost.tsx](../apps/web/src/shell/OverlayHost.tsx)：所有侧滑抽屉的唯一挂载出口，并内置向 `DockWorkspace` 一键「停靠分屏」转化。
- `features/` — 按业务域拆分的独立子模块：
  - `features/intent/`：[IntentPanel.tsx](../apps/web/src/features/intent/IntentPanel.tsx)（同时支持 `overlay` 弹出与 `panel` 停靠）。
  - `features/guide/`：[guideStageModel.ts](../apps/web/src/features/guide/guideStageModel.ts)、[GuideStepBody.tsx](../apps/web/src/features/guide/GuideStepBody.tsx)、[GuidePopovers.tsx](../apps/web/src/features/guide/GuidePopovers.tsx)（包含阶段切换 `stages`、步骤目录 `steps`、线索影响 `context`、原始思考 `cot` 四个按需浮层）。
  - `features/graph/`：[graphGeometry.ts](../apps/web/src/features/graph/graphGeometry.ts)、[GraphToolbar.tsx](../apps/web/src/features/graph/GraphToolbar.tsx)、[BlueprintLayer.tsx](../apps/web/src/features/graph/BlueprintLayer.tsx)、[TrailLayer.tsx](../apps/web/src/features/graph/TrailLayer.tsx)。
- `components/` — 顶层复合视图容器：`TopBar`、`DockWorkspace`、`GuideDock`、`CodeGraphView`、`CodeViewer`、`ChatPanel`、`ToolResultPanel`、`DshDrawer`、`ConfigDrawer`、`ForkSessionModal`。
- `hooks/` & `lib/` — API/WS 数据状态 ([useWorkbench.ts](../apps/web/src/hooks/useWorkbench.ts)) 与纯算法库 (`workbenchLayout.ts`、`explorationGraph.ts`、`blueprintGraph.ts`、`stepPresentation.ts`、`exportTour.ts`、`syntaxHighlight.ts` 等)。
- `styles/` — 模块化 CSS（[index.css](../apps/web/src/styles/index.css) 按序引入 `tokens` → `primitives` → `shell` → `dock` → `guide` → `graph` → `code-and-tool` → `overlays`）。

### 主界面渐进式披露原则

1. **主画布仅保留核心阅读链路**：桌面端默认展示「源码视图 + 步骤精讲 + 探索图谱」；VS Code 嵌入式默认展示「步骤精讲 + 探索图谱」。
2. **次级信息默认弹出（Popover / Overlay）**：
   - 全局阶段/意图/假设账本/覆盖缺口通过 `TopBar` 紧凑「阶段」胶囊或卡片内 `S{n}/{total}` 徽标按需弹出。
   - 双模型对话、工具原始输出、日志导入与模型设置统一由 `OverlayHost` 以侧滑抽屉按需弹出。
   - 图谱显影范围（全链 / 本阶段 / 逐帧）、候选线索与清空操作收敛在工具栏右上角「视图」弹出层；图例通过右下角 `?` 按需开启。
3. **重度用户在需要时一键停靠**：任意 `IntentOverlay`、`ChatOverlay`、`ToolOverlay` 均支持点击「停靠分屏」无缝并入 `DockWorkspace` 二叉分屏或标签页组。

### CSS 统一 `z-index` 层级契约 ([tokens.css](../apps/web/src/styles/tokens.css))

| Token | 值 | 作用域 |
| --- | ---: | --- |
| `--z-canvas-hud` | `4` | 画布悬停提示框、文件元信息胶囊、右下角缩放控制条 |
| `--z-pane-popover` | `16` | 面板内部弹出层（步骤/阶段浮层、图谱视图选项、图例、文件/符号选择器） |
| `--z-drop-preview` | `22` | Dock 分屏拖拽停靠高亮预览框 |
| `--z-topbar` | `34` | 顶部栏及其下方 Repo 切换 / 布局预设浮层 (`calc(var(--z-topbar) + 1)`) |
| `--z-toast` | `38` | 全局错误提示条 |
| `--z-overlay-backdrop` | `42` | 模态背景遮罩与 `OverlayHost` 侧滑抽屉 |
| `--z-drag-ghost` | `60` | 分屏标签拖拽幽灵浮标 |

---

## 5. 双模型解析与 WebSocket 协同协议 (`/ws`)

1. **即时兜底 + 异步精讲**：每步先由 `NarratorEngine.narrateInstant` 零延迟产出规则解说 (`source: "heuristic"`)；启用拆解模型后，`NarrationScheduler` 按游标就近队列异步生成 `source: "llm"` 精讲并通过 `step.narrated` 覆盖。
2. **Client → Server (`ClientWsCommand`)**：`client.hello`、`nav.select`、`nav.next`、`nav.prev`、`nav.liveFollow`、`editor.focus`。
3. **Server → Client (`ServerWsEvent`)**：`session.state`、`graph.ready`、`step.added`、`steps.batch`、`step.narrated`、`step.active`、`session.status`、`session.dossier`、`session.telemetry`、`chat.message`、`chat.delta`、`chat.tool`、`clients.status`、`editor.focus`。

---

## 6. AI Agent 工程引擎、时间旅行分叉、跨会话记忆与评测体系

1. **Hub-Damped PPR 图谱打包器、增量缓存与 Hash 失效跨会话仓库记忆** (`packages/code-graph`)：
   - [context-packer.ts](../packages/code-graph/src/context-packer.ts) (`packGraphContext`)：结合 IDF 饱和查询播种、`1 / log2(2 + inDegree)` 逆度中心性阻尼、同模块邻域加权、Barrel Re-export (`export * from` / `export * as`) 穿透解析与类型/测试枢纽降权，在消除 super-hub 霸榜效应的同时严守 Token 预算。
   - [graph-cache.ts](../packages/code-graph/src/graph-cache.ts) 与 [analyzer.ts](../packages/code-graph/src/analyzer.ts)：基于 `mtime + size + ino + sha256` 将文件 AST 元数据持久化缓存至 `.thought-tour/graph-cache.json`，暖启动直接跳过未改动文件的读取与 TS AST 解析。
   - [repo-memory.ts](../packages/code-graph/src/repo-memory.ts) (`distillMemoriesFromSession`, `recallRepoMemories`, `validateRepoMemories`)：将已证实不变量、已核验易踩坑、高扇出核心角色与被推翻假设持久化到 `.thought-tour/repo-memory.json`（`O_NOFOLLOW` + 原子写盘），每次召回均校验锚定文件 `sha256` 与 AST 符号存在性，自动剔除失效记忆，并开放 `GET /api/memory`、`POST /api/memory/distill` 与 `DELETE /api/memory/:id`。
2. **生产级 Actor 运行时与步骤级分叉** (`packages/trace-ingest`)：
   - [context-manager.ts](../packages/trace-ingest/src/context-manager.ts) (`PrefixStableContextManager`)：以双层阈值 (`hardBudgetChars` + `0.55x softTargetChars`) 执行离散 Epoch 折叠，保证跨轮 Prompt Prefix KV-Cache 稳定性并输出工作记忆摘要，结合 `buildBudgetSteeringHint` 进行步数预算收敛引导。
   - [loop-guard.ts](../packages/trace-ingest/src/loop-guard.ts) (`ToolCallGuard`)：提供基于规范化参数的只读工具幂等缓存、并发去重、Doom Loop 重复拦截与连续 `read_file` 翻页纠偏，并支持从冻结分叉前缀预注入缓存 (`seedObservation`)。
   - [open-cot-runner.ts](../packages/trace-ingest/src/open-cot-runner.ts) & [local-guided-runner.ts](../packages/trace-ingest/src/local-guided-runner.ts)：支持按原序回填的有界并发工具批执行、跨会话 `repoMemoryContext` 注入、`forkPrefixSteps` / `forkGuidance` 前缀历史重构与全链路 Usage / TTFT Telemetry 采集。
3. **可验证解说、3D Judge、轨迹反模式诊断与 Counterfactual Diff** (`packages/narrator` & `apps/server`)：
   - [verifier.ts](../packages/narrator/src/verifier.ts) (`verifyNarratorNote`, `verifySessionDossier`, `verifyChatCitations`, `formatRepairFeedback`)：对照 AST `CodeGraph`、真实行号边界与会话证据校验路径、符号与步骤引用，在 [llm-narrator.ts](../packages/narrator/src/llm-narrator.ts) 触发单轮诊断式 Self-Repair。
   - [judge.ts](../packages/narrator/src/judge.ts) (`evaluateNoteDeterministic`, `evaluateNoteWithJudge`)：从 Factuality (0.45) / Architectural Depth (0.30) / Actionability (0.25) 三维打分，并在 AST Grounding 检出高危幻觉时强制 `factuality <= 2.5` 硬封顶。
   - [diagnostics.ts](../packages/narrator/src/diagnostics.ts) & [trajectory-diff.ts](../packages/narrator/src/trajectory-diff.ts)：检出 `doom_loop`、`blind_paging`、`unverified_hub_edit`、`tool_error_streak` 四类反模式，并在 `POST /api/session/fork` 与 `GET /api/sessions/:id/diff` 支持「从第 `#K` 步分叉重跑」及双轨迹定量对比（健康分、步数、Token 与模块覆盖变化），通过 [ForkSessionModal.tsx](../apps/web/src/components/ForkSessionModal.tsx) 与 [IntentPanel.tsx](../apps/web/src/features/intent/IntentPanel.tsx) 渐进式呈现。
   - [chat.ts](../packages/narrator/src/chat.ts) (`answerNarratorQuestion`)：提供 `inspect_step`、`search_trace`、`read_symbol`、`find_references`、`inspect_blast_radius`、`pack_context` 6 项只读工具的多轮并发取证 (`chat.tool`) 与引文核验。
4. **标准 MCP Server (`@thought-tour/mcp-server`) 与 OpenTelemetry `gen_ai.*` 导出 (`packages/shared`)**：
   - 通过 [protocol.ts](../packages/mcp-server/src/protocol.ts) 与 [tools.ts](../packages/mcp-server/src/tools.ts) 暴露 8 项代码图谱、轨迹诊断与跨会话记忆工具及 3 项资源 (`thought-tour://blueprint`、`thought-tour://sessions/recent`、`thought-tour://memory`)，可通过标准 `stdio` 接入外部 Coding Agent。
   - 通过 [otel-export.ts](../packages/shared/src/otel-export.ts) (`buildSessionOtelTrace`, `validateOtelTracePayload`) 与 [pricing.ts](../packages/shared/src/pricing.ts) 输出符合 W3C Trace/Span ID 与 OpenTelemetry GenAI (`gen_ai.operation.name`, `gen_ai.usage.*`) 规范的 OTLP/JSON 链路（支持 Web 工作台与 `/api/session/otel` 直接下载）。

```json
{
  "mcpServers": {
    "thought-tour": {
      "command": "node",
      "args": ["/path/to/thought-tour/packages/mcp-server/dist/cli.js", "--repo", "/path/to/target-repo"]
    }
  }
}
```

5. **10 套件自动化评测与多模型 Pareto 矩阵 (`@thought-tour/eval`)**：
   - 运行 `pnpm eval` 执行 [runner.ts](../packages/eval/src/runner.ts)、[golden-traces.ts](../packages/eval/src/golden-traces.ts) 与 [model-matrix.ts](../packages/eval/src/model-matrix.ts) 的 10 套离线、多 Agent 黄金轨迹与本地端到端评测（支持 `--live --models=... --judge-model=...` 多模型成本/质量/延迟帕累托前沿评测），输出 [EVAL_REPORT.md](../benchmarks/EVAL_REPORT.md) 与 [eval-report.json](../benchmarks/eval-report.json)。
