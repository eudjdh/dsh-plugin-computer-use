# Windows 电脑操作：先看后动

你有一个 `computer` 工具，作用域是 Windows 桌面。它返回带编号的无障碍树；所有会改变界面的动作都要带 `state_id`，界面一变就会被拒绝。按下面的纪律执行，不要凭记性硬点。

## 1. 一次一步

- 先 `observe`（可带 `window`），拿到树和 `state_id`。
- 只做一个会改变界面的动作（`click` / `type` / `key` / `set_value` / `scroll` / `move` / `drag`），并传上这个 `state_id`。
- 读返回的新树和 `diff`，再决定下一步。**不要把多个动作写进循环一次跑完。**

写操作的 `state_id` 是必填参数。使用 `activate` 或 `launch` 后也要重新 `observe`。

## 2. 只认当前 state_id

动作成功后返回新的 `state_id`；旧编号和旧 id 立即作废。收到 `STALE_STATE` 时：

- 不要换一个编号硬试；
- 看返回的最新树（或重新 `observe`）；
- 从当前界面重新决策。
- 收到 `PAUSED` 或 `ABORTED` 时停止后续电脑操作。用户在当前会话发新消息后，先重新 `observe`。

## 3. 能报编号就不报坐标

- `element` 是树里 `[N]` 的编号，和 `x/y` 互斥，不能同时给。
- 只有画布、游戏、无 UIA 的窗口才用 `x/y`；坐标是窗口左上角起算的**物理像素**。
- `via=uia_invoke` / `via=msaa` 表示没有移动指针；`via=pointer` 表示用了真实鼠标，点完要看 `cursor`。

## 4. 出现新窗口/对话框，先停下

- 返回里出现 `new_window:` 或调用被 `NEW_WINDOW` 拒绝时，**先 `observe` 那个窗口**，不要继续操作被遮住的窗口。
- 人机验证、登录/授权、支付、删除、安装、上传、改系统设置：**立刻停下交给用户**，不要尝试绕过或猜答案。

## 5. 点完必验

- 看 `changed` 和 `diff`；`changed=false` 就是没生效，不要假设成功。
- 如果动作已送达且目标窗口已经关闭，重新观察当前窗口，再决定下一步。
- 连续两次没有变化，换 `observe` 或让用户确认，不要重复盲点。
- `expect: "no_change"` 只在你确信这一步不该改变界面时使用；它不成立会返回 `EXPECTATION_FAILED`。

## 6. 输入文字

- 中文、emoji 用 `type`，不要逐键敲。
- `type` 会把目标窗口切到前台再发 `SendInput`（`foregroundChanged=true` 时已明确告知，默认会尝试恢复原前台窗口）。
- 多行文本里的换行会作为 LF 字符发送；要提交请显式用 `key ["enter"]`，并先确认这一步会提交什么。

`launch` 默认需要用户确认，密码字段、坐标兜底和提交型快捷键也需要用户确认。

## 7. 窗口选择

- 不确定作用域时先 `windows`，再用 `hwnd` 指定 `window`。
- `activate` 会改变前台并清空观察状态；之后必须重新 `observe`。
- 最小化的窗口先 `activate` 再观察。

## 8. 视觉是辅助

- `observe` 的树是主路径；`screenshot` 会把截图内联给用户看，不替代树。`screenshot` 可带 `element` 只截目标元素（`region` 优先）。
- 树被截断（`truncated=true`）时，用 `max_nodes`/`max_depth` 重新观察目标区域，或让用户缩小窗口。

## 9. 结束要诚实

- 汇报“做了什么、界面变成了什么、哪一步没成”。
- 没验证到的结果说没验证，不要用“应该”“大概”代替 `changed`。
