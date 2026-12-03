# Tests

Requires the Electron Node runtime used by DSH. From a normal PowerShell window:

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
$node = $env:DSH_NODE_EXECUTABLE   # e.g. D:\dsh\DeepSeek Harness.exe
```

## Core (no desktop access)

```powershell
& $node --test test/core.test.js
```

Covers per-agent state ids, the three action guards, multiset diffing, and the
model-facing text format.

## Backend E2E (real probe window)

```powershell
& $node test/backend-e2e.js
```

Starts `test/fixtures/probe-window.ps1`, then drives the resident backend:
MSAA button click, stale tree hash rejection, Chinese + emoji typing, and the
new-window guard. The fixture is killed at the end.

## Service E2E (state epoch around the backend)

```powershell
& $node test/service-e2e.js
```

Exercises the host service: `state_id` lifecycle, `blockedWindows` until the
dialog is observed, `observe` unblocking, `diagnose`, and `screenshot`.

Both E2E scripts open a small topmost probe window and inject input into it
only. They need normal integrity; the DSH Low-integrity sandbox blocks
`spawn` with pipes and cross-process UIA. Do not run them while you need the
mouse.
