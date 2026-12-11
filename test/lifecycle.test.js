import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { setImmediate as nextTick } from 'node:timers/promises'
import test from 'node:test'
import { BackendClient } from '../src/backend/client.js'
import { BackendError } from '../src/core/errors.js'
import { ComputerUseService } from '../src/service.js'

const target = { id: 10, title: 'Probe', pid: 100, bounds: [0, 0, 100, 100] }
const otherWindow = { id: 11, title: 'Other', pid: 101, bounds: [0, 0, 100, 100] }
const snapshot = (window) => ({ window, windows: [window], nodes: [], treeHash: 'stable' })
const click = { action: 'click', state_id: 1, x: 10, y: 10 }

function createService(request) {
  const service = new ComputerUseService({ backendPath: 'unused' })
  const phases = []
  service.backend.request = async (method, params, timeout, options) => {
    if (method === 'overlay') phases.push(params.phase)
    return request(method, params, options)
  }
  return { service, phases }
}

function makeExec(id = 'main') {
  const controller = new AbortController()
  const agent = { session: { id }, cancel: async () => controller.abort() }
  return { agent, signal: controller.signal }
}

test('stop while the overlay is publishing prevents dispatch and invalidates observations', async () => {
  const acting = Promise.withResolvers()
  const release = Promise.withResolvers()
  const methods = []
  const { service, phases } = createService(async (method, params) => {
    methods.push(method)
    if (method === 'ax') return snapshot(target)
    if (method === 'overlay' && params.phase === 'acting' && methods.includes('ax')) {
      acting.resolve()
      await release.promise
    }
  })
  const exec = makeExec()
  assert.equal((await service.execute({ action: 'observe', window: target.id }, exec)).state_id, 1)
  const running = service.execute(click, exec)
  await acting.promise
  service.backend.onOverlayStop()
  release.resolve()
  assert.equal((await running).code, 'ABORTED')
  assert.ok(!methods.includes('input'))
  assert.equal(phases.at(-1), 'paused')
  assert.equal(service.stateFor(exec.agent).current, null)

  service.turnStarted('other')
  assert.equal((await service.execute({ action: 'windows' }, makeExec('other'))).code, 'PAUSED')
  service.turnStarted('main')
  const resumedExec = { ...makeExec(), agent: exec.agent }
  assert.equal((await service.execute(click, resumedExec)).code, 'NO_OBSERVATION')
  assert.equal((await service.execute({ action: 'observe', window: target.id }, resumedExec)).state_id, 2)
  assert.ok(methods.includes('overlay/resume'))
})

test('the client skips cancelled queued writes and revokes an in-flight input guard', async () => {
  const backend = new BackendClient({ scriptPath: 'unused', autoRestartOnChange: false })
  const sent = Promise.withResolvers()
  let writes = 0
  backend.child = {
    stdin: {
      write(payload) {
        writes += 1
        const { id, params } = JSON.parse(payload)
        sent.resolve({ id, guard: params.inputGuard })
      },
    },
  }
  const inFlight = new AbortController()
  const queued = new AbortController()
  const first = backend.request('input', {}, undefined, { guardInput: true, signal: inFlight.signal })
  const second = backend.request('input', {}, undefined, { guardInput: true, signal: queued.signal })
  const { id, guard } = await sent.promise
  assert.ok(existsSync(guard))
  queued.abort()
  inFlight.abort()
  assert.equal(existsSync(guard), false)
  await assert.rejects(first, { name: 'AbortError' })
  await assert.rejects(second, { name: 'AbortError' })
  const response = backend.pending.get(id)
  assert.ok(response, 'the backend must acknowledge before the serialized queue advances')
  clearTimeout(response.timer)
  backend.pending.delete(id)
  response.resolve({})
  await backend.queue
  assert.equal(writes, 1)
})

test('approval ignores unrelated results and exits on denial or turn end', async () => {
  const { service, phases } = createService(async (method) => {
    if (method === 'windows') return { windows: [target], foreground: target.id }
  })
  const exec = { ...makeExec(), callId: 'approval' }
  await service.overlayWaiting(exec, 'Confirm')
  await service.onComputerResult({ ...exec, callId: 'other' }, { isError: true })
  assert.equal((await service.execute({ action: 'windows' }, makeExec('other'))).ok, true)
  await service.turnEnded('other')
  assert.deepEqual(phases, ['waiting'])
  await service.onComputerResult({ ...exec }, { isError: true, error: { message: '任意文案' } })
  assert.deepEqual(phases, ['waiting', 'error'])
  await service.overlayWaiting(exec, 'Confirm again')
  await service.turnEnded('main')
  assert.deepEqual(phases, ['waiting', 'error', 'waiting', 'error'])
})

test('approved calls leave waiting on entry and show the final turn receipt', async () => {
  const { service, phases } = createService(async (method) => {
    if (method === 'windows') return { windows: [target], foreground: target.id }
  })
  const exec = makeExec()
  await service.overlayWaiting(exec, 'Confirm')
  assert.equal((await service.execute({ action: 'windows' }, exec)).ok, true)
  await service.onComputerResult(exec, {})
  await service.turnEnded('main')
  assert.deepEqual(phases, ['waiting', 'acting', 'thinking', 'done'])
})

test('a delivered close clears the observation and the next observe uses the new foreground', async () => {
  const observedWindows = []
  const { service } = createService(async (method, params) => {
    if (method === 'input') {
      return {
        ok: true, dispatched: true, via: 'uia_invoke', after: null,
        windows: [otherWindow], foreground: otherWindow.id, observationError: 'WINDOW_GONE',
      }
    }
    if (method === 'windows') return { windows: [otherWindow], foreground: otherWindow.id }
    if (method === 'ax') {
      observedWindows.push(params.windowId)
      return snapshot(params.windowId === target.id ? target : otherWindow)
    }
  })
  const exec = makeExec()
  await service.execute({ action: 'observe', window: target.id }, exec)
  const closed = await service.execute(click, exec)
  assert.equal(closed.ok, true)
  assert.equal(closed.dispatched, true)
  assert.equal(closed.state_id, undefined)
  assert.equal((await service.execute(click, exec)).code, 'NEW_WINDOW')
  assert.equal((await service.execute({ action: 'observe' }, exec)).window, otherWindow.id)
  assert.equal((await service.execute(click, exec)).code, 'STALE_STATE')
  assert.deepEqual(observedWindows, [target.id, otherWindow.id])
})

test('a closed target rejected before dispatch clears the window and failed activation reports an error', async () => {
  const { service } = createService(async (method, params) => {
    if (method === 'input') throw new BackendError('WINDOW_GONE', 'Closed')
    if (method === 'activate') return { foreground: otherWindow.id, window: target.id }
    if (method === 'windows') return { windows: [otherWindow], foreground: otherWindow.id }
    if (method === 'ax') return snapshot(params.windowId === target.id ? target : otherWindow)
  })
  const exec = makeExec()
  await service.execute({ action: 'observe', window: target.id }, exec)
  assert.equal((await service.execute(click, exec)).code, 'WINDOW_GONE')
  assert.equal((await service.execute({ action: 'observe' }, exec)).window, otherWindow.id)
  assert.equal((await service.execute({ action: 'activate', window: target.id }, exec)).code, 'FOCUS_FAILED')
  assert.equal(service.stateFor(exec.agent).current, null)
})

test('write actions require an observation state and launch requires approval', async () => {
  const { service } = createService(async () => ({ windows: [target], foreground: target.id }))
  const exec = makeExec()
  assert.equal((await service.execute({ action: 'click', x: 1, y: 1 }, exec)).code, 'INVALID_ARGS')
  assert.equal(service.assessApproval({ action: 'launch', app: 'notepad.exe' }, exec.agent).code, 'launch')
})

test('a session owns desktop writes until its turn ends while other sessions can observe', async () => {
  const { service, phases } = createService(async (method) => {
    if (method === 'ax') return snapshot(target)
    if (method === 'input') return { ok: true, after: snapshot(target), via: 'pointer' }
  })
  const first = makeExec('first')
  const second = makeExec('second')
  await service.execute({ action: 'observe', window: target.id }, first)
  assert.equal((await service.execute(click, first)).ok, true)
  const count = phases.length
  assert.equal((await service.execute({ action: 'observe', window: target.id }, second)).ok, true)
  assert.equal(phases.length, count)
  assert.equal((await service.execute(click, second)).code, 'DESKTOP_BUSY')
  await service.turnEnded('first')
  assert.equal((await service.execute(click, second)).ok, true)
})

test('wait returns early when its signal is cancelled', async () => {
  const { service } = createService(async () => {})
  const controller = new AbortController()
  const waiting = service.execute({ action: 'wait', duration_ms: 30_000 }, { ...makeExec(), signal: controller.signal })
  await nextTick()
  controller.abort()
  assert.equal((await waiting).code, 'ABORTED')
})
