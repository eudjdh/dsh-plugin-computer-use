# Computer use (Windows)

Gives DSH a `computer` tool that can observe and operate the Windows desktop:
read a window as a numbered accessibility tree, act on an element by its number,
and get a fresh tree plus a diff after every action.

The Web client shows each call as a compact operation row (cursor icon, action
label, result chips) that expands into the model-facing text and inline
screenshots. On the desktop, a non-activating overlay marks the target window
and element, glides a virtual pointer to the target, and draws a click ripple
or drag path while the action runs.

## What makes it different

Most desktop automation lets the model emit a batch of coordinates and hopes
each one lands. Two things here prevent that from going wrong quietly:

- **Element numbers instead of coordinates.** Coordinates misfire silently;
  a stale element number fails loudly.
- **A state epoch.** Every observation returns a `state_id`, and every action
  binds to one. If the UI changed since that observation the action is refused
  before any input is injected — `STALE_STATE` for a changed tree,
  `NEW_WINDOW` when a dialog appeared — and the error reports how many steps
  already completed.

That turns "the script ran halfway and then a popup ate the rest" into an
explicit stop at the right step. Background element actions prefer
`InvokePattern` / `accDoDefaultAction` (via `uia_invoke` / `msaa`) and fall back
to a real pointer click (`via=pointer`) only when no background path exists.

## Requirements

- Windows 10 or 11.
- Windows PowerShell 5.1 (built in) and its .NET Framework 4.x compiler; the
  backend compiles its helpers on first use. No download, no build step.
- DSH `^0.3.0-rc.2`.

## Install

From a GitHub checkout or tarball:

```
dsh plugin --profile <profile> add https://github.com/eudjdh/dsh-plugin-computer-use
```

or install a local directory from Plugins → Add plugin. The tool is registered
as `computer` and the skill as `computer-use-windows`.

## Use

1. `windows` — list open windows, pick one.
2. `observe` — get `state_id` and the numbered tree
   (`[3] button "Save" @(120,240) 80x26`).
3. `click(element=3, state_id=...)`, `type(...)`, `key(...)`.
4. Read the returned tree and diff; the next action needs the new `state_id`.
5. `screenshot(element=3)` crops to that element and returns the image inline
   (when the attachments service is available); `region` and `scale` still work.

## Configuration

The settings form on the Plugins page (or the row's `config`, for example under
`include:computer-use-windows` in the profile's `cordis.patch.yml`) accepts:
volatile fields apply live; ordinary config still works for headless profiles.

| Field | Default | Meaning |
| --- | --- | --- |
| `inlineScreenshots` | `true` | Attach screenshot results as image blocks; `false` returns only the PNG path. |
| `animations` | `true` | Desktop overlay pointer glide, ripple and pulsing; `false` keeps a static window/target highlight. |
| `restoreForeground` | `true` | Try to restore the previous foreground window after `type` switches it. |
| `receiptSeconds` | `6` | Seconds the completion receipt stays on the desktop. |
| `taskbarBadge` | `true` | Show taskbar progress badge while acting. |
| `trayFallback` | `true` | Keep a tray icon/receipt when the card is hidden. |

### Application permissions

The page also lists observed applications (by process name, e.g. `chrome`,
`code`, `notepad`) with three choices per app:

- **询问** (default): keep the action-level approval rules below;
- **允许**: trust the app and skip ordinary action approvals inside it (`launch`
  still asks);
- **拒绝**: hide it from `windows` and reject `observe`, screenshots, and input
  with `APP_DENIED`.

Only non-default choices are stored, at
`$DSH_HOME/storages/computer-use-windows/app-permissions.json`.

## Live preview and activity

- **Session panel**: open the Session panel (the first button in the session
  header). After this session observed a window, a "电脑操作预览" section
  refreshes about every 1.5 s with the window picture, title, and last action;
  a "电脑操作" activity row shows the active window and state.
- **Floating preview**: a 280 px pinned thumbnail in the frame's bottom-right
  corner appears while computer use is recent (hidden after ~60 s idle), fed by
  `/dsh-computer-use/live` and `/dsh-computer-use/live/preview`.
- Screenshots are requested only while a view is open and never enter the model
  context; preview addresses use the unguessable session id as their capability.

## Safety

Destructive or sensitive actions (submit, delete, pay, log in, install, upload),
`launch`, coordinate clicks, password fields and submit/save key shortcuts ask
through DSH's approval pipeline before input is injected. CAPTCHAs still need
the user. While an action is executing, physical button presses, wheel events,
key presses, or the overlay 「停止」 button pause computer use; waiting for
approval or thinking does not, so clicking an approval dialog never cancels the
action. Sending a new message resumes it and requires a fresh observation before
the next action.

The plugin runs with your user's privileges and can drive any window your
session can reach. Treat it as equivalent to handing someone your keyboard.

## Limits

- Windows only. The Linux/GNOME design notes in `docs/PLAN.md` are research,
  not implementation.
- Live preview is polling thumbnails (~1.5 s) in the Session panel plus a
  bottom-right floating preview, not a 15 fps GPU-texture float like the
  built-in Computer Use app-cast.
- Application permissions are keyed by process name (not per window) and there
  is no first-use automatic authorization prompt.
- Real input is blocked inside DSH's low-integrity pwsh sandbox; the plugin must
  run at normal integrity (a `diagnose` action and `diagnose.cmd` report which
  capabilities are available).

## License

MIT.
