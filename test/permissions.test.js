import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ComputerUseService } from '../src/service.js'

function makeExec(id = 's1') {
  const controller = new AbortController()
  return { agent: { session: { id }, cancel: async () => controller.abort() }, signal: controller.signal }
}

test('app permissions record apps, allow skips approval, deny blocks observe and input', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cu-perm-'))
  const service = new ComputerUseService({ backendPath: 'unused', permissionsFile: join(dir, 'apps.json') })
  const window = { id: 10, title: 'Demo', bounds: [0, 0, 800, 600], processName: 'demo' }
  const nodes = [
    { index: 1, role: 'ControlType.Window', name: 'Demo', bbox: [0, 0, 800, 600] },
    { index: 2, role: 'ControlType.Button', name: 'Delete Account', bbox: [10, 10, 80, 24] },
  ]
  const snapshot = { window, windows: [window], nodes, treeHash: 'h' }
  const calls = []
  service.backend.request = async (method, params) => {
    calls.push(method)
    if (method === 'ax') return snapshot
    if (method === 'windows') return { windows: [window], foreground: 10 }
    if (method === 'input') return { ok: true, dispatched: true, after: snapshot, via: 'msaa' }
    return { ok: true }
  }
  const exec = makeExec()
  const observed = await service.execute({ action: 'observe', window: 10 }, exec)
  assert.equal(observed.ok, true)
  assert.equal(service.stateFor(exec.agent).current.window.processName, 'demo')
  assert.deepEqual(service.listApps().map((app) => [app.key, app.permission]), [['demo', 'ask']])

  assert.equal(service.setAppPermission('demo', 'allow').ok, true)
  assert.equal(service.assessApproval({
    action: 'click',
    state_id: service.stateFor(exec.agent).current.stateId,
    element: 2,
  }, exec.agent), null)
  assert.equal(service.setAppPermission('demo', 'deny').ok, true)
  const denied = await service.execute({ action: 'screenshot', window: 10 }, exec)
  assert.equal(denied.code, 'APP_DENIED')
  const listed = await service.execute({ action: 'windows' }, exec)
  assert.doesNotMatch(listed.text, /hwnd=10\b/)
  assert.equal(calls.filter((method) => method === 'input').length, 0)

  await service.dispose()
  rmSync(dir, { recursive: true, force: true })
})
