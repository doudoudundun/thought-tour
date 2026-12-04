# ThoughtTour v3 · 双栏代码导读与大模型探索图工作台

## 产品核心理念

ThoughtTour 将大模型一次代码任务中的「思考 → 搜索 → 阅读 → 依赖排查 → 改动规划」串成**左栏看代码、右栏长图谱、底部按需解说**的可回放导读体验。

- **开局空白探索图**：打开仓库时，右侧不暴露令人眼花缭乱的全仓依赖蜘蛛网；画布保持安静空白（仅提供可选快捷任务入口），直到模型在执行任务或回放 DSH 会话过程中实际发现第一个文件线索才开始生长。
- **左码右图并排协同**：左侧常驻低噪代码文件展示器，右侧承载大模型逐步探索出来的关系图，支持拖动与键盘微调分栏比例；窄屏下自动切换为上下堆叠并在点选节点时滚动回代码区。
- **低信息密度与渐进披露**：默认只保留当前步骤短标题、`← k / N →` 步进与插件解说模型（Narrator）的 1~2 句「为什么要这么做」；文件选择器、搜索线索、下游影响面（Blast Radius）、原始思维链及图例均严格按需展开。

---

## 顶栏与全局抽屉

- **顶栏左侧**：仓库选择器胶囊，点击弹出本地仓库路径输入框与统计（工作区文件数 / 代码图节点数 / 依赖边数）。
- **顶栏中间**：单行任务输入栏左侧内嵌极简 `[ 干活 | 拆解 ]` 切换，可直接向执行模型派发任务或直接向拆解助手提问；支持回车发送与停止按钮。
- **顶栏右侧**：双模型「对话」面板开关（有消息或运行中显示状态小点）、DSH 历史与实时监听抽屉、双模型与运行模式设置抽屉、深/浅色主题切换，以及仅在 VS Code 扩展连接时亮起的绿点指示器。

---

## 左侧代码文件展示器 (`CodeViewer`)

默认显示仓库入口文件或工作区首个可读文本文件；步骤推进时自动切换到当前 `primaryFile` 并滚动定位到 `focusRange` 与搜索命中行（`searchHits`）。

- **按需工作区文件浏览 (`GET /api/files`)**：点击左上角文件面包屑打开可搜索文件浮层，覆盖工作区全量安全文本文件（含 TS/JS/Python/Go/CSS/HTML/YAML/JSON/Markdown），并用彩色圆点标记已被大模型探索到的文件状态（当前焦点 / 已访问 / 搜索线索 / 关联依赖 / 已编辑）。
- **聚焦与全景模式**：出现焦点或搜索命中行时可切换「聚焦 / 全景」，聚焦模式淡化远离上下文的行，两种模式均保留左边框与高亮底色，并在顶栏显示 `Lstart–Lend` 行区间徽标。
- **按需行内导读与联动**：主文件上方按需显示 Narrator 的 `focusHint`；点击 `VS Code` 可通过 `vscode://file/…` 打开本地编辑器对应行。浏览其他文件时顶部出现「回到第 #k 步」快速返回条，底部列出提及当前文件的相关步骤胶囊。

---

## 右侧大模型探索图 (`CodeGraphView` + `explorationGraph`)

右侧画布从零节点开始，采用 **迷雾模块域显影 + 核心脊柱与候选分层 + 焦点符号卡片** 架构，仅渲染 `[0 .. activeStepIndex]` 步内由模型实际探索出的局部子图；向前步进（`→`）逐步点亮节点、模块域与连线，向后回退（`←`）精准回卷，且**既有节点坐标在推进、回退及候选切换过程中保持稳定不跳变**。点击右上角「清空」（`POST /api/session/clear`）可随时回到空白初始状态。

| 图上元素 | 语义与视觉表现 |
| --- | --- |
| 迷雾模块域 | 只有模型首次触及某模块目录（如 `apps/server`、`packages/narrator`）时才渐显该模块的半透明虚线域框，未探索模块彻底不可见；卡片左侧附带模块色带 |
| 核心节点 (`visited` / `edited` / `dependency`) | 模型精读、编辑或分析到的文件卡片；**当前焦点节点**平滑展开底部符号条，展示本步聚焦的函数/类符号（`ƒ symbol`）与行号区间（`Lstart–Lend`） |
| 候选线索折叠 (`candidate`) | 当核心阅读路径出现后，其余尚未深入点开的搜索候选自动收拢进左上角 `+N 候选线索` 折叠胶囊，按需一键展开或收回，避免搜索结果铺满画布 |
| 悬停X光连线 | 悬停或聚焦任一节点时，与它直连的真实 `import/export` 依赖边与思考轨迹立即高亮，其余无关边柔和淡化 |
| 探索轨迹 & 影响面 (`trail` / `blast`) | 连续焦点间绘有带短过渡标签（`transitionLabel`）的流动虚线轨迹；下游影响面 (`blast`) 严格在打开「线索与影响」时才按需展开 |

### 探索信号防噪规范

- 根目录大范围 `list_files` / `glob` 仅向模型提供 `toolOutputPreview` 用于感知目录，不在探索图首步倾倒全仓几十个文件，避免开局即退化为静态蜘蛛网；
- 搜索与依赖步骤通过结构化 `discoveredFiles`（单步线索有上限与角色分级）逐步点亮最关键的候选文件与依赖节点。

---

## 底部精讲与按需浮层 (`GuideDock`)

位于右侧探索画布下方，不遮挡画布节点，默认仅展示：
1. 可点击细进度条（快速跳转任意历史步）
2. 步骤短标题与 `← k / N →` 步进器（新会话默认停在第 1 步并关闭自动跳转，后续步骤在后台继续执行与精讲，按钮展示 `下一步 +N` 提示待推进步数，支持全局键盘左右方向键，也可按需开启 `Live` 自动跟随）
3. 插件解说模型总结的 1~2 句「为什么要这么做」

按需展开内容：
- **线索与影响**：展示本步发现了什么、可点击跳转对应代码行的搜索命中列表、架构定位提示、下游影响范围（支持「固定到图上」）、被否定的思路与苏格拉底式小自测。
- **原始思考**：展示步骤原始开放思维链（`rawReasoning`）与工具返回片段，支持一键复制与手动触发「重新精讲」。
- **追问这一步**：一键展开右侧「拆解对话」并聚焦输入框，结合当前步骤与上下文继续追问。

---

## 双模型对话面板 (`ChatPanel`) 与拆解 Skills / 意图解析 Workflow

首屏默认折叠对话面板以保持低信息密度；用户从顶栏发送消息、点击底部「追问这一步」或点击顶栏对话图标时自动展开（大屏为可调宽度的第三栏，小屏为右侧滑层，支持 `tabs` 单页签与 `split` 上下双框同屏两种布局）：

1. **干活模型聊天框 (`POST /api/chat/actor`)**
   - 保留同一会话的探索上下文与既有发现图谱：连续追问会在既有 `steps` 与 `explorationGraph` 上继续长出新节点；每轮回复内嵌可点击步骤编号胶囊（如 `#1` `#2`），并按需折叠原始思维链摘录。
2. **拆解对话聊天框 (`POST /api/chat/narrator`)**
   - 独立并发、不中断正在执行的干活模型；自动锚定当前步骤（`#k`）、代码文件片段与全局会话意图，开局零步骤阶段也可直接询问当前文件或仓库结构。
3. **可编辑拆解剧本 (`skills/*.md`) 与会话意图解析 Workflow (`SessionDossier`)**
   - 内置并支持在 `skills/` 目录编辑 4 套 Markdown 拆解剧本：`intent-dissector.md`（意图拆解，默认）、`architecture-tour.md`（架构导读）、`bug-forensics.md`（排障复盘）、`change-impact.md`（改动评审），以及可复用的便携 Agent Skill `skills/thought-tour-trace/SKILL.md`。
   - 导入 DSH 历史会话或每轮干活模型结束时自动触发意图解析 Workflow，提炼全局目标 `goal`、连续探索阶段 `phases`（可点击跳转）、思维转折与排除假设 `pivots`，收纳于「意图总览」按需折叠面板中，供人机问答随时对齐大模型真实动机。

---

## VS Code 原生分屏与伴生联动

ThoughtTour 独立扩展（[apps/vscode-extension](/Users/chengzi/Code/GitHub/thought-tour/apps/vscode-extension)）支持两种协作形态，并完全独立于外部宿主运行：

1. **原生分屏工作台 (`ThoughtTour: 打开右侧导读工作台`)**
   - 扩展自动探测并按需随当前工作区拉起本地服务（`127.0.0.1:4318`），在编辑器右侧（`ViewColumn.Beside`）嵌入 `?embed=vscode&theme=<dark|light>` 模式，隐藏 Web 自带代码框，直接把 VS Code 原生左侧编辑器作为左栏！
   - 在右侧探索图点选节点或步进时通过 `thought-tour:open-file` 与 `ws://127.0.0.1:4318/ws`（`editor.focus` / `step.active`）在左侧编辑器高精度高亮行区间。
   - 编辑器右键菜单 **「ThoughtTour: 问拆解助手这段代码」** 将当前选区文件路径、起止行与代码片段直传「拆解对话」框提问。
2. **安装包制作**：`pnpm --filter thought-tour-vscode package:vsix` 生成本地 `thought-tour-vscode-0.1.0.vsix`，可直接通过 VS Code「Extensions: Install from VSIX…」本地安装。

---

## 语法高亮与步骤转场动效设计

1. **10 类语义词法高亮（`syntaxHighlight.ts`）**
   - 零依赖单遍扫描多行状态机词法器（`tokenizeDocument`），严格保持与源码逐行 `1:1` 行号对齐，无正则回溯风险；
   - 支持跨行块注释（`/* ... */` / `<!-- ... -->`）、行内注释、模板字符串 `${...}` 嵌套插值、Python 三引号文档串、Go 反引号原始串，以及 JSX 标签与属性、函数名（`fn`）、类型名（`type`）、成员/对象属性（`prop`）、关键字（`kw`）、数字与常量（`num`）、运算符（`op`），并适配深/浅双主题对比度。
2. **代码焦点区聚光灯（`CodeViewer`）**
   - 为聚焦行区间首尾增加上下边界描边（`focus-start` / `focus-end`），平滑过渡非焦点行暗化；
   - 切换步骤或焦点区间时交替触发入场扫光动画（`codeSweepA` / `codeSweepB`），无需重建行节点即可清晰感知视线落点变化。
3. **步骤转场动效编排（Motion Choreography）**
   - **图谱轨迹推进**：步进切换焦点文件时，沿起止节点贝塞尔曲线渲染推进光束（`trail-draw-beam`）并用 SVG `<animateMotion>` 发射光子彗星滑向目标节点，到达时在目标卡片触发一次脉冲波纹（`node-arrival-ripple`）并平滑展开底部符号聚焦条（`symbolReveal`）；
   - **节点与域平滑位移**：模块域容器与节点卡片通过 CSS `transform` 过渡滑向新坐标，消除排版硬跳；
   - **底部精讲卡方向感入场**：前进（左滑入）与回退（右滑入）按方向轻量位移动画，仅刷新文案区而不重挂载步进按钮与菜单；
   - **无障碍动效降级**：在 `@media (prefers-reduced-motion: reduce)` 下自动停用位移脉冲、光束彗星与到达波纹。

---

## P0–P2 深度体验与性能升级（SSE 流式 · 并发解说 · 持久化 · 工具增强）

1. **双通道真流式输出（`chat.delta`）**
   - `open-cot-runner.ts` 与 `packages/narrator/src/model.ts` 支持 `stream: true` 增量 SSE 解析（兼容 OpenAI Chat Completions 与 Responses API），并保留对非流式 JSON 响应的自动回退；服务端按约 60ms 节流并通过跨片段脱敏向 WebSocket 推送 `chat.delta`，在最终 `chat.message` 送达前强制刷空；
   - 干活模型等待期在聊天气泡内实时滚动呈现推理草稿（`.chat-stream-thinking`），完结后自动折叠；拆解助手流式返回带闪烁光标的增量文本与未闭合代码块高亮。
2. **优先级并发解说队列与性能缓存**
   - `WorkbenchState` 将串行解说升级为优先队列并发池（默认并发 2，可配置 1–4）：永远优先精讲 `activeStepIndex` 及其后继 `activeStepIndex + 1` 预取，点击「下一步」几乎零等待；
   - `listWorkspaceFiles` 改为只校验路径边界 + 读取前 4KB 二进制探针（复用图内文件行数，避免整库整文件 UTF-8 解码），配合 `WorkbenchState` 5 秒提供商缓存与工作区文件清单缓存（`repoRoot::scannedAt`）。
3. **富文本聊天气泡、Web 划词直问与虚拟化代码窗**
   - `apps/web/src/lib/chatMarkdown.ts` 为聊天面板接入围栏代码块零依赖语法高亮、复制按钮，以及与仓库真实文件列表校验的 `path:line` / `#N` 可点击直跳链接；
   - `CodeViewer` 对超过 400 行的源码启用定高（`22px`）虚拟滚动与分词 LRU 缓存（24 份），新增顶栏 **符号大纲（`符号 (N)`）** 快跳下拉，并对齐 VS Code 端提供 **Web 划词浮钮「问拆解助手」**。
4. **自动导览播放与会话历史持久化 / 导出**
   - `GuideDock` 新增 `▶ / ⏸` 自动播放与速度切换（`2s / 3.5s / 5s`、`Space` 快捷键），顶部进度条同步匀速扫光进度，并在任何手动步进/弹窗或到达末步时自动暂停；
   - 后端通过 [session-history.ts](/Users/chengzi/Code/GitHub/thought-tour/apps/server/src/session-history.ts) 自动脱敏保存最近 30 条非空会话至 `~/.thought-tour/sessions`（`0600` 权限），暴露 `GET /api/sessions`、`POST /api/sessions/:id/load`、`DELETE /api/sessions/:id`；前端「历史导览与 DSH 会话」抽屉提供 **已保存导览** 回放/删除与一键 **导出 Markdown（`.md`）**。
5. **图谱解析加深与探索工具增强**
   - `packages/code-graph/src/analyzer.ts` 读取最近外层 `tsconfig.json` / `jsconfig.json` 的 `baseUrl` 与 `paths` 通配符别名并解析跨文件导入；
   - `open-cot-runner.ts` / `repository-tools.ts` 新增符号定位 `find_symbol` 与严格校验参数并过滤敏感路径的只读 `git_diff` 工具；`packages/narrator/src/skills.ts` 支持 `<repoRoot>/.thought-tour/skills/*.md` 仓库级剧本热重载覆盖。
