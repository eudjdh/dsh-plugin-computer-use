# DSH Computer Use 插件 —— 调研与实施方案

> 目标：让 DSH 能"像用户一样操作这台电脑"，并且**看得见过程**、**点得准**。
> 本文基于对本机（Ubuntu 22.04 / GNOME 42 / Wayland）的**实测**，不是纸面推演。
> 所有实测脚本与截图见 `research/probes/`、`research/evidence/`。

---

## 0. 结论先行（TL;DR）

0. **这必须是一个跨平台插件，不是 Linux 脚本。** 目标环境同时包括本机（Ubuntu/GNOME）
   和**你的 Windows 桌面端 DSH**。两边的抓屏/注入/无障碍实现完全不同
   （Linux 是 mutter + PipeWire + AT-SPI；Windows 是 GDI/DPI + SendInput + UIA），
   所以架构必须是「**平台无关内核 + 可插拔后端**」。详见 §3.1 / §3.2。
   下面的 Linux 实测结论仍然成立，它是**第一个后端**，也证明了这条路走得通。

1. **现在不好用不是模型的问题，是工具链断了。** 本机是 **Wayland** 会话：
   `xdotool`/`scrot` 这一套（也就是 Codex computer-use 和绝大多数现成方案用的）在这里**根本不能用**；
   连 GNOME 自带的截图 D-Bus 接口都会返回 `AccessDenied`。所以现在的"截屏盲点 + 鼠标乱点"是必然结果。

2. **正确通路已经实测打通，而且效果很好。** 通过 `org.gnome.Mutter.RemoteDesktop` +
   `org.gnome.Mutter.ScreenCast`（即 gnome-remote-desktop 用的那套原生接口）：

   | 能力 | 实测结果 |
   |---|---|
   | 抓屏 | ✅ PipeWire → PNG，1276×796，**无需任何授权弹窗** |
   | 绝对鼠标定位 | ✅ `NotifyPointerMotionAbsolute`，三个目标点**误差 0.0 px**，调用耗时 1–4 ms |
   | 点击 | ✅ 点掉了一个真实对话框，前后截图验证生效 |
   | 键盘 | ✅ `NotifyKeyboardKeycode` 打开 GNOME 概览（Super），Esc 复原 |
   | 辅助功能树 | ✅ AT-SPI 可用，枚举到 18 个应用、gnome-shell 66 个带坐标的节点 |

   **"鼠标定位不准"在本机是可以被彻底消灭的**——因为我们把坐标交给合成器自己映射，而不是猜。

3. **建议做「一个插件 + 一个技能」，而不是二选一。**
   - **插件**提供能力：平台后端（Linux: Python / Windows: PowerShell）+ 跨平台内核 + DSH 工具 + 实时画面面板；
   - **技能**提供用法：教模型"先看元素编号 → 按编号点 → 点完必验"的作业流程。
   - 只做技能没用（技能只是提示词，解决不了抓屏/注入）；只做插件也不够（模型不会自觉先看再动）。

4. **三个支柱，分别对应你说的三个问题：**
   - 「点不准」→ **无障碍树 + 元素编号**（坐标只做兜底）+ 帧契约 + 点后验证（§3.5）；
   - 「脚本跑废 / 弹窗后人机验证 → 误操作」→ **状态纪元硬校验**：界面一变就拒绝执行并停在第 N 步（§3.6）；
   - 「看不见」→ **实时画面 + 动作叠加层 + 动作时间线**（§3.7）。

5. **本机的 Codex 实现是可以读的**（`/usr/lib/chatgpt/resources/cua_node/`），
   它的设计证明了两件事：AX 优先是对的、后台输入（不抢指针）是对的。
   我们的改进点在于它**允许批处理**而我们加硬校验。详见 §2.6。

---

## 1. 现状诊断：为什么现在"看不见、点不准"

### 1.1 环境事实（实测）

```
OS        Ubuntu 22.04.5 LTS, kernel 6.8
桌面      GNOME 42.9, session type = wayland (tty2, seat0)
显示器    Virtual-1  1276x796 @ 60Hz  scale=1.0  position=(0,0)
          ↑ 分辨率随 VMware 窗口大小自动变化（这是隐藏的坐标陷阱）
DSH       web profile, :3080, 以 tom 用户运行
```

关键：**分辨率会变**。用户拉伸 VMware 窗口，guest 分辨率就变；上一秒的截图坐标下一秒就失效。

### 1.2 DSH 的 bash 工具在 sandbox 里，但 D-Bus 通

实测 `bash` 运行在 `bwrap` 里（独立 PID 命名空间、只读根、无 capability、`sudo` 不可用）。
但**会话总线是通的**：

```bash
DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus gdbus call ...
# 成功列出 org.gnome.Mutter.RemoteDesktop / org.gnome.Mutter.ScreenCast /
#         org.gnome.Shell.Screenshot / org.a11y.Bus / org.freedesktop.portal.Desktop
```

这意味着：即使不写插件，仅仅给模型一个"正确的抓屏/点击小工具"，体验就会立刻改善。
但要做实时画面面板，仍然需要插件（sandbox 里起不了常驻服务，也不该起）。

### 1.3 四个根因

| # | 根因 | 证据 | 后果 |
|---|---|---|---|
| 1 | **X11 工具在 Wayland 上失效** | `xdotool`/`scrot`/`wmctrl`/`ffmpeg` 均未安装；`xwd` 虽有但对 Wayland 无效；`DISPLAY` 为空 | 模型只能盲点或干脆放弃 |
| 2 | **GNOME 截图接口被锁** | `org.gnome.Shell.Screenshot.Screenshot` → `AccessDenied: Screenshot is not allowed` | 拿不到"现在是什么样" |
| 3 | **坐标系多层且会漂移** | 物理缓冲 / 逻辑坐标 / 发给模型的缩放图 / 动态分辨率，四者不一致 | 系统性偏移，"总是差一点" |
| 4 | **没有可视化** | 桌面只存在于 VMware 控制台，DSH 在浏览器里 | 用户看不到过程，只能事后看结果 |

第 4 条是体验上最致命的：即使点对了，用户也不知道"它刚才在干嘛"。

### 1.4 模型侧的客观限制

即使坐标管道 100% 正确，**VLM 本身也不擅长绝对像素坐标**：

- 屏幕图像会被切成 patch token，20px 的图标约等于 0.7 个 token，坐标精度存在信息论上限；
- 业界有据可查的数据：GPT-4o 直接用绝对坐标在 ScreenSpot-Pro 上只有 **0.8%**；
- 反过来，**把"回归"换成"分类"**收益巨大：给元素编号让模型选编号，同一模型同一页面
  **0/15 → 15/15**；给画面叠加带编号的网格，ScreenSpot-v2 上 **11.72% → 95.20%**。

> 对我们的直接含义：**不要让模型报坐标，让它报编号或网格格号。**
> 这是本方案精度设计的核心，而不是"把截图放大一点"。

---

## 2. 可行性验证（本机实测）

### 2.1 通路

`mutter` 在会话总线上直接暴露两个接口，**实测无需授权弹窗即可使用**。
这是与 `xdg-desktop-portal` 路径最大的区别：按 portal 文档，`Start(parent_window)`
会向用户弹出授权框（该路径本机未实测）；直连 mutter 则**没有任何弹窗**，
代价是需要自己承担权限语义（见 §3.10）：

```
org.gnome.Mutter.RemoteDesktop
  └─ CreateSession() → Session
       ├─ Start() / Stop()
       ├─ NotifyPointerMotionAbsolute(stream_path, x, y)   ← 绝对定位（关键）
       ├─ NotifyPointerButton(button, pressed)             ← evdev 码，BTN_LEFT=272
       ├─ NotifyPointerAxisDiscrete(axis, steps)           ← 滚轮
       ├─ NotifyKeyboardKeycode(keycode, pressed)          ← 注意是 evdev 码
       ├─ NotifyKeyboardKeysym(keysym, pressed)
       ├─ EnableClipboard() / SetSelection()               ← 中文输入的关键
       └─ property SessionId

org.gnome.Mutter.ScreenCast
  └─ CreateSession({"remote-desktop-session-id": <SessionId>}) → Session
       ├─ RecordMonitor(connector, {"cursor-mode": 1}) → Stream
       └─ RecordVirtual(...) / RecordWindow(...) / RecordArea(...)
            └─ Stream: Start() → 信号 PipeWireStreamAdded(node_id)
                       property Parameters = {position:(0,0), size:(1276,796)}
```

**时序有个坑**（已踩）：必须 ①建 RemoteDesktop → ②用它的 `SessionId` 建 ScreenCast
→ ③`RemoteDesktop.Start()` → ④`RecordMonitor` → ⑤`Stream.Start()`。
顺序错了会报 `Must be started from remote desktop session` / `session not started`。

### 2.2 抓屏

PipeWire node → GStreamer：

```bash
gst-launch-1.0 -q pipewiresrc path=<node> num-buffers=1 ! videoconvert ! pngenc ! filesink location=out.png
```

实测结果：

| 指标 | 值 |
|---|---|
| 冷启动单帧（新起 gst 进程） | 200–500 ms |
| 常驻管线 | 见下 |
| 帧节奏 | **损坏驱动**：启动 1 帧，静止时 0 帧，鼠标每动一次 +1 帧 |

> 「损坏驱动」是好事：实时画面只在画面变化时传，静止时零开销。
> 但也带来一个问题：**要强制拿一张最新帧，需要有东西去"弄脏"画面**——
> 这决定了 `screenshot` 工具的实现方式（见 §5 风险表）。

### 2.3 绝对定位：像素级准确

```python
NotifyPointerMotionAbsolute(stream, 638.0, 398.0)
```

用"找光标热点像素"的方式测量落点：

```
target=(638,398) → landed=(638,398)  offset=0.0
target=(200,150) → landed=(200,150)  offset=0.0
target=(1150,700)→ landed=(1150,700) offset=0.0
```

调用本身 1–4 ms。**这是"定位不准"的解药**：坐标由合成器映射，不经过我们的算术。

> ⚠️ 本机 scale=1.0，所以"逻辑坐标 == 物理坐标"。
> 如果以后开 HiDPI（2x），PipeWire 缓冲是 2 倍，而接口吃的是逻辑坐标，
> 必须按 `Parameters.size` vs 实际缓冲尺寸显式换算。设计里已经留了这一层（§3.5）。

### 2.4 键盘与点击

- `NotifyKeyboardKeycode(125, True/False)`（evdev `KEY_LEFTMETA`）→ 成功打开 GNOME 概览，截图可见；
- `Esc` → 复原；
- `NotifyPointerButton(272, True/False)` → 成功点掉一个真实对话框，前后截图对比确认。

（这些测试顺带清掉了本次调研自己弄出来的崩溃弹窗，桌面已复原。）

### 2.5 无障碍树：免费的元素编号

```
AT-SPI 桌面 → 18 个应用（gnome-shell / xdg-desktop-portal-gnome / Codex / ...）
每个节点可拿到：role、name、getExtents(SCREEN) = (x, y, w, h)
```

这就是 Set-of-Mark 的**免费实现**：不用 SAM、不用检测模型，
直接读树拿到编号、角色、名字和屏幕坐标。

#### 而且它真的能"点"——已实测

启动一个真实的 GTK 应用（gnome-calculator），只通过无障碍动作操作，**完全不碰鼠标和焦点**：

| 指标 | 实测值 |
|---|---|
| 树的规模 | **465 个节点，其中 399 个可操作** |
| 单次 `do_action("click")` 耗时 | **0.1–0.2 ms**（对比：指针注入 1–4 ms） |
| 结果校验 | 点 `7` `+` `8` `=` 后，显示区读出 **"15 degrees" / "0.2618 radians"** |

这意味着 Linux 侧也能做到 Codex 那种**后台输入**：不激活窗口、不移动指针、
延迟比模拟鼠标低一个数量级。

注意三点：
1. `toolkit-accessibility` 当前是 `false`，但实测 GTK 应用的树**仍然可用**；
   不过为稳妥起见，插件启动时仍应把它置为 `true`；
2. gnome-shell 的树里有大量 `(70,27) 1245x1413` 这种**超出屏幕的隐藏节点**，必须按屏幕范围过滤；
3. 计算器里只有 399/465 有动作；菜单项、组合框等暴露的是 `press` 而不是 `click`，
   所以动作名必须来自树，**不能写死 `click`**（Codex 的 `performSecondaryAction` 同理）。

> 顺带确认了一个环境事实：从 DSH 的 bash 沙箱里**可以**用
> `XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=wayland-0` 拉起 GUI 应用
> （进程随后随沙箱退出而终止）。插件自身的工具不受此限，因为它在 Host 进程里跑。

---

### 2.6 参考实现：本机的 Codex（ChatGPT 桌面端 CUA）

本机装着 ChatGPT 桌面端，它的 computer-use 实现是**可以读的**，不是黑盒：

| 位置 | 内容 |
|---|---|
| `/usr/lib/chatgpt/resources/cua_node/` | CUA 运行时（Node 24 定制版 + `@oai/*` 包） |
| `@oai/cua/docs/*.md` | 架构与 API 文档（Windows / Linux / macOS 三份） |
| `@oai/cua-repl/instructions/{linux,windows,macos}/` | **真正发给模型的指令** |
| `@oai/sky/bin/linux/sky_linux_x64` | 平台驱动（编译产物） |
| `~/.codex/plugins/.../unified-computer-use` | 插件外壳（MCP server + hooks） |
| `~/.codex/computer-use/config.json` | 悬浮提示文案：`"ChatGPT is using your computer"` / `"Esc to cancel"` |

### 它的设计（直接读文档得到的，不是猜）

1. **接口是 JS REPL，不是一次一个工具调用。** 模型写 `cua_repl.js`，里面有持久化的 `cua` 对象。
   **这正是"截图后编脚本、一次答完"的来源**——不是模型乱来，是接口形状鼓励批处理。
2. **AX 优先，不是截图优先。** 主观测是 `getAXState()` 返回的**无障碍文本树**，
   截图只在需要视觉上下文或 AX 动作失败时才取。
3. **按窗口作用域**：`cua.getApp({ windowId })`，每个窗口有自己的树和截图；
   坐标相对于该窗口。弹窗可能产生**独立截图**，用 `screenshotId` 指定坐标基准。
4. **元素编号优先于坐标**：`click(42)` 或 `click([x, y])`，文档明确"优先用编号"。
5. **后台输入**（最值得抄的一条）：
   - Linux：*"Input goes to the window in the most recent observation, **without activating it or moving the desktop pointer**."*
   - Windows：*"Clicks and key presses run in the background. `app.typeText()` requests the foreground."*
6. **树源标记**：Linux 会告诉模型这棵树是 `at_spi`（可操作）还是 `x11`（**只读**，只能用坐标点）。
7. **AX 差分**：默认只返回与上一次的差异以省 token，`{ disableDiffing: true }` 取全量。
8. **确认策略是一份独立文档**，把动作分成四级（必须移交 / 必须当场确认 / 预授权可跳过 / 无需确认），
   **CAPTCHA 明确属于"必须当场确认"**。
9. **完成纪律**：*"Attempting an action is not completion: verify that the returned UI state visibly shows the requested result."*

### 它怎么防"脚本跑废"

原话：

> *"After performing one or more UI actions, call `getAXState()` before deciding what to do next. This keeps you in the current UI state and forces you to **re-derive fresh element indices** from the latest accessibility text instead of reusing stale ones."*

机制是**索引失效会显式报错**——弹窗出现后树变了，旧索引要么越界、要么指向别的元素，
不会像坐标那样"安静地点到屏幕上某个无辜的地方"。

### 但它并没有禁止批处理

> *"Batch deterministic actions and the resulting `getAXState()` into one call."*

**这是关键**：Codex 允许一次调用里连做多个动作，只要求批末取状态。
所以用户遇到的"中途弹窗 → 后面全废"在它的模型里**仍然可能发生**；
它靠"索引会失效"兜底，但兜不住"索引恰好没变、只是多了一层遮罩"的情况。

这给了我们一个明确的**改进点**（见 §3.6）：把"状态是否还是我决策时的那一个"做成**硬校验**，
而不是靠模型自觉 + 索引恰好失效。

### 结论：抄什么、改什么

| | Codex 的做法 | 我们的取舍 |
|---|---|---|
| 观测 | AX 文本树为主，截图为辅 | **照抄**（比我的"截图 + 编号框"更省 token、更精确） |
| 编号 | 文本树里的编号 | **照抄，并额外提供"把编号画到截图上"的选项**——弱模型看得见更稳 |
| 作用域 | 按窗口 | **照抄**（顺带解决弹窗/多窗口） |
| 输入 | 后台、不抢焦点不抢指针 | **照抄**（这比我原方案的"移动真实指针"好得多） |
| 树源标记 | `at_spi` / `x11` | **照抄**，再加 `uia` / `ax_fallback` |
| 差分 | 默认差分 | **照抄** |
| 确认 | 四级分类 + 独立策略文档 | **照抄并简化为三档**（见 §3.6） |
| 批处理 | 允许，靠索引失效兜底 | **改进**：状态纪元硬校验 + 弹窗检测（§3.6） |
| 接口形状 | JS REPL（鼓励批处理） | **不照抄**：DSH 侧用独立工具 + 状态绑定（§3.7） |

### 能不能直接复用它的运行时？

技术上 `@oai/cua` 是个 npm 包，`sky_linux_x64` 是独立二进制。但：

- 它随 ChatGPT 桌面端分发、版本与之绑定（`26.1111.71025`），**没有独立发行承诺**；
- Windows 侧的驱动并没有以同样形式放在这里（Linux 才有 `bin/linux/`），说明它是应用内组件；
- 许可证与再分发条款未在此仓库中给出。

**结论：不依赖，只参考。** 它是一个极好的"设计已被人验证过"的证据，但不是一个可依赖的 SDK。


## 3. 方案设计

### 3.1 总体架构：平台无关内核 + 可插拔后端

因为要同时覆盖本机 Ubuntu 和你的 Windows 桌面端，**内核里不能出现任何 OS 概念**。
分成三层，边界只有一条：**内核管策略与几何，后端管像素与操作系统**。

```
┌──────────────────────── DSH Web GUI / Desktop 客户端（共用） ────────────────────┐
│  Computer Use 面板                                                              │
│   ┌──────────────────────┐  ┌──────────────────────────────┐                   │
│   │ <canvas> 画面         │  │ <canvas> 动作叠加层（CSS px）  │                   │
│   └──────────────────────┘  └──────────────────────────────┘                   │
│   状态条：live · 120ms · 2560×1440 · scale 1.5 · [暂停] [接管]                    │
│   时间线：每步缩略图 + 动作 + 结果                                                 │
└───────────────────────────────┬────────────────────────────────────────────────┘
                                │ 同源、已鉴权（hostConnection / webserver upgrade）
┌───────────────────────────────┴────────────────────────────────────────────────┐
│  DSH Host 内核（Node，跨平台，不受 sandbox 限制）                                  │
│   ├─ 工具：computer(...)                ← 模型调用                                │
│   ├─ 帧契约 & 坐标映射（纯算术，可单测）    ← 两个平台共用同一套逻辑                  │
│   ├─ 标注规格：算出"要画哪些框/格/字"       ← 只算几何，不碰像素                      │
│   ├─ 动作事件流 / 差分判据 / 重试策略       ← 平台无关                              │
│   ├─ 审批：tools/pre-execute → ask                                            │
│   ├─ 路由：/computer-use/*（复用内建鉴权）                                      │
│   └─ 后端进程管理（拉起 / 保活 / 重启）                                          │
└───────────────────────────────┬────────────────────────────────────────────────┘
                                │ 统一 JSON-Line 协议（stdio 或本地 socket）
        ┌───────────────────────┴───────────────────────┐
┌───────┴────────────────────────┐   ┌──────────────────┴──────────────────────┐
│ 后端 A：Linux / GNOME Wayland   │   │ 后端 B：Windows 10/11                   │
│ Python + python3-gi（已实测）    │   │ PowerShell 7/5.1 + 内联 C#（Add-Type）    │
│                                 │   │                                          │
│ 抓屏  mutter ScreenCast+PipeWire │   │ 抓屏  GDI CopyFromScreen（DPI 感知）      │
│ 注入  NotifyPointerMotion*      │   │ 注入  SetCursorPos + SendInput           │
│ 无障碍 AT-SPI                    │   │ 无障碍 UI Automation (UIA)               │
│ 标注  PIL                        │   │ 标注  System.Drawing                     │
│ 输入法 剪贴板 (EnableClipboard)   │   │ 输入法 SendInput KEYEVENTF_UNICODE       │
└─────────────────────────────────┘   └──────────────────────────────────────────┘
```

**为什么这样切**：帧契约、坐标换算、编号选择、差分判据、重试策略——这些是**最容易出错、
也最值钱**的部分，写一次、两个平台共用、可单独做单元测试。
而抓屏/注入/无障碍天然是 OS 相关的，各写一份，接口不变。

**为什么 Linux 后端还是 Python**：本机 `python3-gi` 一个包同时提供
Gio（D-Bus）、Gst（PipeWire）、Atspi（无障碍），零安装。
（Windows 不需要 Python，见 §3.3。）

**为什么通信走本地 socket/stdio 而不是新端口**：不增加监听面、不需要 CORS、
不需要额外防火墙规则；浏览器只跟 DSH 自己的服务说话。

### 3.2 后端契约

后端是"哑执行器"，九个方法。注意：**`ax` 是主路径，`capture` 是辅路径**。

```jsonc
// 1) 能力自述：内核据此决定走编号还是坐标
describe() → {
  platform: "linux-wayland" | "windows",
  displays: [{ id, x, y, w, h, scale, primary }],
  capabilities: {
    ax: true, axSource: "at_spi" | "uia" | "x11" | "none",  // x11 表示只读
    axActions: true,        // 能否按编号直接执行（AT-SPI action / UIA pattern）
    backgroundInput: true,  // 能否不抢焦点、不移动桌面指针就完成点击
    unicode: true, paste: true, clipboard: true
  },
  limits: { maxFps, inputBlockedByElevation: true }
}

// 2) 窗口：作用域的单位（照抄 Codex 的 windowId 模型）
windows() → [{ id, app, title, owner?, bounds:[x,y,w,h] }]
activate({ windowId })

// 3) 无障碍树：编号的唯一来源
ax({ windowId, diff?: true }) → {
  source: "at_spi" | "uia" | "x11",
  text: "...[3] button \"登录\" @(320,360) 120x36 actionable...",
  nodes: [{ index, role, name, bbox:[x,y,w,h], actionable, actions?: ["invoke","expand"] }],
  treeHash: "sha256:...",
  stateId: 42
}

// 4) 抓屏：返回 PNG 字节 + 帧元数据（内核靠它算坐标）
capture({ windowId?, maxEdge? }) → {
  png: <bytes>,
  frame: { buffer:[w,h], sent:[w,h], scale, epoch, stateId, capturedAt }
}

// 5) 输入：内核说"做哪个动作"，后端负责真的做
//    优先 axAction（无坐标），其次 pointer（坐标）
input({ windowId, events:[
  { type:"axAction", index, action:"invoke"|"setValue"|"click", value? },
  { type:"click", index } | { type:"click", xy:[x,y] },
  { type:"type", text, index? } | { type:"key", keys:[...] } | { type:"scroll", ... }
]}) → { ok, cursorAfter?:[x,y], via:"ax_action"|"background"|"pointer",
        blocked?: "elevation" | "unsupported" | "window_gone" }

// 6) 标注：内核给几何，后端只负责画（编号框 / 网格 / 十字线）
draw({ png, ops:[ {kind:"rect"|"label"|"grid"|"crosshair", ...} ] }) → png

// 7) 差分：判断"这一步到底有没有用"
diff({ before, after }) → { changed:boolean, region?:[x,y,w,h], score:number }

// 8) 窗口变化订阅：弹窗检测的输入
watchWindows(cb) → 推 { added:[WindowInfo], removed:[...], focused:WindowInfo }

// 9) 自检
diagnose() → { ...见 §3.3 的清单... }
```

`input` 的 `via` 字段很重要：它告诉模型**这次是靠无障碍动作完成的，还是靠模拟鼠标**。
前者更可靠（不依赖坐标、不抢焦点），模型据此判断要不要复核。

关键：`draw` 和 `diff` 只接受**数据**，不接受"编号框该画在哪"的判断——
那个判断在内核里，两个平台走同一份代码。否则两边行为会漂移。

### 3.3 Windows 后端

Windows 侧**不需要装 Python**。DSH 本身已经优先用 `pwsh`（PowerShell 7，回落 5.1），
而 Win32 + .NET 的能力全都在系统里。做法是一个**常驻 PowerShell 进程 + 内联 C#**：

```powershell
Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
  using System; using System.Runtime.InteropServices;
  public static class Native {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern uint SendInput(...);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  }
'@
```

内联 C# 只编译一次（启动期），之后每次调用走编译好的代码，比纯 cmdlet 快一个数量级。
启动 ~0.5s，之后单次调用 ~5–20ms。与 Linux 后端同样的"常驻 + JSON-Line"模型。

#### Windows 上的五个坑（和 Wayland 的坑是同一类）

| 坑 | 说明 | 对策 |
|---|---|---|
| **DPI 虚拟化** | 不声明 DPI 感知时，`CopyFromScreen` 和 `Screen.Bounds` 返回的是**被缩放过的逻辑像素**，125% 缩放下整屏坐标系统性偏小 | 启动第一件事 `SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)`；之后全部用物理像素 |
| **多显示器混合 DPI** | 虚拟屏幕原点可能为负，各屏缩放率可不同 | 按屏分别截图、各自带 `scale`；坐标统一折算到虚拟屏幕物理坐标 |
| **`SendInput` 绝对坐标是 0–65535 归一化** | 经典 bug 源：归一化基于虚拟屏幕，多屏时极易算错 | **不用**绝对模式；`SetCursorPos(x,y)` 定位 + `SendInput` 只发按键事件 |
| **UIPI 提权窗口** | 非提权进程无法向提权窗口注入输入 | 检测到 `blocked: "elevation"` 时明确告知模型和用户，而不是静默失败 |
| **stdio 编码** | Windows PowerShell 5.1 默认写 OEM 代码页，**中文在两个进程间会被打乱** | 进程启动第一行强制 `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)`；DSH 自己的 `pwsh` 执行器就是这么做的（`ENCODING_PREAMBLE`），照抄即可 |

#### 输入中文/emoji

Windows 反而是**最干净**的：`SendInput` 的 `KEYEVENTF_UNICODE` 直接投递 UTF-16 码元，
不依赖键盘布局、不走剪贴板、不污染用户剪贴板。
（代理对字符要拆成两个码元连续发送。）Linux 侧才需要剪贴板兜底。

#### UIA 是比 AT-SPI 更好的编号来源

`System.Windows.Automation` 能拿到：`BoundingRectangle`（物理像素）、`Name`、
`ControlType`、`IsOffscreen`、`IsEnabled`，以及 `InvokePattern`——
**能直接"调用"按钮而不需要点击坐标**，这是最精确的一条路径。

设计上给模型两种点法：
- `click(element=N)` → 优先 `InvokePattern.Invoke()`（无坐标，最准）
- 失败或元素不可 Invoke → 回落到 `SetCursorPos` + 点击
- 并且在返回里告诉模型**这次用的是哪种**，便于它判断可靠性

注意：UIA 全树枚举在复杂窗口上很慢（几百 ms 到数秒）。
必须用 `TreeWalker` 逐层 + `IsOffscreen` 过滤，并加元素数量上限和超时。

#### 在 Windows 上必须实测的清单（我在这里测不了）

我只能在当前这台 Ubuntu 上做实测，Windows 部分需要在你机器上跑一次自检。
所以工具里会内置一个 **`computer(action="diagnose")`**，一条命令输出：

1. 显示器列表、缩放率、VSync 后的实际分辨率；
2. 声明 DPI 感知前后 `CopyFromScreen` 的尺寸差异（验证坑 1 是否规避）；
3. **光标归位精度**：依次移到 5 个已知点 → 截图 → 测落点误差（和我在 Linux 上做的同一套测法）；
4. UIA 树规模与耗时（对当前前台窗口）；
5. 中文 + emoji 输入回读；
6. `InvokePattern` 是否可用；
7. DSH 桌面端是否成功加载了客户端插件。

**输出是一份可直接贴回来的报告**，这样 Windows 端的调优不需要来回猜。

> 待确认：DSH 桌面端是否与 Web 端共用同一套 `hostConnection` / `webserver` 路由。
> 从 `dsh-api-gateway` 在 webserver 上注册 upgrade 路由的方式推断是同一套，
> 但**这一点必须在你的 Windows 机器上验证**，因为它决定实时画面怎么送（见 §3.10）。

### 3.4 关键取舍

| 决策 | 选择 | 理由 |
|---|---|---|
| 控制真实桌面 vs 独立虚拟桌面 | **v1 控制真实桌面**，隔离模式后续再加 | 用户要的就是"这台电脑"；VM 桌面平时空闲 |
| 传输 | WebSocket + JPEG → canvas | 同源、有背压、可画叠加层；WebRTC 留到需要 30fps 再说 |
| 坐标表示 | **内部统一"截图像素"**，不搞 0-1000 归一化 | Claude/OpenAI 都是截图像素；归一化会引入比例失真 |
| 模型给的定位 | **优先元素编号**，其次网格格号，最后才是 xy | 分类 ≫ 回归（§1.4） |
| 叠加层 | **只画在浏览器**，绝不烘进给模型的图 | 给模型的图要有编号框；给用户的图要干净+特效 |
| 工具粒度 | **单个 `computer` 工具 + `action` 枚举** | 少工具、少 schema token；但 DeepSeek 没这个先验，见 §5 待定 |
| 跨平台策略 | **内核 + 后端契约**，而不是 `if (win32)` 分支 | 两个平台差异极大，散落的平台判断半年就会腐化成两套代码 |
| Windows 实现 | PowerShell 常驻 + 内联 C#（`Add-Type`） | 不要求装 Python；DSH 已依赖 pwsh；内联 C# 编译一次后接近原生速度 |
| 元素动作 | 优先 `InvokePattern` / AT-SPI action（无坐标），回落坐标点击 | Windows 上存在无坐标路径，最精确；Linux 无对应物时自然回落 |
| 实时画面通道 | 优先走 webserver upgrade（复用 DSH 鉴权），回落轮询 | 桌面端与 Web 端路由机制需实测确认（§3.3 末） |
| **观测范式** | **AX 文本树为主，截图为辅** | 照抄 Codex 验证过的做法；比"截图+编号框"省 token 且索引精确 |
| **作用域** | **按窗口**，不是整屏 | 弹窗/多窗口天然隔离；坐标相对窗口，和 Codex 一致 |
| **输入方式** | **优先后台**（不激活窗口、不移动桌面指针） | 顺带解决"抢鼠标"，比暂停/接管更根本 |
| **编号失效** | **显式报错**，绝不静默改用坐标 | 静默兜底正是"误操作"的来源 |
| **批处理** | 允许，但每步过 `state_id` 闸 | 见 §3.6；这是相对 Codex 的改进点 |

### 3.5 精度设计（核心支柱一）

**范式从"截图 + 坐标"改成"无障碍树 + 编号"**——这是参考 Codex 之后最大的修正。
坐标永远是兜底，不是主路径。

#### (a) 主线：无障碍树（AX）优先

每次观察返回一段**带编号的文本树**，两个平台格式一致：

```
window "登录 - Chrome"  id=7  1280x800
  [1]  textfield  "邮箱"        @(320,240) 400x36
  [2]  textfield  "密码"        @(320,300) 400x36
  [3]  button     "登录"        @(320,360) 120x36   actionable
  [4]  button     "忘记密码"    @(320,410) 100x28   actionable
```

模型直接 `computer(action="click", element=3)`。**坐标从不经过图像**，
所以不存在"看图猜点"的误差。

三个必须照抄的细节：

- **树源标记**：返回 `tree_source: "at_spi" | "uia" | "x11" | "ax_fallback"`。
  `x11` 是**只读**的（只能看，不能按编号点），要在文本里明确告诉模型改走坐标。
- **差分**：默认只返回与上一次的差异（`+` 新增 / `-` 移除 / `~` 变更），
  `disable_diff: true` 取全量。复杂界面下这能省掉大量 token。
- **编号是易失的**：编号只在产生它的那次观察里有效。换一次观察，编号全部作废重排。

#### (b) 辅助：把编号画到截图上（比 Codex 多走一步）

Codex 只给文本树。我们**额外**提供 `annotate: "elements"`，把同一套编号画到截图上。

理由：DeepSeek 这类模型对"文本树里的 42 号在屏幕哪个位置"的映射，
不如"图上有个 42 的框"直观。两者编号**完全一致**，所以模型可以任选一种理解方式，
而且互相校验（图上有框、文本有名字）。

代价是多一张标注图的 token。所以它是**可选项**，默认关闭，技能里教模型在拿不准时打开。

#### (c) 兜底：坐标 + 网格

AX 拿不到（canvas / 游戏 / 远程串流 / `x11` 只读源）时：

```
0. 坐标直给       模型报 (x,y) → 边界校验 → 注入 → 回读光标位置
1. 网格粗定位     8×8 网格，每格标号；模型报 4 个极值格 → 包围盒
2. 裁剪放大       包围盒裁剪 → 短边放大到 512 → 再叠细网格 → 模型报中心格
```

（文献：叠加带编号网格在 ScreenSpot-v2 上 11.72% → 95.20%；裁剪式两段搜索 +29 个点。）

#### (d) 帧契约：坐标永远带"坐标系身份证"

只要用坐标，返回里必须带：

```json
{"frame":"screenshot_px","sent":[1276,796],"buffer":[1276,796],
 "logical":[1276,796],"scale":1.0,"window":"Virtual-1","state_id":42}
```

- 模型给的 `(x,y)` 一律解释为 **`sent` 图上的像素**，引擎按 `buffer/sent` 反算；
- 多窗口时坐标是**相对该窗口**的（和 Codex 一致），不是屏幕绝对坐标；
- 分辨率变化 `epoch` +1，旧坐标**直接拒绝**。

本机 1276×796 本身就在主流模型的图像上限内
（Claude 规则：长边 ≤1568 且 ⌈w/28⌉·⌈h/28⌉ ≤1568；1276×796 → 46×29=1334 ✅），
可以原样发送、零重采样。

#### (e) 点后验证：不允许"盲点完就走"

引擎在每个改变状态的动作之后自动取一次新状态，并比较 AX 树与画面：

- **AX 变了** → 按差值回给模型（最省 token，也最说明问题）
- **AX 没变但画面变了** → 提示"界面有视觉变化但无障碍树未变，可能被遮挡或只是动画"
- **都没变** → 明确说"这一步没有任何变化"，并附上目标区域的小图

这是 Codex 那句 *"Attempting an action is not completion"* 的机器化版本。

#### (f) 自动纠偏（第二阶段）

连续两次对同一目标 `changed=false`，自动切到 (c) 的裁剪放大重定位，
而不是让模型重复盲点。


### 3.6 防误操作：状态纪元 + 确认策略（核心支柱二）

> 这一节直接针对你遇到的现象：**截图 → 编脚本 → 一口气做完 → 中途弹窗/人机验证 → 全废 + 误操作。**

#### (a) 为什么会这样

1. **接口形状鼓励批处理**。Codex 自己的接口就是 JS REPL，DSH 也有代码执行（PTC）；
   模型很自然地写"循环填空"的脚本。这不是模型乱来，是接口诱导。
2. **坐标点击会静默打偏**。索引失效会报错，坐标不会——它会安静地点到屏幕上某个无辜的位置。
3. **模型在中途无从"看见"变化**。脚本一旦开始跑，它没有机会观察。

#### (b) 状态纪元（state epoch）

每次观察产生 `state_id`（单调递增）+ `tree_hash` + `frame_id`。
每个动作绑定一个 `state_id`；引擎在**真正注入输入之前**做三道校验：

1. **state 是否仍是当前** —— 期间只要发生过任何 UI 变化（新窗口、焦点转移、AX 树变化），
   直接拒绝，返回 `STALE_STATE` + 最新 AX 差分 + 一句"界面已变化，请重新观察"。
2. **编号是否仍有效** —— `element=3` 在当前树里是否存在、role 是否仍一致；否则拒绝。
3. **弹窗检测** —— 观察之后新增了 `role=dialog` 或新的顶层窗口 → 拒绝并点名：
   > 「检测到新窗口『请完成验证』。已中止，第 3 步未执行。CSV 共 12 行，已导入 3 行。」

这三条把"静默误操作"变成"**显式失败**"。模型收到失败后必须重新观察，而不是继续按脚本跑。

#### (c) 批处理：不禁止，但让它安全

能力上禁不掉（模型总能写脚本调工具），所以设计成"**能批，但每步都要过闸**"：

- 工具层**不提供** batch 参数——一次调用只做一个动作。
- 引擎默认 `strict`：每个动作后自动重新观察并刷新 `state_id`。
- 脚本连发多个动作时：第一个成功，第二个因 `state_id` 过期而失败，
  **除非**显式传 `expect: "no_change"` 声明"我预期这一步不改变界面"——
  引擎校验该预期，不成立就中止整批。
- `atomic: true` 把一串动作声明为事务：任一前置条件不满足，**后续全部不执行**，
  返回"第 N 步中止，原因：……"。

结果：**"一次答完所有题"仍然可以做**，但只有每一步都校验通过才继续；
中途弹窗会立刻停在第 N 步，并告诉你已经完成了多少——而不是带着错位索引继续点。

#### (d) 确认策略（参考 Codex 的四级，简化为三档）

| 档 | 动作 | 行为 |
|---|---|---|
| 自动 | 观察、截图、移动、滚动、只读浏览 | 直接执行 |
| 告知 | 点击、输入、切换窗口、按快捷键 | 执行，面板提示 |
| **必须确认** | 删除、提交表单、支付、登录/授权、安装软件、上传文件、改系统设置、**人机验证** | **阻塞**，等用户批准；面板必须显示"等待确认" |

人机验证单独强调：Codex 的确认策略把 "Solve CAPTCHAs" 明确列为**必须当场确认**，
并建议直接交给用户。我们的技能同样要求：**遇到验证码立刻停下移交，不要尝试绕过**。

#### (e) 与"暂停/接管"的关系

- 你一动鼠标（`IdleMonitor.AddUserActiveWatch`）→ Agent 自动暂停
- 你点"接管" → Agent 输入通道关闭，实时画面转为可交互
- 恢复 → **强制重新观察**，不允许沿用接管前的 `state_id`

### 3.7 可观测性设计（核心支柱三）

#### (a) 实时画面

- 单条 PipeWire 管线，**同时**喂给：模型截图、实时画面、动作前后对比（不重复抓）；
- 编码 JPEG q≈70，目标 10 fps，**损坏驱动**（静止不传）+ 500ms 心跳；
- 客户端：`WebSocket → createImageBitmap → drawImage(canvas)`；
  `bufferedAmount` 超阈值就**丢帧**（不做队列，否则画面越看越滞后）；
- 状态条显示 `live · 120ms` —— 让用户知道画面是不是"正在骗我"。

#### (b) 动作叠加层（第二块 canvas）

| 事件 | 视觉 |
|---|---|
| 目标解析 | 元素 bbox + 四角刻度（1px 内缩，能看出框是框、边是边） |
| 点击 | 以 (x,y) 为中心的扩散圆环，200ms 淡出 |
| 拖拽 | 起点→终点箭头 + 路径虚线 |
| 输入文字 | 目标元素上方气泡，显示最近 ~40 字符（等宽字体） |
| 按键 | 角落 `kbd` 芯片：`Ctrl`+`Shift`+`T` |
| 滚动 | 指针处方向箭头 |
| **等待审批** | **琥珀色脉动描边 + "等待确认"** ← 最不能漏的一个 |
| 模型意图 | 叠加层下方一行小字（模型这一步想干什么） |

叠加层按**归一化坐标**绘制，分辨率变化时自动跟着缩放。

#### (c) 动作时间线

每一步落一条事件（JSONL，可回放）：

```json
{"ts":"...","intent":"打开设置","action":"click","target":{"index":12,"label":"设置","bbox":[...]},
 "frame":"...","changed":true,"verdict":"ok","ms":180,"tokens":1500,
 "before":"...png","after":"...png"}
```

面板底部渲染成缩略图胶片条，点一下能看 before/after。
这份事件流同时是：叠加层的输入源、时间线的数据源、回放的数据源、
技能 few-shot 的素材来源、以及**定位准确率的度量来源**。

> 设计原则：UI 从事件流派生，而不是"读循环的当前状态"。这样时间线是**免费**得到的。

### 3.8 工具接口

**单个工具 + `action` 枚举**（减少 schema 与选择错误），但每个动作都必须绑定 `state_id`：

```
computer(
  action: "observe"      // 主路径：取 AX 树（可带截图）
        | "click" | "double_click" | "right_click"
        | "type" | "key" | "set_value" | "perform_action"
        | "scroll" | "drag" | "move"
        | "screenshot" | "zoom"
        | "windows" | "activate" | "launch" | "diagnose",

  // 作用域与状态（关键）
  window?: int,          // 窗口 id；缺省用上次观察的窗口
  state_id?: int,        // 决策所依据的观察；缺省绑定最近一次
  expect?: "no_change" | "any",   // 我对这一步的预期（§3.6）
  atomic?: bool,         // 作为事务执行

  // 目标（三选一）
  element?: int,         // 编号（首选）
  x?: number, y?: number,// 窗口内像素（兜底）
  text?: string,         // type / set_value
  keys?: string[],       // key，如 ["ctrl","shift","t"]
  key_hold?: string,     // 点击时按住的修饰键（Linux 支持长按）
  duration_ms?: number,
  direction?, amount?,
  from_x?, from_y?, to_x?, to_y?,
  app?: string,
  annotate?: "none" | "elements" | "grid",   // 只在 observe/screenshot 有效，默认 none
  zoom_region?: {x,y,w,h}
)
```

设计要点：

- **`observe` 是主路径**，返回 AX 文本树（默认差分）+ `state_id` + `tree_source`；
  截图**默认不返回**，需要时用 `screenshot` 或 `observe(annotate=...)` 再取。
  这和 Codex 一致，也是省 token 的关键。
- **`state_id` 是硬闸**：不匹配就 `STALE_STATE` 失败（§3.6）。
- **`element` 与坐标互斥**；同时给两个会报参数错误，避免"悄悄用坐标兜底"。
- **`via` 回执**：结果里说明这次是 `ax_action` / `background` / `pointer` 完成的。
- 返回：`[文本：AX 差分 + 元数据 + via] ` + 可选 `[图像]`（`ctx.attachments.saveImage`）。

`diagnose` 是**自检**：平台能力、显示器与缩放、抓屏尺寸一致性、
光标落点误差、AX 树规模与耗时、输入法回读、`backgroundInput` 是否可用——
两个平台同一套报告格式，把"点不准"从一个玄学问题变成一个可测量的数。

面向 DSH UI 的两个钩子：
- `presentCall` → 卡片标题显示"点击『设置』(元素 12)"而不是一堆 JSON；
- `presentResult` → 显示 `via` 徽章（ax/pointer）+ `changed` 结论 + 耗时；
  `STALE_STATE` 失败要显示成醒目的琥珀色"界面已变化，已中止"。

### 3.9 技能设计（`skills/computer-use/SKILL.md`）

技能不写"API 文档"，写**作业纪律**。前四条是针对"脚本跑废"的：

1. **一步一观察**。`observe` → 做一个动作 → 引擎自动回新状态。
   **不要把多个动作写进一个循环**；真要批处理，必须给每步传 `expect`，
   并接受"中途失败就停"。
2. **只认当前 `state_id` 的编号**。跑脚本时最容易犯的错就是复用旧编号——
   引擎会拒绝，但**被拒绝后必须重新 `observe`**，不要换个编号硬试。
3. **先看窗口列表**。出现新窗口（尤其 `role=dialog`）时，**先处理它**，
   否则后面所有动作都打在被遮住的窗口上。
4. **遇到验证码/人机验证立刻停下移交用户**，不尝试绕过、不猜答案。

其余：

5. **能报编号就不报坐标**；`tree_source` 是 `x11`/只读时，才改走坐标。
6. **点完必看结论**：`changed=false` 就是没生效，别假设成功。
7. **连续两次没变** → `zoom` 放大复核，不要重复盲点。
8. **危险动作先停下**：删除、提交、支付、登录/授权、安装、上传 → 先说明再执行。
9. **中文/多行输入**用 `type`/`paste`，不要逐键敲。
10. **能后台就后台**：优先用编号动作（`via=ax_action`），它不抢焦点也不动指针。

### 3.10 安全

这是**唯一会绕过 DSH sandbox** 的能力（引擎以用户身份直接控制桌面），必须明确边界：

| 风险 | 措施 |
|---|---|
| 模型乱点造成破坏 | `tools/pre-execute` 对 `click/type/key/drag/launch` 走 `ask` 审批；`screenshot/move/scroll` 免审批 |
| 和用户抢鼠标 | 面板"暂停/接管" + **`IdleMonitor.AddUserActiveWatch`：用户一动就自动暂停**（Linux 已确认可用；Windows 用 `GetLastInputInfo` 同类实现） |
| 实时画面被局域网任意访问 | 走 `hostConnection.register` / `connect` 升级路由，**复用 DSH 自己的 peer 鉴权**，不自建无鉴权端点。若某部署下拿不到鉴权，则退化为"启动期随机 token + Origin 校验" |
| 后端进程被同机其他进程滥用 | 本地 socket 放在 `0700` 目录，握手带进程级随机 token |
| 无限重试 / 打爆桌面 | 每 turn 动作数上限（如 20）、单动作超时、连续失败自动停 |
| **Windows 提权窗口（UIPI）** | 非提权进程无法向 UAC 提权窗口注入输入；必须返回 `blocked:"elevation"` 并提示用户，**不能假装成功** |
| **绕过 portal 授权模型** | 两端都是"以当前用户身份直接控制桌面"，没有 OS 级授权框。这是刻意的取舍：换来零弹窗与精度，代价是**同一用户下的任何进程都能这么做**。必须由插件自己的审批与暂停/接管来补这层 |

---

## 4. 里程碑

既然 **Windows 是最终主场**、而且桌面端已经装好，排期就要围着它转。
但我只能在 Ubuntu 上做实测，所以 Linux 同时充当**内核的测试夹具**。

顺序原则：**内核 → 先量 Windows（diagnose）→ 做 Windows → Linux 补齐 → 打磨**。

| 阶段 | 内容 | 验收标准 | 预估 |
|---|---|---|---|
| **M0 骨架** | bundle/patch、host 入口、后端契约、**mock 后端**、帧契约与状态纪元单测 | 契约跑通；`state_id` 失配能被单测抓住 | 1 天 |
| **M0.5 Windows 体检** | **独立的 `diagnose.ps1`**（不依赖插件，双击可跑） | 你贴回一份报告：缩放率、抓屏尺寸、落点误差、UIA 规模与耗时、中文回读 | 0.5 天 |
| **M1 Windows 后端** | pwsh 常驻 + 内联 C#、DPI 感知、UIA 树（编号/差分/actions）、后台输入、`SetCursorPos` 兜底 | `diagnose` 全绿；落点误差 0；中文/emoji 可输入；能靠编号点中按钮 | 4–5 天 |
| **M2 Linux 后端** | mutter 会话、PipeWire 抓屏、AT-SPI 树、后台输入（不抢指针）、注入 | 在本机复现 Codex 同等能力：编号点击 + 不抢焦点 | 2–3 天 |
| **M3 精度与防误操作** | AX 编号、树源标记、差分、**状态纪元三校验**、弹窗检测、`expect`/`atomic`、网格兜底 | 「脚本答到一半弹窗」能停在正确的步数并说清已完成多少 | 3–4 天 |
| **M4 看得见** | 实时画面、动作叠加层、时间线、`via`/`changed` 徽章 | 你能在 DSH 面板里看懂一次完整任务 | 2–3 天 |
| **M5 技能与安全** | SKILL.md、确认三档、暂停/接管、审批卡片 | 危险动作会被拦；验证码会移交给你 | 2 天 |

**合计 14–18 天。** 可独立交付：

- **最小可用（Windows）**：M0 + M0.5 + M1 = **5–6 天**，先解决"点得准、看得见"；
- **加上防误操作**：再 +M3 = **9–11 天**，解决"脚本跑废"；
- **加 Linux**：再 +M2 = **11–14 天**（本机也能用）；
- M4/M5 是"好用"与"安全"，可按需推后（但 M5 的确认策略建议别省）。

> **硬约束**：我无法从这里访问你的 Windows 桌面。
> 所以 M0.5 的 `diagnose.ps1` 是**第一个要交付的东西**，
> 它的报告决定 M1 里那些我在文档上拿不准的数字（比如 UIA 枚举到底多慢）。
> 没有那份报告，M1 就是盲写——能做，但调试全靠你来回贴日志。

## 5. 风险与待确认

### 技术风险

| 风险 | 影响 | 应对 |
|---|---|---|
| GNOME 升级后 mutter 直连接口被收紧（高版本只允许 portal） | 需要改走 portal + 授权弹窗 | 引擎做**双后端**：mutter 直连优先，失败回落 portal；portal 侧持久化 `restore_token` 做到只弹一次 |
| 分辨率随窗口变化 | 坐标漂移 | `monitor_epoch` + `DisplayConfig.Monitor` 信号订阅，变化即失效旧坐标 |
| 帧损坏驱动导致静止时拿不到新帧 | `screenshot` 可能挂起 | 截图走**短命管线**（实测 200–500ms 必出首帧）；实时画面才用常驻管线 |
| AT-SPI 树不全（Electron/GTK4/canvas 应用） | 编号模式失效 | 自动降级到网格模式，且**在返回文本里明确告知模型"本屏无元素表，请用网格"** |
| 中文/emoji 输入 | type 打不进去 | Linux 走剪贴板（`EnableClipboard` + Ctrl+V）；Windows 走 `KEYEVENTF_UNICODE`；两条路都失败时**明确报错** |
| 后端常驻崩溃 | 面板黑屏 | 自动重启 + 面板显示"重启中"，不静默 |
| **Windows 内核态注入被拦**（杀软 / 反作弊 / 安全软件） | 点击无效 | `diagnose` 里做一次"移动-回读"自检，把"注入被拦截"识别成一个明确状态而不是超时 |
| **Windows 多显示器混合 DPI** | 坐标偏 | 按屏分抓、各带 `scale`；`diagnose` 覆盖多屏；先只保证主屏正确，副屏明确标注"未校准" |
| **Windows 上没有我只测得了的部分** | 盲写代码 | `diagnose` 先行（见 §4 末尾），把调试变成一次自检报告 |
| **DSH 桌面端路由机制未知** | 实时画面送不出去 | 先做"静态截图 + 轮询"的最小可用路径；WS 作为增强，端上验证后再开 |
| 平台差异蔓延进内核 | 半年后变成两套代码 | 内核只依赖 §3.2 契约；契约变动需同时过两个后端的契约测试 |

### 已经定下来的

1. ~~控制真实桌面还是独立虚拟桌面~~ → **已定：控制真实桌面 + 暂停/接管 + 审批**。
   隔离模式作为后续可选配置（`RecordVirtual` / Xvfb），不进 v1。
2. **跨平台范围** → **已定：Linux 与 Windows 都要**，架构按"内核 + 双后端"设计（§3.1）。

3. **Windows 是最终主场，桌面端已装** → 排期已改为 Windows 优先（§4）。

### 还需要你拍板的

1. **审批粒度**：三档里"必须确认"那一档是否包含"登录/授权"？
   我倾向包含（它是权限变更），但这会让很多日常操作都要点一下。
2. **Windows 用 PowerShell 还是独立 .NET 助手**：
   PowerShell + 内联 C# 零安装（**推荐**）；但如果 `diagnose` 显示 UIA 枚举太慢，
   可能需要一个小的 .NET 可执行文件（多一步构建与分发）。等实测数字再定。
3. **要不要顺便做"只看不动"模式**：只给实时画面 + 编号点击，不做键盘/脚本，
   适合你只想"看着它指给你看"的场景。

---

## 6. 与本机 Codex 的对比（抄什么、不抄什么）

读实现之前，我以为 Codex 也是"截图 + xdotool"那一套。**读完之后发现完全不是**，
所以这一节的对比基于 §2.6 的实际代码与文档，而不是传闻。

| | Codex（ChatGPT 桌面端 CUA） | 本方案 |
|---|---|---|
| 接口形状 | JS REPL（`cua_repl.js`），`cua` 对象跨调用持久 | DSH 工具（单个 `computer` + `action`），每步绑定 `state_id` |
| 主观测 | **AX 文本树**，默认返回差分 | **同样**，额外可选"把编号画到截图上" |
| 作用域 | 按窗口 `getApp({windowId})` | **同样** |
| 定位 | 编号优先，坐标兜底 | **同样**，且禁止同时给两者（避免静默兜底） |
| 输入 | **后台**：不激活窗口、不移动指针 | **同样**；拿不到后台路径时回落真实指针，并回执 `via` 标注 |
| 元素动作 | `performSecondaryAction`（AX 动作） | **同样**（AT-SPI action / UIA pattern） |
| 树源标记 | Linux 区分 `at_spi` / `x11`（后者只读） | **同样**，并加 `uia` / `ax_fallback` |
| 差分 | 默认开，`disableDiffing` 取全量 | **同样** |
| **批处理** | **允许**，靠"索引失效会报错"兜底 | **允许，但每步过闸**：`state_id` + 编号有效性 + 新窗口检测 |
| **弹窗之后** | 索引可能恰好仍有效 → 继续点（用户遇到的正是这个） | **新增窗口/对话框即中止**，并报"已完成 N 步、第 N+1 步未执行" |
| 确认策略 | 四级分类（移交 / 必须确认 / 预授权可跳过 / 无需确认） | 简化为三档（自动 / 告知 / **必须确认**），CAPTCHA 一律移交 |
| 平台实现 | Windows/macOS/Linux，驱动闭源（`sky_*` 二进制） | 自有双后端：Linux（mutter + AT-SPI）／Windows（pwsh + C# + UIA） |
| 可见性 | 悬浮条「ChatGPT is using your computer」+ Esc 取消 | **同源实时画面 + 动作叠加层 + 时间线** |

**一句话结论**：精度上我们不是追赶，而是**复现已验证的做法**（AX 优先、按窗口、编号优先、后台输入）；
真正的增量是两点——

1. **状态纪元**把"脚本跑到一半弹窗"从**静默误操作**变成**显式失败并报步数**；
2. **可视化**让"它在干什么"从悬浮条变成可回看的过程。

这两点恰好就是你说的两个痛点。

---

## 附录 A：实测脚本

| 脚本 | 验证内容 |
|---|---|
| `research/probes/introspect.py` | 两个 mutter 接口的方法签名 |
| `research/probes/capture3.py` | ScreenCast → PipeWire → PNG 全链路 |
| `research/probes/motion.py` | 绝对定位 + 落点测量（0.0 px 误差） |
| `research/probes/click.py` | 点击生效（前后截图对比） |
| `research/probes/keyboard.py` | 键盘注入（Super 打开概览 / Esc 复原） |
| `research/probes/a11y.py` | AT-SPI 树遍历与屏幕坐标 |
| `research/probes/a11y_action.py` | 枚举带动作的 AT-SPI 节点（哪些能"按编号点"） |
| `research/probes/a11y_click.py` | **纯无障碍动作操作计算器**：7+8=15，0.1–0.2 ms/次，不碰指针 |
| `research/probes/damage.py` | 帧的损坏驱动特性 |
| `research/probes/fps.py` / `cadence.py` | 帧率与管线协商（记录了两次失败尝试） |

## 附录 B：证据截图

| 文件 | 内容 |
|---|---|
| `research/evidence/frame.png` | 首次成功抓屏（1276×796） |
| `research/evidence/cursor_*.png` | 三次定位的落点（坐标即文件名） |
| `research/evidence/click_0_before.png` / `click_1_after.png` | 点击前后的真实变化 |
| `research/evidence/kbd_1_overview.png` | 键盘注入打开 GNOME 概览 |
| `research/evidence/after_tests.png` | 全部实测结束后桌面已复原（与基线仅差时钟与光标） |

## 附录 C：Codex 实现的关键文件（本机只读参考）

| 路径 | 内容 |
|---|---|
| `/usr/lib/chatgpt/resources/cua_node/lib/node_modules/@oai/cua/docs/tinysky-alt-core-cua-repl-windows.md` | Windows 侧完整 API 契约 |
| `.../docs/tinysky-alt-core-cua-repl-linux.md` | Linux 侧（含"不激活窗口、不移动指针"的说明） |
| `.../docs/tinysky-alt-confirmations.md` | 确认策略四级分类 |
| `.../docs/tinysky-alt-windows-background.md` / `-foreground.md` | Windows 前后台输入差异 |
| `.../lib/node_modules/@oai/cua-repl/instructions/<platform>/*.md` | 真正发给模型的指令 |
| `.../lib/node_modules/@oai/sky/bin/linux/sky_linux_x64` | 平台驱动（闭源，仅供了解能力边界） |

## 附录 D：参考

- Anthropic computer-use 参考实现（坐标缩放、`target_image_size()` 二分、2s settle）
- OpenAI computer use 文档（1440×900 建议、`pending_safety_checks`）
- Set-of-Mark (arXiv 2310.11441)、OmniParser (arXiv 2408.00203)
- Grid/Mark-Grid scaffold (arXiv 2509.11548)：11.72% → 95.20%
- ScreenSeekeR / ScreenSpot-Pro (arXiv 2504.07981)：18.9% → 48.1%
- xdg-desktop-portal RemoteDesktop / ScreenCast 文档
- mutter `meta-dbus-remote-desktop.c` / `meta-screen-cast-session.c` 行为

---

## 9. Windows 当前执行计划（2026-12-03 更新）

按以下顺序收尾；**视觉兜底放到最后**，不阻塞前面。

1. **审批 E2E** ✅：`ask` 闸已跑通；Delete Account 被用户拒绝，探针 `deletes` 保持 0。
2. **用户接管** ✅：低层鼠标/键盘钩子已接入；真实输入（忽略注入标志）→ `overlay/stop` → 取消当前 turn 并暂停后续调用；浮层日志已确认钩子安装。
3. **`launch` / `perform_action`** ✅：`launch` 实测启动 Notepad；`perform_action` 实测 Notepad「文件」菜单 `via=uia_invoke` 打开菜单，`Delete Account` 的 perform 被审批拒绝。
4. **多屏/混合 DPI/PowerShell 7 回归；打包安装**（不再依赖 link）。
5. **边界**：树哈希易变文本归一化 ✅（内存/时间/百分比等；同一 state_id 点击已实测）、4 处 `OVERLAY_*` 文案 ✅；多 agent turn 归属过滤 ✅、overlay 配置（6s/任务栏/托盘）✅。
6. **最后：视觉兜底**（D19）——只在 AX 不足时触发；截图 + 编号网格 + 图片内容块；模型选格子/坐标；`click x/y` 绑定 state_id；敏感窗口走审批；文本型应用加 OCR；`zoom` 局部放大；Web DOM 另做后端。