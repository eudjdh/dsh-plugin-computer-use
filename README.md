# DSH Computer Use (Windows)

让 DSH 能像用户一样操作 Windows 桌面——并且**点得准**、**出错不会被带偏**。

本插件**仅支持 Windows 10 / 11**。Linux（GNOME/Wayland）部分只完成了调研与实测，
**尚未实现**，结论保留在 [docs/PLAN.md](docs/PLAN.md) 里。

> 状态：**v0.2.0** —— `computer` 工具 + 常驻 pwsh 后端 + 状态纪元 + 技能，
> 对话内紧凑操作行（含内联截图）、桌面叠加层（窗口框 + 虚拟指针 + 点击涟漪）、
> 会话面板实时预览与活动条目、右下角悬浮预览、按应用权限页与配置表单。
> 已在真实桌面验证（MSAA 后台点击、中文/emoji、`STALE_STATE`、`NEW_WINDOW`、`APP_DENIED`）。
> 兼容 DSH `^0.3.0-rc.2`。

## 安装

```
dsh plugin --profile <profile> add https://github.com/eudjdh/dsh-plugin-computer-use
```

装好后行 id 为 `computer-use-windows`，工具名 `computer`，技能名 `computer-use-windows`，
**开新会话生效**。

实现细节见 [docs/IMPLEMENTATION-WINDOWS.md](docs/IMPLEMENTATION-WINDOWS.md)，
设计取舍见 [docs/DECISIONS.md](docs/DECISIONS.md)。

## 三个痛点 → 三个支柱

| 痛点 | 根因 | 对策 |
|---|---|---|
| **点不准** | Wayland 下 `xdotool` 失效；坐标要跨多层坐标系 | 无障碍树 + 元素编号（坐标只做兜底） |
| **脚本跑废**<br>（截图后一次答完，中途弹窗/验证码就全错） | 接口形状鼓励批处理，且坐标点偏是**静默**的 | **状态纪元**：界面一变就拒绝执行并报"第 N 步中止" |
| **看不见过程** | 桌面只在 VMware 控制台，DSH 在浏览器 | 对话内逐步操作行 + 内联截图；桌面叠加层显示窗口/目标高亮、虚拟指针与点击涟漪；会话面板与右下角实时预览 |

## 关键发现

### Windows（本插件已实现）

- **PMv2 + 物理像素下 `SetCursorPos` 落点 0 px**（5/5 点）。
- 前台窗口 UIA 树约 **110 节点 / 45 ms**；Chrome/Electron 约 76 节点 / 184 ms。
- 中文与 emoji 经 `SendInput(KEYEVENTF_UNICODE)` 直接输入，回读一致。
- **WinForms 只暴露 MSAA**，不暴露 UIA pattern → 后端必须做 **UIA + MSAA 双通道**。
- 元素点击优先走后台动作（`InvokePattern` / `accDoDefaultAction`），
  **不移动指针、不抢焦点**；没有后台路径时才回落真实指针，回执里的 `via` 会说明是哪种。

### Linux（调研阶段，未实现）

- 本机是 GNOME 42 / Wayland，`xdotool`/`scrot` 这一套**根本不能用**，
  连 `org.gnome.Shell.Screenshot` 都返回 `AccessDenied`。
- 正确通路是 mutter 的 `RemoteDesktop` + `ScreenCast`：抓屏零授权弹窗，
  绝对定位**误差 0.0 px**。
- **无障碍动作可以直接"点"**：只靠 AT-SPI 动作操作计算器，`7 + 8 = 15`，
  **0.1–0.2 ms/次，不移动指针、不抢焦点**。

## 目录

| 路径 | 内容 |
|---|---|
| `index.js` / `client.js` / `cordis.patch.yml` | DSH Host 插件入口与 Web 工具行：注册 `computer` 工具、`computer-use-windows` 技能和对话操作行 |
| `src/` | 内核：状态纪元、编号树/差分、工具 schema、常驻后端客户端 |
| `backend/` | `backend.ps1`（JSON-Line 协议）+ `helper.cs`（DPI/UIA/MSAA/截图/注入） |
| `skill/` | `SKILL.md`：作业纪律（已注册为技能） |
| `test/` | 内核单测 + 真实探针窗口的后端/服务 E2E |
| `diagnose.ps1` / `diagnose.cmd` | **Windows 自检**：显示器/DPI、落点、点击、UIA、MSAA、中文输入、UIPI |
| `docs/` | 设计（PLAN / DECISIONS / HANDOFF）与实现记录（IMPLEMENTATION-WINDOWS） |
| `CHANGELOG.md` | 版本变更与已知限制 |

## Windows 自检

双击 `diagnose.cmd`，或：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\diagnose.ps1
```

报告写入本地的 `diagnose-report.txt` / `diagnose-report.json`（默认不入库），
`-NoInput` 只做只读检查。

> DSH 的 pwsh 工具运行在 **Low 完整性**沙箱里，`SetCursorPos`/`SendInput` 和跨进程 UIA
> 会被系统静默拦截。要拿真实输入数据，请双击 `diagnose.cmd` 或在普通 PowerShell 窗口运行。

## 用法

```
windows                           # 列出窗口，选一个
observe({ window: 123 })          # 拿 state_id 与 [N] 编号树
click({ element: 12, state_id: 1 })  # 按编号点击
type({ text: "中文 ✓", state_id: 2 })
screenshot({ element: 12 })       # 裁到该元素并内联返回图片（默认）
```

动作后返回新的树与差分。旧 `state_id` 会触发 `STALE_STATE`，出现新窗口会触发
`NEW_WINDOW`。动作关闭目标窗口时，回执会报告输入是否已送达，请重新 `observe`。

电脑操作**执行期间**可以移动鼠标旁观。执行期间按下鼠标按钮、滚动滚轮、按下键盘或点浮层「停止」会暂停电脑操作；
等待你确认或模型分析时不会，所以在审批卡片上点击不会中断当前动作。
在当前会话发送新消息可以恢复，继续操作前需要重新 `observe`。

危险动作通过 DSH approval 管线请求用户确认。截图默认内联显示（`inlineScreenshots: false` 可回到只给路径）；
桌面叠加层的窗口框、虚拟指针与点击涟漪可用 `animations: false` 关闭动画。

### 配置（profile 的 `cordis.patch.yml`，`include:computer-use-windows` 下）

| 字段 | 默认 | 说明 |
|---|---|---|
| `inlineScreenshots` | `true` | 截图作为图片块内联返回 |
| `animations` | `true` | 桌面叠加层动画 |
| `restoreForeground` | `true` | `type` 后尝试恢复原前台窗口 |
| `receiptSeconds` | `6` | 完成回执保留秒数 |
| `taskbarBadge` | `true` | 任务栏徽标 |
| `trayFallback` | `true` | 托盘回退 |

这些字段也以配置表单出现在 **Plugins → 电脑操作（Windows）** 页面，修改后即时生效。
配置页下方还有**应用权限**列表（按进程名，如 `chrome`、`code`）：`询问` / `允许` / `拒绝`。
`允许` 跳过该应用内普通动作的审批，`拒绝` 会隐藏该应用的窗口并阻止观察、截图和输入（`APP_DENIED`）。
权限保存在 `$DSH_HOME/storages/computer-use-windows/app-permissions.json`。

### 实时预览与活动

- 打开会话面板（会话标题栏第一个按钮）后，若本会话观察过窗口，会出现「电脑操作预览」分栏：
  约 1.5 秒刷新窗口画面、标题与最近动作；同时有一条「电脑操作」活动条目显示当前窗口和状态。
- DSH 窗口右下角还有 280px 的悬浮预览（仅电脑操作近期活跃时出现，约 1 分钟无操作后隐藏）。
- 只在预览打开时截图，不进入模型上下文；服务地址用会话 id 作为凭证：
  `/dsh-computer-use/preview/<id>`、`/dsh-computer-use/status/<id>`，以及全局的
  `/dsh-computer-use/live` 与 `/dsh-computer-use/live/preview`。

## 实测环境

```
Windows 11 专业版 26200.9711 · 2560x1440 @125% · 单显示器 · PowerShell 5.1
UAC 关闭 · 进程 High 完整性 · 未安装 pwsh 7

Linux（调研阶段）
Ubuntu 22.04.5 · GNOME 42.9 · Wayland · Virtual-1 1276x796 @ scale 1.0
```

点击、输入、滚动、移动、拖拽和模式动作需要携带当前 `state_id`。`drag` 使用起点 `element` 或 `x/y`，终点使用 `to_x/to_y`。
`wait` 和 `zoom` 已纳入工具契约，`zoom` 基于截图区域和缩放参数。

## 开发

```bash
npm test        # 内核单测（跨平台）
npm run test:e2e  # 后端/服务 E2E，需 Windows
```

本地以 `link:` 安装时，新增依赖不会自动装进插件目录；首次更新后在该目录执行一次 `pnpm install`（`node_modules` 不入库）。

## 许可证

[MIT](LICENSE)。
