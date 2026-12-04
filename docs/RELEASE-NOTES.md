# v0.1.0 — Windows computer use for DSH

First release. Windows 10/11 only.

## What it does

Adds a `computer` tool to DSH that reads a window as a **numbered accessibility
tree** and acts on elements by number. Every action is guarded by a **state
epoch**, so a UI change between observation and action stops the action instead
of misfiring.

```
windows                          # list open windows
observe { window: 123 }          # → state_id + [3] button "Save" @(120,240) 80x26
click { element: 3, state_id }   # background click, no pointer movement
```

## Highlights

- **Numbered observation, not coordinates.** A stale element number fails
  loudly; a coordinate misfires silently.
- **State epoch.** `STALE_STATE` when the tree changed, `NEW_WINDOW` when a
  dialog appeared — and the error reports how many steps already completed.
- **Background input.** Clicks go through `InvokePattern` / `accDoDefaultAction`
  and do not move the pointer or steal focus. `via` in the result says which
  path ran; real pointer input is only a fallback.
- **UIA + MSAA.** WinForms controls expose no UIA patterns, so an MSAA channel is
  required for them.
- **Chinese and emoji** through `SendInput(KEYEVENTF_UNICODE)`, verified by
  read-back.
- **Resident PowerShell backend**, Per-Monitor-V2 DPI aware, compiled on first
  use from the .NET Framework that ships with Windows — no download, no build
  step, no dependencies.

## Measured on Windows 11 26200 / 2560×1440 @125%

| | |
|---|---|
| Cursor landing error | **0 px** (5/5 points) |
| Foreground UIA tree | ~110 nodes / 45 ms |
| Chrome/Electron tree | 76 nodes / 184 ms |
| MSAA background click | works, pointer unmoved |
| Unicode round-trip | `中文输入 ✓ 😀 DSH` exact |

## Install

```
dsh plugin --profile <profile> add https://github.com/eudjdh/dsh-plugin-computer-use
```

The tool registers as `computer`, the skill as `computer-use-windows`. Open a new
session afterwards.

## Known limitations

- **No approval UI yet.** Destructive or sensitive actions (submit, delete, pay,
  log in, install, upload) and CAPTCHAs rely on the tool description, the skill
  discipline and DSH's own approval pipeline — confirm important operations
  yourself.
- No live view or action overlay yet.
- Screenshots are saved to a file and returned as a path.
- Real input is blocked inside DSH's low-integrity pwsh sandbox; run the plugin
  at normal integrity. `diagnose.cmd` reports which capabilities are available.
- Linux/GNOME is research only (`docs/PLAN.md`), not implemented.

## Not on npm

The name `dsh-computer-use-windows` is already taken on the public registry by an
unrelated project, so this is distributed as a GitHub release only.

**Full changelog:** [CHANGELOG.md](https://github.com/eudjdh/dsh-plugin-computer-use/blob/main/CHANGELOG.md)
