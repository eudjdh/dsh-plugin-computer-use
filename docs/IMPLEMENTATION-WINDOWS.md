# Windows 端实现（v0.1）

> 2026-12-03 完成，已安装到当前 `desktop` profile：插件行 `include:computer-use-windows`（active），工具名 `computer`，技能 `computer-use-windows`。

## 1. 结论

Windows 端已经能在真实桌面上完成一条完整的 computer-use 闭环：

1. `observe` 读前台/指定窗口的 UIA 树，返回 `[N] role "name" @(x,y) wxh` 与 `state_id`；
2. 按编号 `click` / `type` / `key` / `set_value` / `scroll`；
3. 每次动作前后都重新读树，旧 `state_id` 直接 `STALE_STATE`，出现新顶层窗口直接 `NEW_WINDOW`；
4. 元素点击优先走 UIA `InvokePattern` / MSAA `accDoDefaultAction`（`via=msaa`，不移动指针、不抢焦点）；没有后台路径时才回落到真实指针（`via=pointer`）；
5. 中文与 emoji 经 `SendInput(KEYEVENTF_UNICODE)` 输入，回读一致。

本机实测（Windows 11 26200 / 2560x1440 @125% / PowerShell 5.1 / High 完整性）：

| 项 | 结果 |
|---|---|
| 诊断 `describe` | PMv2，2560x1440，120 DPI，单屏 |
| Chrome/Electron 窗口树 | 76 节点 / 184 ms（80 节点上限） |
| 探针窗口树 | 5 节点 / 2 ms |
| MSAA 按钮点击 | `via=msaa`，`clicks` 0→1，指针未动 |
| 中文 + emoji | 输入 `中文输入 ✓ 😀 DSH`，探针回读完全一致 |
| 旧 state_id | 拒绝，`STALE_STATE`，报“已完成 N 步”+ 当前树 |
| 新对话框 | `NEW_WINDOW` 拦截并点名；`observe` 对话框后解除 |
| 截图 | 657x466 PNG，12 KB |

## 2. 架构

```
DSH Host（Node）
└─ computer-use-windows（index.js）
   ├─ computer 工具（直接构造 ToolDefinition；自带参数校验）
   ├─ 每 Agent 一份 ObservationState
   │    state_id / nodes / treeHash / windows / blockedWindows / steps
   └─ BackendClient（JSON-Line over stdio，请求串行）
        └─ powershell.exe backend.ps1（常驻，PMv2）
             ├─ helper.cs（P/Invoke：DPI、窗口、截图、SendInput、MSAA）
             └─ UIAutomationClient（FindAll Descendants + 过滤）
```

### 2.1 为什么不复用内置 `dsh-cua`

DSH 0.2.2 自带 `dsh-cua` + `dsh-computer-use` provider 注册表，但：

- `dsh-cua-bundle` 的 `platforms` 只有 `darwin`，Windows 上不可用；
- 它是 **PTC 对象模型**（`cua.getApp` / `getAccessibilityTree` / element ID），不是本项目要的“标准模式单工具 + `state_id` 硬闸”；
- 独立实现只有 ~1.5k 行，后端协议可单独测试，不绑定 PTC 运行时。

后续可以把本后端包装成 `installCua` provider，作为可选集成；v0.1 不做（见 D17）。

### 2.2 状态纪元（核心增量）

`src/core/state.js` 在**真正注入输入之前**做三道校验：

1. `state_id` 是否仍是当前；
2. `element` 是否仍存在、role 是否没变；
3. 观察之后是否出现新的可见顶层窗口。

任一失败：**不注入任何输入**，返回 `STALE_STATE` / `NEW_WINDOW`，附当前树或窗口列表。

动作成功后，后端再读一次树，宿主用 `diffNodes` 做多重集差分，返回 `changed`、`+/-/~` 和新 `state_id`。所以“点完必验”不是靠模型自觉。

另外维护 `blockedWindows`：一个动作打开了对话框后，即使动作本身成功，**下一次注入也会被拒绝**，直到模型 `observe` 了那个对话框。这是“弹窗后脚本继续点”的直接兜底。

### 2.3 UIA + MSAA 双通道

实测发现 Chromium 的 `TreeWalker` 子链在 `Document` 处断掉（只有 18 个节点），但 `FindAll(Descendants)` 能拿到完整 299 个节点。所以后端：

- 用 `FindAll(Descendants)` 取平铺集合；
- 过滤掉未命名、无 hwnd、非可操作角色的结构性 Pane/Group；
- 默认跳过 `IsOffscreen` 的节点（滚动出视口的历史内容）；
- 每个节点返回 role / name / bbox / enabled / offscreen / hwnd / actions 提示。

动作时：

1. `InvokePattern` → `uia_invoke`
2. `TogglePattern` → `uia_toggle`
3. `SelectionItemPattern` → `uia_select`
4. `ExpandCollapsePattern` → `uia_expand`
5. `ValuePattern`（set_value）→ `uia_value`
6. 节点有 hwnd → MSAA `accDoDefaultAction` → `msaa`
7. 仍有 bbox → 指针点击 → `pointer`（先检查 `WindowFromPoint` 的 PID，遮挡则 `OCCLUDED`）

WinForms 的按钮在 UIA 里只是 `ControlType.Pane`、`GetSupportedPatterns()` 为空，但 MSAA 能拿到 name / defaultAction，`accDoDefaultAction` 成功点击且不移动指针——这是 D16 的由来。

### 2.4 DPI 与坐标

后端启动第一件事是 `SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)`；之后：

- 窗口矩形用 `DwmGetWindowAttribute(DWMWA_EXTENDED_FRAME_BOUNDS)`（比 `GetWindowRect` 少一圈不可见边框）；
- UIA `BoundingRectangle`、窗口 bounds、截图像素、`SetCursorPos` 全是物理像素；
- 工具参数 `x/y` 是**窗口左上角起算的物理像素**；`element` 用元素 bbox 中心。

## 3. 文件

| 路径 | 作用 |
|---|---|
| `index.js` | Host 入口：注册 `computer` 工具与技能；不 import 任何 `@deepseek-ai/*`（本地 linked bundle 解析不到） |
| `src/definition.js` | 工具 JSON Schema、描述、参数校验、渲染 |
| `src/service.js` | 动作编排、状态纪元、错误/差分格式化 |
| `src/core/state.js` | 观察状态与三道校验 |
| `src/core/tree.js` | 编号树文本、多重集差分、窗口列表 |
| `src/backend/client.js` | 常驻进程、JSON-Line、超时、串行队列、脚本变更自动重启 |
| `backend/backend.ps1` | 协议循环、UIA 读取、动作执行 |
| `backend/helper.cs` | P/Invoke：DPI、窗口枚举/DWM、截图、SendInput、MSAA |
| `skill/SKILL.md` | 作业纪律（注册为 `computer-use-windows` 技能） |
| `test/` | 内核单测 + 真实探针窗口的后端/服务 E2E |

## 4. 工具接口

```
computer(
  action: observe | windows | activate | click | double_click | right_click
        | type | key | set_value | scroll | move | screenshot | diagnose,
  window?, state_id?, element?, x?, y?, text?, keys?, button?, count?,
  direction?, amount?, expect?, max_nodes?, max_depth?, include_offscreen?
)
```

约束：

- `element` 与 `x/y` 互斥；同时给报 `INVALID_ARGS`（宿主层校验，不静默兜底）；
- 动作默认绑定最近一次 `state_id`；显式旧 id 报 `STALE_STATE`；
- `expect: "no_change"` 会在树变化时返回 `EXPECTATION_FAILED`（动作已发生，如实告知）；
- 一次调用只做一个状态改变动作；没有 batch / atomic。

## 5. 后端协议

stdout 每行一个 JSON；请求 `{id, method, params}`，响应 `{id, ok, result|error}`；启动后先输出 `{"type":"ready",...}`。

| method | 说明 |
|---|---|
| `describe` | 平台、显示器/DPI、能力、前台、完整性 |
| `windows` | 可见顶层窗口 + 前台 |
| `ax` | 读树：`windowId,maxNodes,maxDepth,includeOffscreen` → `nodes,text,treeHash,windows` |
| `input` | 校验窗口集/树哈希/元素后执行 `invoke/click/type/key/setValue/scroll/move`；成功返回 `after` 新树 |
| `screenshot` | 窗口截图到指定 PNG 路径 |
| `activate` | 恢复/置前窗口 |
| `diagnose` | describe + 前台 UIA 小样本 |
| `shutdown` | 退出 |

后端在 `backend.ps1` 文件 mtime 变化时由客户端自动重启，便于迭代后端脚本；宿主 JS 变更需要重新加载插件（`plugin_manager set_plugin` 关/开）。

## 6. 验证记录

1. **内核单测**：`test/core.test.js` 8/8（state_id、元素、窗口集、差分、格式化）。
2. **后端 E2E**：`test/backend-e2e.js` 通过——MSAA 点击、旧哈希拒绝、中文/emoji、对话框 NEW_WINDOW。
3. **服务 E2E**：`test/service-e2e.js` 通过——state_id 生命周期、blockedWindows、observe 解除、diagnose/screenshot。
4. **DSH 真实工具 E2E**（本会话直接调用 `computer`）：
   - `diagnose` → PMv2 / High / 73 节点；
   - `observe` 探针 → 5 节点；
   - `click element=2` → `via=msaa`，`clicks: 0→1`；
   - 旧 `state_id` → `STALE_STATE` + 步数；
   - `type` 中文/emoji → 回读一致；
   - `key ["end"]` + `type "!"` → 追加成功；
   - 打开对话框 → `new_window`，下一次 click → `NEW_WINDOW`；
   - `observe` 对话框 → 解除，点 `Close Dialog` → 关闭；
   - `screenshot` → PNG 12 KB，截图确认控件状态。

## 7. 已知限制

- **审批闸与用户接管已接**：危险动作和 `launch` 走 DSH approval；真实鼠标按下、滚轮或键盘输入会停止并暂停，移动鼠标继续旁观；审批结合控件属性、快捷键和目标文字。Delete Account E2E 已通过。
- **树哈希已归一化**：内存用量、耗时、百分比、时钟等易变文本不参与 treeHash；同一 state_id 的点击不再被这些文本误伤。
- **OVERLAY_* 文案已修复**（英文），AX_FAILED/INPUT_FAILED 同类 mojibake 一并修复。
- **没有实时画面面板/视觉兜底**：截图落盘给用户看，不进入模型上下文；视觉兜底按 D19 放到最后。
- **树是平铺编号**：没有层级缩进；对点击定位无影响，对阅读稍差。
- **过滤策略**：未命名且无 hwnd 的 Pane/Group 被跳过；只靠自绘、完全无 UIA 的窗口只剩窗口根节点，需要 `x/y` 兜底。
- **`set_value` 只走 ValuePattern**；WinForms 没有 ValuePattern 时用 `type`。
- **`type`/`key` 需要前台**：会 `Activate` 目标窗口并回执 `foregroundChanged`，默认尝试恢复原前台窗口；元素点击仍可后台。
- **多屏 / 混合 DPI / PowerShell 7** 未做回归；后端固定用 `powershell.exe`（5.1）以保证 UIAutomationClient 可用。
- 当前安装是**本地 linked bundle**（profile 依赖 `link:D:/项目/...`），移动仓库会断；分发前应打包。
- `drag`、`wait`、`zoom` 已加入工具契约；实时画面面板、Web DOM 独立后端和 Windows 事件监听仍未实现。

## 8. 下一步

- **M4**：右侧实时画面 + 动作叠加层 + 时间线。
- **M5**：完善 `tools/pre-execute` + `ctx.approval` 分级审批，加入更完整的 Windows 事件监听和多 Agent 观测隔离。
- 打包安装、多显示器/混合 DPI、PowerShell 7、`launch`、截图回灌模型。

## 边界与配置

- **overlay 配置**：`receiptSeconds`（0=不自动隐藏，默认 6）、`taskbarBadge`、`trayFallback` 经 `cordis.patch.yml` 传入，`OverlayStatus` 随每条 overlay 消息下发，C# `OverlayMessage` 读取；缺省值 6/true/true。
- **PerMonitorV2**：`backend/overlay.manifest` 经 `/win32manifest` 嵌入 overlay.exe，支持混合 DPI 多屏。
- **多 agent turn**：`session/event` 按 session id 过滤，子 agent 的 turn/end 不影响主任务完成回执。
- **环境限制**：本机未装 PowerShell 7（`pwsh`）与 npm，PS7/打包验证未在本机执行；客户端固定 PowerShell 5.1。

## 视觉兜底（D19）进度

- `screenshot` 支持 `grid`/`grid_size`：后端在窗口截图上绘制带坐标标签的网格（默认 200px，实测 2560x1380、grid=200），返回路径与尺寸。
- 图片回灌：结果提示对路径调用 `read_image`；已成功把网格截图送入上下文。
- `click x/y`：窗口相对物理像素；无元素时审批目标改为坐标本身，避免页面标题含“安装”误报；遮挡返回 `OCCLUDED`，窗口消失返回 `WINDOW_GONE`。
- OCR：不另起本地 OCR，截图交给模型视觉（`read_image`）。
- 待做：zoom（区域/缩放截图）、Web DOM 独立后端、存活窗口上的 x/y 点击实测。
## x/y 点击实测

- 在 DSH 主窗口（hwnd=11667864）上执行 `click x=1500 y=1300 state_id=3`，返回 `via=pointer`、`state_id=4`，坐标点击链路通过；`cursor=(1500,1300)`。
## zoom 完成

- `screenshot region=[x,y,w,h] scale=2 grid=true` 实测：800x600 区域放大为 1600x1200，网格标签仍为窗口坐标（0/200/400/600），`read_image` 可读。
- 返回尺寸修正为实际输出图尺寸；`scale` 限制 0.1-4。
## Web DOM 独立后端

- 新增 `backend/web/server.mjs`（CDP，JSON line 协议）与 `backend/web/README.md`：pages/dom/click/type/eval/shutdown。
- 启动要求 Chrome `--remote-debugging-port=9222`；`DSH_WEB_CDP` 可覆盖。
- smoke test：`ready` 正常；无 CDP 时 `pages` 返回 `{ok:false,code:"WEB_ERROR",message:"fetch failed"}`；`shutdown` 返回 bye 且 exit 0。
- 待做：带 CDP 端口的 Chrome/Edge 上做 pages/dom/click 的 E2E。
## Web DOM E2E（通过）

- Chrome `--remote-debugging-port=9222` + base64 data URL 页面；`dom` 返回 body/button#b/input#i；`type #i hello` 成功，`eval` 读回 hello；`click #b` 成功，`eval document.title` 变为 clicked；`shutdown` 正常。
## 实时计时文本导致 STALE_STATE 的修复

- 现象：DSH 页面底部“深度求索中，用时 N 秒”和“N tok/s”每秒变化，树哈希把它们算进去，导致 observe 后一操作就 `STALE_STATE`（点击“1 个后台任务”复现）。
- 修复：树哈希归一化补充 `秒`/`秒钟` 与 `N tok/s`（`Get-Snapshot` 和 `Get-MsaaSnapshot` 两处）。
- 验证：observe → 等 4 秒 → 用同一 state_id 点击“1 个后台任务”成功（`via=uia_expand`，无 STALE_STATE）。
## v0.2.0 呈现层（2026-12-15）

- Web 客户端新增 `client.js`：通过 keyed slot `tool.call.toolview`（key `computer`）渲染紧凑操作行，读取 `output.presentationMeta`，支持展开结果文本与内联截图。
- `screenshot(element=N)`：按最新观察里元素的 bbox（加 12px 边距、限制在窗口内）生成 `region`；截图结果默认经 `attachments.saveImage` 内联为图片块（`inlineScreenshots: false` 关闭）。
- 桌面叠加层：`OverlayMessage` 新增 `windowRect`、`dragEnd`、`windowTitle`、`toolAction`、`animations`；`EdgeWindow` 增加窗口边框、虚拟指针滑行、点击涟漪与拖拽虚线，`animations: false` 时使用静态高亮。
- 验证：单元测试 22/22（core 8 + lifecycle 9 + presentation 5）、backend-e2e、service-e2e、backend.ps1 解析全部通过；client 模块在运行中的 Web 页面注册为 `tool.call.toolview` 的 `computer` 占用者。
- 尚未做：DSH 内独立实时预览面板、每会话应用活动分栏、按应用授权页面、插件配置表单 UI（配置仍写 `cordis.patch.yml`）。
## v0.2.0 续：配置表单与实时预览（2026-12-15）

- `index.js` 导出 volatile `Config`（`@deepseek-ai/schemastery` 依赖）：inlineScreenshots、animations、restoreForeground、receiptSeconds、taskbarBadge、trayFallback；`OverlayStatus`/`ComputerUseService` 改为在每次使用时读取配置，支持即时修改。
- Host 注册匿名只读路由 `/dsh-computer-use/preview/<sessionId>`、`/dsh-computer-use/status/<sessionId>`；`ComputerUseService.preview/previewStatus` 按会话记录观察到的窗口，按需以 0.5 比例截图并缓存 1 秒。
- `client.js` 注册会话面板分栏 `computer-use-preview`（order 410）：面板打开时每 1.5 秒拉取状态与 PNG；显示窗口标题、最近动作、缩略图。
- 审批文案增加 `why` 说明（中英）。
- 验证：客户端槽位 `conversation.session.panel.section` 出现 active 的 `computer-use-preview`；`Config.listConfigs` 返回 `status: schema`；当前会话的 preview/status 路由均返回 200（PNG ~86 KB，JSON 含 title/action）；单元测试 22/22 通过。
## v0.2.0 修正：审批点击不再中断当前动作（2026-12-15）

- 现象：在 agent 思考期间点 DSH 审批卡片，当前工具调用会报 `tool call aborted`。
- 根因：`overlay.exe` 的 `UserHook` 在 `acting` 与 `thinking` 两个阶段都启用；思考期间任何物理鼠标/键盘输入都会触发 `user takeover → stop → agent.cancel()`，把审批点击当成用户接管。
- 修复：`OverlayController.Apply` 只在 `acting` 阶段启用 `UserHook`（等待确认、思考、完成、暂停都不启用），因此点击审批不会取消当前轮次；执行期间的用户接管保持原样。
- 同时新增 Plugins 页配置页：`client.js` 注册 `plugins.row.config`（key `dsh-computer-use-windows#computer-use-windows`），通过 `ConfigPageForm` 读写 volatile Config；验证：完整单元测试 22/22、backend-e2e、service-e2e 均在 High 完整性下通过；新 overlay 进程（新构建哈希）已加载。
## v0.2.0 续：应用权限、活动条目与悬浮预览（2026-12-15）

- 后端 `WindowRecord.ProcessName`（helper.cs 通过 `Process.GetProcessById` 获取）+ `Get-WindowInfo`/`Get-WindowList` 返回 `processName`；`windows` 结果可用于按应用区分窗口。
- 新增 `src/permissions.js`：权限存 `$DSH_HOME/storages/computer-use-windows/app-permissions.json`（只写非 ask 项）。`allow` 跳过动作级审批，`deny` 隐藏窗口并让 observe/screenshot/input 返回 `APP_DENIED`。
- 配置页新增应用权限下拉（询问/允许/拒绝），路由：`GET /dsh-computer-use/apps`、`POST /dsh-computer-use/apps/permission`。
- 客户端注册：
  - `shell.overlay` id `computer-use-live`（右下角 280px 浮窗，1.5s 轮询 `/dsh-computer-use/live` + `/live/preview`，闲置约 60s 隐藏）。
  - `sessionPanelActivities` id `computer-use-windows`（order 420，2s 轮询 status，展示当前窗口与最近动作）。
- 验证：单元测试 23/23（含新增 `permissions.test.js`）、backend-e2e、service-e2e 全部通过；`/apps` 返回 9 个进程、set/reset 权限持久化成功、`APP_DENIED` 实际拦截 observe；`/live` 与 `/live/preview` 返回 200；slot 占用者 `shell.overlay`/`plugins.row.config`/`tool.call.toolview`/`conversation.session.panel.section` 均 active；客户端注册的 activity 快照与配置页渲染经 fake-React sanity 验证。
- 已知限制：权限按进程名而非逐窗口；预览约 1.5s 轮询且依赖同源 HTTP（Electron file:// 场景未验证）；匿名只读路由以随机 session id 或全局面板为能力边界，适合本机单用户桌面。
## v0.2.0 修正：移除右下角浮窗（2026-12-15）

- 按用户要求移除 `shell.overlay` 的 `computer-use-live` 组件及相关路由 `/dsh-computer-use/live`、`/dsh-computer-use/live/preview`，并删除 `ComputerUseService.latestPreviewInfo()` 与 `@deepseek-ai/dsh-client-ui-layout` 注入。
- 保留会话面板的「电脑操作预览」分栏与 `sessionPanelActivities` 活动条目；预览仍走 `/dsh-computer-use/preview/<sessionId>` 与 `/dsh-computer-use/status/<sessionId>`。
- 验证：审批点击（thinking 阶段）在恢复 ask 策略后，`plugin_manager set_plugin` 经用户批准正常返回 `applied`，未再出现 `tool call aborted`。