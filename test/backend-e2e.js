/**
 * End-to-end backend test: drives a real WinForms probe window.
 *
 * Requires normal integrity (not the DSH Low-integrity sandbox): UIA and input
 * across processes are blocked there. Run with the Electron Node runtime and
 * --danger-full-access.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BackendClient } from '../src/backend/client.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const backendPath = join(root, 'backend', 'backend.ps1')
const fixturePath = join(root, 'test', 'fixtures', 'probe-window.ps1')
const outDir = join(tmpdir(), `dsh-cu-e2e-${Date.now()}`)
mkdirSync(outDir, { recursive: true })
const stateFile = join(outDir, 'state.json')

const powershell = `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
const fixture = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fixturePath, '-OutDir', outDir], {
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
})
fixture.stderr.setEncoding('utf8')
fixture.stderr.on('data', (chunk) => console.error('[fixture]', chunk.trim()))

const client = new BackendClient({ scriptPath: backendPath, cwd: root })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function readState() {
  try { return JSON.parse(readFileSync(stateFile, 'utf8')) } catch { return null }
}

async function waitForWindow(title, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await client.request('windows')
    const found = result.windows.find((window) => window.title === title)
    if (found) return found
    await sleep(200)
  }
  throw new Error(`window not found: ${title}`)
}

try {
  const describe = await client.request('describe')
  console.log('describe:', describe.platform, describe.dpiAwareness, describe.integrity, describe.displays.length, 'display(s)')
  assert.equal(describe.platform, 'windows')
  assert.equal(describe.dpiAwareness, 'per-monitor-v2')

  const probe = await waitForWindow('DSH CU Probe')
  console.log('probe window:', probe.id, probe.bounds.join(','))

  let ax = await client.request('ax', { windowId: probe.id, maxNodes: 800, maxDepth: 30, includeOffscreen: false })
  console.log('observe:', ax.count, 'nodes', ax.elapsedMs, 'ms')
  assert.ok(ax.count > 3, 'probe tree should contain controls')

  const button = ax.nodes.find((node) => node.name === 'Click Me')
  const textbox = ax.nodes.find((node) => String(node.className).includes('EDIT'))
  const dialogButton = ax.nodes.find((node) => node.name === 'Open Dialog')
  assert.ok(button, 'Click Me button must be in the tree')
  assert.ok(textbox, 'textbox must be in the tree')
  assert.ok(dialogButton, 'Open Dialog button must be in the tree')
  console.log('controls:', { button: button.index, textbox: textbox.index, dialog: dialogButton.index })

  const knownWindows = ax.windows.map((window) => window.id)
  const limits = { maxNodes: ax.maxNodes, maxDepth: ax.maxDepth, includeOffscreen: ax.includeOffscreen }

  // 1. Invoke the WinForms button through MSAA/UIA, then verify the changed label.
  const click = await client.request('input', {
    windowId: probe.id,
    treeHash: ax.treeHash,
    knownWindowIds: knownWindows,
    ...limits,
    elementIndex: button.index,
    elementRole: button.role,
    event: { type: 'invoke' },
  })
  assert.equal(click.ok, true, JSON.stringify(click))
  console.log('invoke via:', click.via, 'changedNodes:', click.after.count)
  assert.notEqual(click.after.treeHash, ax.treeHash, 'tree should change after click')
  await sleep(300)
  const afterClick = readState()
  assert.equal(afterClick.clicks, 1, 'fixture should record one click')

  // 2. Reusing the old observation must be rejected without injecting input.
  const stale = await client.request('input', {
    windowId: probe.id,
    treeHash: ax.treeHash,
    knownWindowIds: knownWindows,
    ...limits,
    elementIndex: button.index,
    elementRole: button.role,
    event: { type: 'invoke' },
  })
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'STALE_STATE')
  assert.ok(stale.latest, 'stale rejection must carry the fresh tree')
  console.log('stale rejected, latest nodes:', stale.latest.count)

  // 3. Click the textbox (pointer fallback), then type Chinese + emoji.
  ax = await client.request('ax', { windowId: probe.id, ...limits })
  const textboxNow = ax.nodes.find((node) => String(node.className).includes('EDIT'))
  const focus = await client.request('input', {
    windowId: probe.id,
    treeHash: ax.treeHash,
    knownWindowIds: ax.windows.map((window) => window.id),
    ...limits,
    elementIndex: textboxNow.index,
    elementRole: textboxNow.role,
    event: { type: 'click' },
  })
  assert.equal(focus.ok, true, JSON.stringify(focus))
  console.log('focus textbox via:', focus.via)

  const typed = await client.request('input', {
    windowId: probe.id,
    treeHash: focus.after.treeHash,
    knownWindowIds: focus.after.windows.map((window) => window.id),
    ...limits,
    elementIndex: textboxNow.index,
    elementRole: textboxNow.role,
    event: { type: 'type', text: '中文输入 ✓ 😀 abc' },
  })
  assert.equal(typed.ok, true, JSON.stringify(typed))
  await sleep(300)
  const afterType = readState()
  assert.equal(afterType.text, '中文输入 ✓ 😀 abc', 'fixture textbox should contain typed text')
  console.log('type ok, foregroundChanged:', typed.foregroundChanged, 'text:', afterType.text)

  // 4. Opening a second top-level window is detected before the next injection.
  ax = await client.request('ax', { windowId: probe.id, ...limits })
  const dialogButtonNow = ax.nodes.find((node) => node.name === 'Open Dialog')
  const opened = await client.request('input', {
    windowId: probe.id,
    treeHash: ax.treeHash,
    knownWindowIds: ax.windows.map((window) => window.id),
    ...limits,
    elementIndex: dialogButtonNow.index,
    elementRole: dialogButtonNow.role,
    event: { type: 'invoke' },
  })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  const dialog = opened.after.windows.find((window) => window.ownerHwnd === probe.id && window.isDialog && !window.title)
  assert.ok(dialog, 'dialog window should be visible after opening')
  console.log('dialog opened:', dialog.id)

  const guarded = await client.request('input', {
    windowId: probe.id,
    treeHash: opened.after.treeHash,
    knownWindowIds: ax.windows.map((window) => window.id),
    ...limits,
    elementIndex: dialogButtonNow.index,
    elementRole: dialogButtonNow.role,
    event: { type: 'invoke' },
  })
  assert.equal(guarded.ok, false)
  assert.equal(guarded.code, 'NEW_WINDOW')
  console.log('new-window guard:', guarded.code, guarded.window.title)

  console.log('BACKEND E2E PASS')
} catch (error) {
  console.error('BACKEND E2E FAIL', error)
  process.exitCode = 1
} finally {
  await client.dispose()
  fixture.kill()
}
