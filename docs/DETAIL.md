# Computer use (Windows)

Gives DSH a `computer` tool that can observe and operate the Windows desktop:
read a window as a numbered accessibility tree, act on an element by its number,
and get a fresh tree plus a diff after every action.

Element actions prefer background accessibility actions
(`InvokePattern` / `accDoDefaultAction`), so a click usually does not move the
pointer or steal focus. Real pointer input is used only when no background path
exists, and the result says which one ran.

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
explicit stop at the right step.

## Requirements

- Windows 10 or 11.
- Windows PowerShell 5.1 (built in) and its .NET Framework 4.x compiler; the
  backend compiles its helpers on first use. No download, no build step.
- DSH 0.2.1 or newer.

## Install

From a GitHub checkout or tarball:

```
dsh plugin --profile <profile> add https://github.com/eudjdh/dsh-plugin-computer-use
```

or point at a downloaded release tarball. The tool is registered as `computer`
and the skill as `computer-use-windows`; open a new session afterwards.

## Use

1. `windows` — list open windows, pick one.
2. `observe` — get `state_id` and the numbered tree
   (`[3] button "Save" @(120,240) 80x26`).
3. `click(element=3, state_id=...)`, `type(...)`, `key(...)`.
4. Read the returned tree and diff; the next action needs the new `state_id`.

## Safety

There is no approval UI in this version. Destructive or sensitive actions
(submit, delete, pay, log in, install, upload) and CAPTCHAs are left to the
tool description, the skill discipline, and DSH's own approval pipeline —
confirm important operations yourself.

The plugin runs with your user's privileges and can drive any window your
session can reach. Treat it as equivalent to handing someone your keyboard.

## Limits

- Windows only. The Linux/GNOME design notes in `docs/PLAN.md` are research,
  not implementation.
- Screenshots are saved to a file and returned as a path.
- No live view or action overlay yet.
- Real input is blocked inside DSH's low-integrity pwsh sandbox; the plugin must
  run at normal integrity (a `diagnose` action and `diagnose.cmd` report which
  capabilities are available).

## License

MIT.
