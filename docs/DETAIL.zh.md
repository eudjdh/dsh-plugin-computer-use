# 电脑操作（Windows）

给 DSH 一个 `computer` 工具：把窗口读成**带编号的无障碍树**，按编号操作元素，
每次动作后返回新的树和差分。

在 Web 对话里，每次调用显示为一条紧凑的操作行（光标图标、动作名、结果标签），
展开后是模型看到的完整文本和**默认内联的截图**。桌面上另有一条不抢焦点的叠加层：
框住目标窗口与元素，把虚拟指针滑到目标，点击时显示涟漪，拖拽时显示虚线路径，
全程用状态卡显示步骤与停止按钮。

## 与众不同之处

多数桌面自动化让模型一次吐出一串坐标，然后祈祷每一下都点中。
这里用两条机制阻止它"安静地错下去"：

- **用编号，不用坐标**。坐标点偏是静默的；编号失效会显式报错。
- **状态纪元**。每次观察返回 `state_id`，每个动作绑定一个。若界面在那次观察之后
  发生了变化，动作会在**注入输入之前**被拒绝——树变了报 `STALE_STATE`，
  出现新窗口报 `NEW_WINDOW`——并且告诉你已经完成了多少步。

元素点击优先走后台无障碍动作（`InvokePattern` / `accDoDefaultAction`，
`via=uia_invoke` / `via=msaa`），通常**不移动指针、不抢焦点**；只有确实没有
后台路径时才回落到真实鼠标输入（`via=pointer`）。

## 环境要求

- Windows 10 / 11。
- Windows PowerShell 5.1（系统自带）及其 .NET Framework 4.x 编译器；
  后端首次使用时自行编译辅助代码。无需下载、无需构建。
- DSH `^0.3.0-rc.2`。

## 安装

从 GitHub 仓库或 tarball 安装：

```
dsh plugin --profile <profile> add https://github.com/eudjdh/dsh-plugin-computer-use
```

或在 Plugins → Add plugin 选择本地目录。工具名 `computer`，技能名 `computer-use-windows`。

## 使用

1. `windows` —— 列出窗口，选一个；
2. `observe` —— 拿到 `state_id` 与编号树（`[3] button "保存" @(120,240) 80x26`）；
3. `click(element=3, state_id=...)` / `type(...)` / `key(...)`；
4. 读回新的树与差分；下一个动作要用新的 `state_id`；
5. `screenshot(element=3)` 会裁到该元素并内联返回图片（attachments 服务可用时）；
   `region` 与 `scale` 仍然有效。

## 实时预览与活动

- **会话面板**：打开会话面板（会话标题栏的第一个按钮）后，如果本会话用 `computer` 观察过窗口，
  会出现「电脑操作预览」分栏，约 1.5 秒刷新窗口画面、窗口标题和最近动作；另有一条
  「电脑操作」活动条目显示当前窗口和状态。
- **桌面浮窗预览**：同一时间在 DSH 窗口右下角显示一个 280px 的置顶缩略图（仅在有电脑操作时出现，
  闲置约 1 分钟后隐藏），数据来自 `/dsh-computer-use/live` 与 `/dsh-computer-use/live/preview`。
- 只有视图打开/激活时才截图，不进入模型上下文；预览地址以随机会话 id 作为访问凭证。

## 配置

插件行的 `config` 也可以在 **Plugins → 电脑操作（Windows）** 的配置表单里修改
（字段即时生效）。也可直接写 profile 的 `cordis.patch.yml` 中 `include:computer-use-windows` 下：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `inlineScreenshots` | `true` | 截图作为图片块内联返回；`false` 只返回 PNG 路径。 |
| `animations` | `true` | 桌面叠加层的虚拟指针滑行、点击涟漪与脉动；`false` 只保留静态窗口/目标高亮。 |
| `restoreForeground` | `true` | `type` 切前台后尝试恢复原前台窗口。 |
| `receiptSeconds` | `6` | 桌面完成回执保留秒数。 |
| `taskbarBadge` | `true` | 执行时显示任务栏徽标。 |
| `trayFallback` | `true` | 卡片隐藏时保留托盘回执。 |

### 应用权限

配置页下方列出见过的应用（按进程名，如 `chrome`、`code`、`notepad`），每个应用可设为：

- **询问**（默认）：沿用下面的动作级审批规则；
- **允许**：信任该应用，跳过该应用内普通动作的审批（`launch` 仍需确认）；
- **拒绝**：该应用从 `windows` 列表中隐藏，`observe`、截图和输入都会返回 `APP_DENIED`。

权限只保存非默认值，文件位于 `$DSH_HOME/storages/computer-use-windows/app-permissions.json`。

## 安全

危险或敏感动作（提交、删除、支付、登录、安装、上传）、`launch`、坐标点击、
密码字段以及提交/保存类快捷键都会在注入输入前通过 DSH 的审批管线询问用户；
电脑操作**执行期间**按下鼠标按钮、滚动滚轮或按下键盘会暂停电脑操作（等待确认和分析时不会，所以点击审批卡片不会中断动作）。在当前会话发送新消息可恢复，并需要先重新 `observe`。

插件以你的用户权限运行，能操作你所在会话能触达的任何窗口。
可以把它理解为"把键盘交给别人"。

## 限制

- 仅支持 Windows。`docs/PLAN.md` 里的 Linux/GNOME 设计只是调研，未实现。
- 实时预览是会话面板里的轮询缩略图 + 右下角浮窗（约 1.5 秒刷新），不是内置 CUA
  那种 GPU 共享纹理的 15fps 独立浮窗。
- 应用权限以进程名为键，不区分同一进程的不同窗口，也没有首次访问时的自动授权询问。
- DSH 的低完整性 pwsh 沙箱会拦截真实输入；插件需在普通完整性下运行
  （`diagnose` 动作与 `diagnose.cmd` 会报告实际可用的能力）。

## 许可证

MIT。
