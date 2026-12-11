/**
 * End-to-end service test: host state epoch around the real backend and probe.
 * Requires normal integrity.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ComputerUseService } from '../src/service.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const backendPath = join(root, 'backend', 'backend.ps1')
const fixturePath = join(root, 'test', 'fixtures', 'probe-window.ps1')
const outDir = join(tmpdir(), `dsh-cu-service-${Date.now()}`)
mkdirSync(outDir, { recursive: true })
const stateFile = join(outDir, 'state.json')
const powershell = `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
const fixture = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fixturePath, '-OutDir', outDir], {
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
})
fixture.stderr.setEncoding('utf8')
fixture.stderr.on('data', (chunk) => console.error('[fixture]', chunk.trim()))

const service = new ComputerUseService({ backendPath, cwd: root })
const agent = { id: 'service-e2e' }
const exec = { agent, signal: new AbortController().signal }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const readState = () => { try { return JSON.parse(readFileSync(stateFile, 'utf8')) } catch { return null } }

async function waitForWindow(title, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await service.backend.request('windows')
    const found = result.windows.find((window) => window.title === title)
    if (found) return found
    await sleep(200)
  }
  throw new Error(`window not found: ${title}`)
}

try {
  const probe = await waitForWindow('DSH CU Probe')
  const state = service.stateFor(agent)

  const observed = await service.execute({ action: 'observe', window: probe.id }, exec)
  assert.equal(observed.ok, true, JSON.stringify(observed))
  assert.ok(state.current, 'observation must be stored')
  console.log('observe state_id:', observed.state_id, 'nodes:', state.current.count)

  const button = state.current.nodes.find((node) => node.name === 'Click Me')
  const textbox = state.current.nodes.find((node) => String(node.className).includes('EDIT'))
  const dialogButton = state.current.nodes.find((node) => node.name === 'Open Dialog')
  assert.ok(button && textbox && dialogButton, 'controls must be present')

  // 1. Click by element; the service returns a fresh tree and a new state id.
  const firstState = observed.state_id
  const clicked = await service.execute({ action: 'click', state_id: firstState, element: button.index }, exec)
  assert.equal(clicked.ok, true, JSON.stringify(clicked))
  assert.notEqual(clicked.state_id, firstState)
  assert.equal(clicked.changed, true)
  assert.match(clicked.text, /diff:/)
  assert.match(clicked.text, /\[2\]/)
  await sleep(300)
  assert.equal(readState().clicks, 1)

  // 2. Reusing the old state id is rejected, but the current tree is returned.
  const stale = await service.execute({ action: 'click', state_id: firstState, element: button.index }, exec)
  assert.equal(stale.ok, false, JSON.stringify(stale))
  assert.equal(stale.code, 'STALE_STATE')
  assert.match(stale.text, /STALE_STATE/)
  assert.match(stale.text, /state_id=/)
  console.log('stale state rejected:', stale.code)

  // 3. Click the textbox, then type Chinese + emoji.
  const textboxNow = state.current.nodes.find((node) => String(node.className).includes('EDIT'))
  const focus = await service.execute({ action: 'click', state_id: state.current.stateId, element: textboxNow.index }, exec)
  assert.equal(focus.ok, true, JSON.stringify(focus))
  const typed = await service.execute({ action: 'type', state_id: state.current.stateId, element: textboxNow.index, text: '中文输入 ✓ 😀 abc' }, exec)
  assert.equal(typed.ok, true, JSON.stringify(typed))
  await sleep(300)
  assert.equal(readState().text, '中文输入 ✓ 😀 abc')
  console.log('type via:', typed.via, 'foregroundChanged:', typed.text.includes('foregroundChanged'))

  // 4. Opening a dialog blocks further injection until that window is observed.
  const dialogButtonNow = state.current.nodes.find((node) => node.name === 'Open Dialog')
  const opened = await service.execute({ action: 'click', state_id: state.current.stateId, element: dialogButtonNow.index }, exec)
  assert.equal(opened.ok, true, JSON.stringify(opened))
  const dialog = state.blockedWindows[0]
  assert.ok(dialog, 'new dialog must be pending observation')
  assert.equal(dialog.title, '')
  assert.equal(dialog.ownerHwnd, probe.id)
  assert.equal(dialog.isDialog, true)
  const blocked = await service.execute({ action: 'click', state_id: state.current.stateId, element: button.index }, exec)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'NEW_WINDOW')
  console.log('blocked until observed:', blocked.code, dialog.title)

  const observedDialog = await service.execute({ action: 'observe', window: dialog.id }, exec)
  assert.equal(observedDialog.ok, true, JSON.stringify(observedDialog))
  assert.equal(state.blockedWindows.length, 0, 'observing the dialog clears the block')

  const closeButton = state.current.nodes.find((node) => node.name === 'Close Dialog')
  assert.ok(closeButton, 'dialog close button must be observable')
  const closed = await service.execute({ action: 'click', state_id: state.current.stateId, element: closeButton.index }, exec)
  assert.equal(closed.ok, true, JSON.stringify(closed))
  assert.equal(closed.dispatched, true)
  assert.equal(closed.state_id, undefined, 'the closed dialog must not have a new observation')
  assert.equal(state.current, null)
  const observedParent = await service.execute({ action: 'observe', window: probe.id }, exec)
  assert.equal(observedParent.ok, true, JSON.stringify(observedParent))
  console.log('dialog closed via:', closed.via)

  // 5. Read-only helpers.
  const diagnose = await service.execute({ action: 'diagnose' }, exec)
  assert.equal(diagnose.ok, true)
  assert.match(diagnose.text, /per-monitor-v2/)
  const screenshot = await service.execute({ action: 'screenshot', window: probe.id }, exec)
  assert.equal(screenshot.ok, true, JSON.stringify(screenshot))
  assert.match(screenshot.text, /screenshot=/)
  console.log('diagnose/screenshot ok')

  console.log('SERVICE E2E PASS')
} catch (error) {
  console.error('SERVICE E2E FAIL', error)
  process.exitCode = 1
} finally {
  await service.dispose()
  fixture.kill()
}
