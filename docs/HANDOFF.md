# 接手开发：从 Windows 开始

> 这份文档写给**下一个接手的人/Agent**：你只有这个压缩包，没有之前的对话。
> 读完这份 + `docs/DECISIONS.md` 就能开工，`docs/PLAN.md` 是完整论证。

---

## 0. 一句话

给 **DSH** 做一个**跨平台 computer-use 插件 + 技能**，解决三个问题：

1. **点不准** —— 鼠标定位经常偏
2. **脚本跑废** —— 截图后一口气答完，中途弹窗/人机验证就全错，甚至误操作
3. **看不见过程** —— 不知道它刚才在干嘛

**当前状态：只完成了调研与方案，一行代码都没写。** 这个包里没有可运行的程序。

---

## 1. 读文档的顺序

| 顺序 | 文件 | 为什么读 |
|---|---|---|
| 1 | 本文 | 你从哪开始、什么是坑 |
| 2 | `docs/DECISIONS.md` | **已经定了什么、还剩什么没定**。别重复讨论已决项 |
| 3 | `docs/PLAN.md` §3.5 / §3.6 | 精度设计与防误操作——本项目的核心 |
| 4 | `docs/PLAN.md` §3.1 / §3.2 | 架构与后端契约——动手前必须理解 |
| 5 | `docs/PLAN.md` §3.3 | Windows 后端的五个坑 |
| 6 | `docs/PLAN.md` 其余 | 背景与文献 |

---

## 2. 第一件事：写 `diagnose.ps1`（不要跳过）

> **状态：已完成（2026-12-03）**。报告见仓库根目录 `diagnose-report.txt`；
> 结论已回写 `docs/DECISIONS.md`（D12 已定、新增 D16）。

**为什么**：上一个 Agent 在 Linux VM 里工作，**无法访问你的 Windows 桌面**。
所有 Windows 侧的数字（DPI、UIA 速度、注入是否被拦）都只能靠实测拿到。
不先测就写后端 = 盲写。

**要求**：一个独立脚本，双击或一行命令可跑，**不依赖插件、不改任何配置**，输出一份可直接贴回来的报告。

必须覆盖：

| # | 测什么 | 为什么重要 |
|---|---|---|
| 1 | 显示器列表、分辨率、**每屏缩放率** | 混合 DPI 是最大的坐标坑 |
| 2 | 声明 DPI 感知**前后** `CopyFromScreen` 的位图尺寸差异 | 验证坑 1 是否被正确规避 |
| 3 | **光标归位精度**：依次移到 5 个已知点 → 截图 → 测落点误差 | 这是"点不准"的直接度量 |
| 4 | 前台窗口的 **UIA 树规模与枚举耗时** | 决定用 pwsh 还是独立 .NET 助手（D12） |
| 5 | `InvokePattern` 是否可用、`BoundingRectangle` 是否为物理像素 | 决定能否走"无坐标点击" |
| 6 | 中文 + emoji 经 `SendInput` 的**回读** | 验证编码与输入法路径 |
| 7 | 是否为提权进程、能否向提权窗口注入 | UIPI 会静默失败 |

**验收**：把报告存成 `diagnose-report.txt` 放进仓库，**后续所有 Windows 决策以它为准**。

> 参考测法：Linux 上的同一套思路在 `research/probes/motion.py`（已知点→截图→量落点误差），
> 那个脚本在本机跑出了 0.0 px 误差。

---

## 3. 已验证的事实（Linux，可直接引用）

这些是在 Ubuntu 22.04 / GNOME 42 / Wayland 上**实测**得到的，不是文档推断：

| 事实 | 证据 |
|---|---|
| `xdotool`/`scrot` 在 Wayland 无效；`org.gnome.Shell.Screenshot` 返回 `AccessDenied` | `research/probes/introspect.py` |
| mutter `RemoteDesktop` + `ScreenCast` **可用且无授权弹窗** | 同上 |
| 绝对定位 `NotifyPointerMotionAbsolute` **误差 0.0 px**，调用 1–4 ms | `motion.py` + `research/evidence/cursor_*.png` |
| 抓屏：PipeWire → PNG，1276×796，单帧 200–500 ms | `capture3.py` |
| 画面是**损坏驱动**的：静止 0 帧，鼠标一动 1 帧 | `damage.py` |
| 键盘注入可用（evdev 码，`KEY_LEFTMETA=125`） | `keyboard.py` |
| **AT-SPI 动作可直接"点"**：465 节点 / 399 可操作，**0.1–0.2 ms/次**，`7+8=15` | `a11y_click.py` |
| 从 DSH bash 沙箱可拉起 GUI 应用（需 `XDG_RUNTIME_DIR` + `WAYLAND_DISPLAY`），进程随沙箱退出而终止 | 实测 |
| 会话 D-Bus（`unix:path=/run/user/1000/bus`）**在 bwrap 沙箱内可达** | 实测 |

关键顺序（踩过的）：建 RemoteDesktop → 取 `SessionId` → 用它在 ScreenCast 建会话 →
`RemoteDesktop.Start()` → `RecordMonitor` → `Stream.Start()`。顺序错会报
`Must be started from remote desktop session` / `session not started`。

---

## 4. 必须重测的事实（Windows，一个都别假设）

> 下表已在 `diagnose-report.txt` 实测；保留为回归清单（换机器/换 Windows 版本时重跑）。

| 假设 | 为什么不能假设 | 怎么验 |
|---|---|---|
| `CopyFromScreen` 返回物理像素 | 不声明 DPI 感知时返回**被缩放过的逻辑像素** | diagnose #2 |
| `SetCursorPos` 精确 | 可能有 DPI 虚拟化 / 多屏偏移 | diagnose #3 |
| UIA 枚举够快 | 复杂窗口可能几百 ms 到数秒 | diagnose #4 |
| `SendInput` 不被拦 | 杀软 / 安全软件 / UIPI 可能静默吞掉 | diagnose #7 |
| 能"后台点击"（不抢焦点） | Windows 上可行性取决于具体控件与 UIA 模式 | 需单独验证；拿到 UIA 树后先试 `InvokePattern` |
| DSH 桌面端与 Web 端共用 `webserver` / `hostConnection` 路由 | 决定实时画面怎么送 | 在桌面端确认插件能否注册路由 |

---

## 5. 不能从 Linux 带过来的东西

- `research/probes/*.py` 全部是 **Linux 专用**（D-Bus / PipeWire / AT-SPI），Windows 上只能当设计参考。
- `docs/PLAN.md` §2 的所有实测数字都是 Linux 的，**不能**当 Windows 的预期值。
- Codex/CUA 的资源路径是 **Linux 版 ChatGPT 桌面端**的（`/usr/lib/chatgpt/...`），Windows 版路径不同，见 §8。
- 本仓库没有 `package.json` / 构建配置——**代码要重新起**。

---

## 6. 建议的代码结构

```
dsh-plugin-computer-use/
├── package.json              # dsh.bundle.patch + dsh.client
├── cordis.patch.yml          # - insert: [{ id: computer-use, name: ... }]
├── src/
│   ├── core/                 # 平台无关：策略、几何、状态纪元、事件流（可单测）
│   │   ├── frame.ts          # 帧契约与坐标换算
│   │   ├── epoch.ts          # state_id / 三校验
│   │   ├── annotate.ts       # 标注规格（只算几何，不画）
│   │   └── events.ts         # 动作事件流
│   ├── host/                 # ctx.tools 注册、审批、后端进程管理
│   ├── client/               # 右侧栏面板、双 canvas
│   └── backends/
│       ├── linux/            # Python + python3-gi
│       └── windows/          # PowerShell + 内联 C#
├── skill/SKILL.md            # 作业纪律
└── diagnose.ps1              # ← 第一件事
```

要点：

- **内核不能 import 任何平台模块**；只依赖 §7 的契约。
- 客户端插件用 esbuild 打成 `lib/client.js`，`package.json` 里声明
  `"dsh": { "client": { "platform": "web" } }` 与 `"./client"` 导出。
  （可参考 DSH 自带 skill `cordis-plugin-development` 的 `templates/decoration/`。）
- 后端是**常驻进程 + JSON-Line 协议**，走本地 socket / stdio，**不要新开 TCP 端口**。

---

## 7. 接口速查（实现时对照）

### 后端契约（9 个方法）

```jsonc
describe()    → { platform, displays[], capabilities{ax, axSource, axActions, backgroundInput, unicode, paste}, limits{} }
windows()     → [{ id, app, title, owner?, bounds[] }]
activate({ windowId })
ax({ windowId, diff })        → { source:"at_spi"|"uia"|"x11", text, nodes[], treeHash, stateId }
capture({ windowId, maxEdge }) → { png, frame{ buffer, sent, scale, epoch, stateId } }
input({ windowId, events[] })  → { ok, via:"ax_action"|"background"|"pointer", blocked? }
draw({ png, ops[] })           → png
diff({ before, after })        → { changed, region?, score }
watchWindows(cb)               → 新窗口/焦点变化（弹窗检测用）
diagnose()                     → 自检报告
```

### 工具 actions

```
observe | click | double_click | right_click | type | key | set_value | perform_action
       | scroll | drag | move | screenshot | zoom | windows | activate | launch | diagnose
```

参数：`window`, `state_id`, `expect`, `atomic`, `element`, `x/y`, `text`, `keys`,
`annotate`, `zoom_region`。`element` 与 `x/y` **互斥**。

### 状态纪元三校验（§3.6，必做）

1. `state_id` 仍是当前？否则 `STALE_STATE`
2. `element` 在当前树里仍存在且 role 未变？
3. 观察之后有没有新增窗口 / `role=dialog`？

任一不满足 → **拒绝注入**，返回已完成步数。

---

## 8. Codex 参考实现怎么在 Windows 上找

它在 Linux 上位于 `/usr/lib/chatgpt/resources/cua_node/`，Windows 上通常在
`%LOCALAPPDATA%\Programs\ChatGPT\resources\` 或 `C:\Program Files\ChatGPT\resources\`。

找法（PowerShell）：

```powershell
Get-ChildItem -Path "$env:LOCALAPPDATA","C:\Program Files" -Filter "cua_node" -Recurse -Directory -ErrorAction SilentlyContinue |
  Select-Object -First 5 FullName
```

找到后重点读：

- `lib/node_modules/@oai/cua/docs/tinysky-alt-core-cua-repl-windows.md` ← **Windows API 契约**
- `.../docs/tinysky-alt-confirmations.md` ← 确认策略
- `.../docs/tinysky-alt-windows-background.md` / `-foreground.md` ← 前后台输入差异
- `.../lib/node_modules/@oai/cua-repl/instructions/windows/*.md` ← 发给模型的指令

**抄什么、不抄什么**见 `PLAN.md` §6。一句话：精度做法照抄，批处理加硬闸。

> 这些是随 ChatGPT 桌面端分发的组件，**不要作为依赖引入**，只做设计参考（D「明确不做」）。

---

## 9. 开发环境（Windows）

需要：

- **Node ≥ 22**（DSH 要求 `engines.node: >=22`）与 **pnpm**
- **DSH 桌面端**（已安装）——用它来加载插件
- 打包客户端插件需要 **esbuild**（`npm i -D esbuild`）
- 插件安装：`dsh plugin --profile <name> add <包目录>`；
  或按 DSH 自带 skill `cordis-plugin-development` 的流程用 `plugin_manager` 的 `install_bundle`。
  **不要手写 profile 的 `package.json` / `cordis.patch.yml`**。

验证顺序建议：`diagnose.ps1` → 后端单测（不接 DSH）→ 装上插件看到面板 → 端到端。

---

## 10. 踩过的坑（照抄能省时间）

1. **ScreenCast 会话必须用 RemoteDesktop 的 `SessionId` 创建**，且 Start 顺序不能错。
2. **画面是损坏驱动的**：静止时取不到新帧。截图要么走短命管线（必出首帧），要么先制造一次变化。
3. **计算器/菜单项暴露的动作是 `press` 不是 `click`**——动作名必须从树里读，**不要写死 `click`**。
4. **DSH 的 bash 每次调用是独立沙箱**（`bwrap --die-with-parent`）：在调用末尾启动的进程会随沙箱退出而死，
   所以"后台起一个进程，下一条命令再用"是行不通的。
5. **Windows PowerShell 5.1 默认写 OEM 代码页**，中文经 stdio 会乱码。
   DSH 自己的 `ENCODING_PREAMBLE` 就是解这个的，照抄：
   `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`
6. **`ConvertTo-Json` 默认 `-Depth 2`**，嵌套对象会被截断——必须显式 `-Depth 10`。
7. **Chromium 的 `TreeWalker` 子链在 `Document` 处断**（实测只到 18 个节点），
   但 `FindAll(Descendants)` 能拿到完整树；用 FindAll 平铺 + `IsOffscreen`/未命名过滤 + 数量上限 + 超时。
8. **不要同时给 `element` 和坐标**，否则就是"静默拿坐标兜底"，正是误操作来源。

---

## 11. 完成定义（DoD）

第一阶段（能在 Windows 上真的用起来）达成条件：

> 2026-12-03：除"面板可见"外全部达成；实现与实测见 `docs/IMPLEMENTATION-WINDOWS.md`。

- [x] `diagnose.ps1` 全绿，报告入库（唯一 WARN：WinForms 仅 MSAA，见 D16；报告见仓库根目录）
- [x] 能 `observe` 拿到带编号的 UIA 树（含树源标记与差分）
- [x] 能按编号点中按钮，且**不抢焦点、不移动指针**（`via=msaa`；无后台路径时 `via=pointer` 明确回执）
- [x] 屏幕变化后，旧 `state_id` 的动作被**拒绝**并报出已完成步数
- [x] 出现新对话框时，动作**中止**并点名该对话框
- [x] 中文与 emoji 可输入并回读正确
- [x] 插件在 DSH 中加载成功（行 `include:computer-use-windows` active；工具与技能已可见）
- [ ] 进入右侧实时画面的面板可见（M4，未实现）

达到以上即为"能用"；实时画面、时间线、动作叠加层是"好用"阶段的事。
