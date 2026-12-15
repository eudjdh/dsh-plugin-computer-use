import assert from 'node:assert/strict'
import test from 'node:test'
import { actionLabel, presentationMeta, presentCall, presentResult, validateArgs } from '../src/definition.js'
import { ComputerUseService } from '../src/service.js'

test('actionLabel gives a compact one-line label for every action shape', () => {
  assert.equal(actionLabel('observe', { action: 'observe' }), '观察窗口')
  assert.equal(actionLabel('click', { action: 'click', state_id: 1, element: 12 }), '点击元素 #12')
  assert.equal(actionLabel('click', { action: 'click', state_id: 1, x: 100, y: 40 }), '点击 (100, 40)')
  assert.equal(actionLabel('type', { action: 'type', state_id: 1, text: '中文输入\n第二行' }), '输入「中文输入 第二行」')
  assert.equal(actionLabel('key', { action: 'key', state_id: 1, keys: ['ctrl', 's'] }), '按键 ctrl+s')
  assert.equal(actionLabel('scroll', { action: 'scroll', direction: 'down' }), '滚动向下')
  assert.equal(actionLabel('wait', { action: 'wait', duration_ms: 300 }), '等待 300 ms')
  assert.equal(actionLabel('drag', { action: 'drag', state_id: 1, element: 3 }), '拖动元素 #3')
  assert.equal(actionLabel('perform_action', { action: 'perform_action', state_id: 1, element: 2, pattern: 'invoke' }), '执行 invoke · 元素 #2')
})

test('presentationMeta keeps only replay-safe result facts', () => {
  const args = { action: 'click', state_id: 4, element: 6 }
  const value = {
    ok: true,
    text: 'long text that never enters meta',
    changed: true,
    via: 'msaa',
    state_id: 5,
    window: 0x1234,
    dispatched: true,
    image: { attachmentId: 'a1', mediaType: 'image/png', bytes: 12, width: 4, height: 3 },
  }
  const meta = presentationMeta(args, value)
  assert.deepEqual(meta, {
    action: 'click',
    title: '点击元素 #6',
    ok: true,
    via: 'msaa',
    changed: true,
    dispatched: true,
    stateId: 5,
    window: 0x1234,
    image: { attachmentId: 'a1', mediaType: 'image/png', bytes: 12, width: 4, height: 3 },
  })
  assert.equal('text' in meta, false)
  const failure = presentationMeta({ action: 'screenshot' }, { ok: false, code: 'STALE_STATE', text: 'x' })
  assert.deepEqual(failure, { action: 'screenshot', title: '截图', ok: false, code: 'STALE_STATE' })
})

test('presentCall and presentResult are pure generic card intents', () => {
  assert.deepEqual(presentCall({ action: 'observe' }), { card: 'generic', title: '观察窗口', kind: 'read' })
  assert.deepEqual(presentCall({ action: 'click', element: 2 }), { card: 'generic', title: '点击元素 #2', kind: 'other' })
  const content = [{ type: 'text', text: 'ok' }]
  assert.deepEqual(presentResult({ action: 'wait', duration_ms: 5 }, { content, isError: false }), { card: 'generic', title: '等待 5 ms', content })
})

test('screenshot can crop to an observed element without changing validation', () => {
  assert.equal(validateArgs({ action: 'screenshot', element: 3 }), '')
  assert.equal(validateArgs({ action: 'screenshot', element: 3, region: [0, 0, 10, 10], state_id: 2 }), '')
})

test('screenshot(element) sends a padded, clamped crop region', async () => {
  const service = new ComputerUseService({ backendPath: 'unused' })
  const window = { id: 10, title: 'Probe', bounds: [100, 200, 500, 400] }
  const nodes = [
    { index: 1, role: 'ControlType.Pane', name: 'Root', bbox: [100, 200, 500, 400] },
    { index: 2, role: 'ControlType.Button', name: 'Save', bbox: [120, 240, 80, 26] },
  ]
  const snapshot = { window, windows: [window], nodes, treeHash: 'h' }
  const calls = []
  service.backend.request = async (method, params) => {
    calls.push({ method, params })
    if (method === 'ax') return snapshot
    if (method === 'screenshot') return { path: 'shot.png', width: 104, height: 50, bytes: 10, grid: false, gridSize: 200, scale: 1, region: params.region }
    return { ok: true }
  }
  const agent = { session: { id: 'screenshot-test' }, cancel: async () => {} }
  const exec = { agent, signal: new AbortController().signal }
  assert.equal((await service.execute({ action: 'observe', window: 10 }, exec)).ok, true)
  const shot = await service.execute({ action: 'screenshot', element: 2 }, exec)
  assert.equal(shot.ok, true)
  const request = calls.find((call) => call.method === 'screenshot').params
  assert.deepEqual(request.region, [8, 28, 104, 50])
  const explicit = await service.execute({ action: 'screenshot', element: 2, region: [0, 0, 20, 20] }, exec)
  assert.equal(explicit.ok, true)
  assert.deepEqual(calls.filter((call) => call.method === 'screenshot')[1].params.region, [0, 0, 20, 20])
  await service.dispose()
})

