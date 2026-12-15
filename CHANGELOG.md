# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Per-application permissions on the Plugins configuration page: every observed
  application (`processName`) can be set to 询问 / 允许 / 拒绝. 允许 skips the
  action-level approval rules for that app, 拒绝 hides it from `windows` and
  blocks observe/screenshot/input with `APP_DENIED`. Choices persist under
  `DSH_HOME/storages/computer-use-windows/app-permissions.json`.
- Session panel activity entry registered through `sessionPanelActivities`
  (`id: computer-use-windows`, order 420) showing the active window and last
  action with a 2 s poll.
- Floating live preview in the frame overlay (`shell.overlay` id
  `computer-use-live`): a 280 px pinned thumbnail in the bottom-right corner
  while recent computer use exists, fed by `/dsh-computer-use/live` and
  `/dsh-computer-use/live/preview`.
- Live preview in the Session panel: a `电脑操作预览` section polls the
  session's observed window every ~1.5 s (title, last action, half-scale
  screenshot) while the panel is open. Served by two anonymous routes keyed by
  the unguessable session id: `/dsh-computer-use/preview/<id>` and
  `/dsh-computer-use/status/<id>`.
- Settings form on the Plugins page: the plugin exports a volatile Config schema
  (`inlineScreenshots`, `animations`, `restoreForeground`, `receiptSeconds`,
  `taskbarBadge`, `trayFallback`); toggling a field applies live.
- Approval requests now say why the action needs confirmation (launch, password,
  coordinates, submit/save shortcuts, unidentified input, sensitive name/title).
- Compact Web client row for the `computer` tool: cursor icon, action label,
  result status, `via` / `state_id` chips, expandable result text and inline
  screenshots, registered through the keyed `tool.call.toolview` slot.
- Replay-safe `output.presentationMeta` plus `presentCall` / `presentResult`
  generic card intents.
- Desktop overlay: target-window frame, virtual pointer glide, click ripple and
  drag path; `animations: false` keeps a static highlight.
- `screenshot(element=N)` crops to the observed element; screenshot results are
  attached as inline images by default (`inlineScreenshots: false` restores the
  path-only behavior).

### Fixed

- The desktop user-takeover hook is armed only while an action is actually
  executing. Clicking an approval dialog (or anything else) while the agent is
  thinking no longer cancels the current turn.
- Passive mouse movement leaves the turn running. Physical button presses, wheel
  events, key presses, and the overlay stop button still pause desktop input.
- The backend checks cancellation and pointer targeting before sending input.
  Resuming in the same session requires a fresh observation.
- Approval receipts close on approval, denial, or turn end. Closing a target
  window reports the action separately from the follow-up observation, and
  activation verifies the actual foreground window.
- Support DSH 0.3.0-rc.2: widen `engines.dsh` to `^0.3.0-rc.2`. The host
  surfaces the plugin uses (`tools.register`, `tools/pre-execute` ask decisions,
  `tools/result`, `session/event`, `skills.register`, `attachments.saveImage`)
  are unchanged in this release.
- Writes require a current state_id. Drag, wait, and zoom have explicit contracts.
  Window discovery includes untitled dialogs, element identities are checked
  during injection, and screenshots are retained per session with cleanup.

## [0.1.0] — 2026-12-03

First release. Windows-only.

### Added

- `computer` tool for DSH: one state-guarded entry point covering
  `windows` / `activate` / `observe` / `screenshot` / `click` / `double_click` /
  `right_click` / `move` / `drag` / `scroll` / `type` / `key` / `set_value` /
  `wait` / `zoom` / `diagnose` / `launch`.
- Numbered accessibility observation: UIA tree rendered as
  `[N] role "name" @(x,y) wxh`, with diff against the previous observation and a
  `tree_source` marker (`uia` / `msaa` / `mixed`).
- **State epoch**: every observation returns a `state_id`; actions bind to it.
  Stale ids fail with `STALE_STATE`, a new top-level window fails with
  `NEW_WINDOW`, and both report how many steps already completed.
- Background element actions: `InvokePattern` / `accDoDefaultAction` clicks that
  do not move the pointer or steal focus, falling back to real pointer input
  only when no background path exists (`via` reports which one ran).
- UIA **and** MSAA channels — WinForms controls expose no UIA patterns, so the
  MSAA fallback is required for them.
- Resident PowerShell backend (`backend/backend.ps1`, JSON-Line over stdio,
  Per-Monitor-V2 DPI aware) with inlined `helper.cs` (P/Invoke) and
  `overlay.cs` (desktop presence overlay).
- Chinese and emoji input through `SendInput(KEYEVENTF_UNICODE)`, with read-back
  verification.
- Embedded skill `computer-use-windows` describing the observe → act →
  re-observe discipline.
- `diagnose.ps1` / `diagnose.cmd`: standalone self-check for displays and DPI,
  cursor landing accuracy, click delivery, UIA/MSAA availability, Unicode input
  and UIPI — no plugin install required.
- Core unit tests (`node --test test/core.test.js`) and Windows end-to-end tests
  against a real probe window.

### Known limitations

- No approval UI and no live view yet; destructive actions rely on the tool
  description, the skill discipline, and DSH's own approval pipeline.
- Screenshots are written to a file and returned as a path, not as an inline
  image block.
- Windows only. The Linux/GNOME research in `docs/PLAN.md` is not implemented.
- Requires Windows PowerShell 5.1 and the .NET Framework 4.x compiler
  (`csc.exe`) that ships with it; the backend compiles its helpers on first use.
- `SetCursorPos` / `SendInput` and cross-process UIA are blocked inside DSH's
  low-integrity pwsh sandbox; real input requires running the plugin at normal
  integrity.

[Unreleased]: https://github.com/eudjdh/dsh-plugin-computer-use/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/eudjdh/dsh-plugin-computer-use/releases/tag/v0.1.0
