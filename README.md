# DSH Computer Use

让 DSH 能"像用户一样操作电脑"——并且**看得见过程**、**点得准**、**出错不会被带偏**。

支持 **Windows 10/11**（最终主场）与 **Linux（GNOME/Wayland）**，共用同一套工具、技能与 UI。

> 状态：**Windows 端 v0.1 已完成并安装**：`computer` 工具 + 常驻 pwsh 后端 + 状态纪元 + 技能；已在本机真实桌面验证（MSAA 后台点击、中文/emoji、STALE_STATE、NEW_WINDOW）。实时面板与审批 UI 尚未做。
>
> **在 Windows 上接手开发 → 先读 [docs/HANDOFF.md](docs/HANDOFF.md)，再看 [docs/DECISIONS.md](docs/DECISIONS.md)。** 实现细节见 [docs/IMPLEMENTATION-WINDOWS.md](docs/IMPLEMENTATION-WINDOWS.md)。

## 三个痛点 → 三个支柱

| 痛点 | 根因 | 对策 |
|---|---|---|
| **点不准** | Wayland 下 `xdotool` 失效；坐标要跨多层坐标系 | 无障碍树 + 元素编号（坐标只做兜底） |
| **脚本跑废**<br>（截图后一次答完，中途弹窗/验证码就全错） | 接口形状鼓励批处理，且坐标点偏是**静默**的 | **状态纪元**：界面一变就拒绝执行并报"第 N 步中止" |
| **看不见过程** | 桌面只在 VMware 控制台，DSH 在浏览器 | 同源实时画面 + 动作叠加层 + 时间线 |

## 关键发现

- 本机是 **GNOME 42 / Wayland**。`xdotool`/`scrot` 这一套在这里**根本不能用**，
  连 `org.gnome.Shell.Screenshot` 都返回 `AccessDenied`。
- 正确通路是 mutter 的 `RemoteDesktop` + `ScreenCast`：**抓屏零授权弹窗**，
  绝对定位**误差 0.0 px**。
- **无障碍动作可以直接"点"**：实测只靠 AT-SPI 动作操作计算器，
  `7 + 8 = 15`，**0.1–0.2 ms/次，不移动指针、不抢焦点**。
- 本机装着 **ChatGPT 桌面端**，它的 computer-use 实现是**可以读的**
  （`/usr/lib/chatgpt/resources/cua_node/`）——AX 优先、按窗口、编号优先、后台输入。
  我们复现这套做法，并补上它缺的那一环：批处理时的硬校验。
- **Windows 侧实测（2026-12-03）**：PMv2 + 物理像素下 `SetCursorPos` 落点 **0 px**；
  前台窗口 UIA **110 节点 / 45 ms**；中文和 emoji 走 `SendInput(KEYEVENTF_UNICODE)` 直接回读；
  WinForms 只暴露 MSAA → 后端必须 **UIA + MSAA 双通道**。详见 `diagnose-report.txt`。
- **Windows 插件已落地并安装**：`computer` 工具在真实桌面上完成 MSAA 后台点击、
  中文/emoji 输入、`STALE_STATE` 与 `NEW_WINDOW` 拦截；`dsh-cua` 内置 provider 是
  macOS-only，本项目按交接文档做独立工具。详见 [docs/IMPLEMENTATION-WINDOWS.md](docs/IMPLEMENTATION-WINDOWS.md)。

完整论证、跨平台架构、里程碑见 **[docs/PLAN.md](docs/PLAN.md)**。

## 目录

| 路径 | 内容 |
|---|---|
| `index.js` / `cordis.patch.yml` | DSH Host 插件入口：注册 `computer` 工具与 `computer-use-windows` 技能 |
| `src/` | 内核：状态纪元、编号树/差分、工具 schema、常驻后端客户端 |
| `backend/` | `backend.ps1`（JSON-Line 协议）+ `helper.cs`（DPI/UIA/MSAA/截图/注入） |
| `skill/SKILL.md` | 作业纪律（已注册为技能） |
| `test/` | 内核单测 + 真实探针窗口的后端/服务 E2E |
| `diagnose.ps1` / `diagnose.cmd` | **M0.5 Windows 自检**：显示器/DPI、落点、点击、UIA、MSAA、中文输入、UIPI |
| `diagnose-report.txt` / `.json` | 本机实测报告（2026-12-03）：2560x1440@125%，落点 0px，UIA 110 节点/45ms |
| `docs/PLAN.md` | 调研 + 架构 + 精度/防误操作/可观测设计 + 里程碑 + 风险 |
| `research/probes/` | 实测脚本（抓屏、定位、点击、键盘、无障碍树与无障碍动作、帧节奏） |
| `research/evidence/` | 实测截图（定位落点、点击前后、键盘注入、桌面复原） |

## Windows 自检（M0.5）

双击 `diagnose.cmd`，或：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\diagnose.ps1
```

报告写入 `diagnose-report.txt` / `diagnose-report.json`；`-NoInput` 只做只读检查。

> DSH 的 pwsh 工具运行在 **Low 完整性**沙箱里，`SetCursorPos`/`SendInput` 和跨进程 UIA
> 会被系统静默拦截。要拿真实输入数据，请双击 `diagnose.cmd` 或在普通 PowerShell 窗口运行。

## Windows 电脑操作（v0.1，已安装）

插件已安装到当前 `desktop` profile（行 `include:computer-use-windows`，active），
工具名 `computer`，技能 `computer-use-windows`。开新会话即可用。

典型调用：

1. `windows` 选窗口；
2. `observe`（可带 `window`）拿 `state_id` 与 `[N]` 编号；
3. `click(element=N, state_id=...)` / `type(...)` / `key(...)`；
4. 读返回的新树 + `diff`；旧 `state_id` 会 `STALE_STATE`，新窗口会 `NEW_WINDOW`。

注意：v0.1 没有审批 UI，危险动作（提交/删除/支付/登录/安装/上传/验证码）
靠工具描述与技能纪律要求先停下；重要操作请人工确认。实时面板与审批是 M4/M5。
实现细节与实测记录见 [docs/IMPLEMENTATION-WINDOWS.md](docs/IMPLEMENTATION-WINDOWS.md)。

## 实测环境

```
Linux（第一阶段实测）
  Ubuntu 22.04.5 · GNOME 42.9 · Wayland · Virtual-1 1276x796 @ scale 1.0
  python3-gi (Gio / Gst 1.20 / Atspi) · PIL · numpy · PipeWire · GStreamer

Windows（2026-12-03 实测）
  Windows 11 专业版 26200.9711 · 2560x1440 @125% · 单显示器 · PowerShell 5.1
  UAC 关闭 · 进程 High 完整性 · 未安装 pwsh 7
```

Windows 侧已完成首次实测（2026-12-03，Windows 11 26200 / 2560x1440 @125%）：
PMv2 下抓屏为物理像素，光标落点 5/5 点 **0 px**，点击命中，UIA 前台窗口
**110 节点 / 45 ms**，中文 + emoji 经 `SendInput` 回读一致，MSAA 可后台触发按钮。
完整数字与结论见 `diagnose-report.txt`；后端形态据此定为「常驻 pwsh + 内联 C#」，
并新增 **MSAA 兜底**要求（WinForms 不暴露 UIA pattern）。

## 一键复现关键结论

Windows：

```powershell
.\diagnose.cmd        # 生成 diagnose-report.txt / .json 与探针截图
```

Linux（第一阶段）：

```bash
export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus
export XDG_RUNTIME_DIR=/run/user/1000

python3 research/probes/capture3.py   # 抓屏 → PNG
python3 research/probes/motion.py     # 绝对定位 + 落点测量（误差 0.0 px）
```

> 注意：`motion.py` 会移动真实鼠标（不会点击）；`keyboard.py` 会打开一次 GNOME 概览并自动关闭；
> `a11y_click.py` 会启动计算器并以无障碍动作操作它（不碰鼠标）。
