import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgentState, acceptObservation, checkAction } from '../src/core/state.js'
import { diffNodes, formatDiff, formatNode, formatTree, formatWindows, signatureOf } from '../src/core/tree.js'

function makeNode(index, role, name, bbox, extra = {}) {
  return {
    index,
    depth: 0,
    role,
    name,
    className: extra.className ?? '',
    automationId: '',
    framework: 'Win32',
    bbox,
    enabled: extra.enabled ?? true,
    offscreen: extra.offscreen ?? false,
    hwnd: extra.hwnd ?? 0,
    actionable: extra.actionable ?? true,
    actions: extra.actions ?? ['invoke'],
  }
}

function makeObservation(nodes, windows = [{ id: 10, title: 'Probe' }]) {
  return {
    window: { id: 10, title: 'Probe', pid: 100, className: 'Test', bounds: [0, 0, 800, 600] },
    nodes,
    text: formatTree(nodes),
    treeHash: 'hash-1',
    count: nodes.length,
    truncated: false,
    elapsedMs: 10,
    source: 'uia',
    windows,
    foreground: 10,
    maxNodes: 800,
    maxDepth: 30,
    includeOffscreen: false,
  }
}

test('acceptObservation assigns monotonic state ids and keeps the last window', () => {
  const state = createAgentState()
  const first = acceptObservation(state, makeObservation([makeNode(1, 'ControlType.Window', 'Probe', [0, 0, 800, 600])]))
  const second = acceptObservation(state, makeObservation([makeNode(1, 'ControlType.Window', 'Probe', [0, 0, 800, 600])]))
  assert.equal(first.stateId, 1)
  assert.equal(second.stateId, 2)
  assert.equal(state.current.stateId, 2)
  assert.equal(state.lastWindow, 10)
})

test('checkAction rejects a missing observation', () => {
  const result = checkAction(createAgentState(), {})
  assert.equal(result.ok, false)
  assert.equal(result.code, 'NO_OBSERVATION')
})

test('checkAction rejects stale state ids', () => {
  const state = createAgentState()
  acceptObservation(state, makeObservation([makeNode(1, 'ControlType.Window', 'Probe', [0, 0, 800, 600])]))
  const result = checkAction(state, { stateId: 0 })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'STALE_STATE')
  assert.match(result.message, /state_id=0/)
})

test('checkAction rejects a missing element or changed role', () => {
  const state = createAgentState()
  acceptObservation(state, makeObservation([
    makeNode(1, 'ControlType.Window', 'Probe', [0, 0, 800, 600]),
    makeNode(2, 'ControlType.Button', 'OK', [10, 10, 80, 30]),
  ]))
  assert.equal(checkAction(state, { element: 2 }).ok, true)
  const missing = checkAction(state, { element: 3 })
  assert.equal(missing.code, 'STALE_STATE')
  const role = checkAction(state, { element: 2, role: 'ControlType.Edit' })
  assert.equal(role.code, 'STALE_STATE')
  const identity = checkAction(state, { element: 2, elementId: 'uia:changed' })
  assert.equal(identity.code, 'STALE_STATE')
})

test('checkAction rejects a new top-level window and a vanished target', () => {
  const state = createAgentState()
  acceptObservation(state, makeObservation([makeNode(1, 'ControlType.Window', 'Probe', [0, 0, 800, 600])], [{ id: 10, title: 'Probe' }]))
  const added = checkAction(state, { windowsNow: [{ id: 10, title: 'Probe' }, { id: 11, title: 'Dialog' }] })
  assert.equal(added.ok, false)
  assert.equal(added.code, 'NEW_WINDOW')
  assert.equal(added.window.id, 11)
  const gone = checkAction(state, { windowsNow: [{ id: 12, title: 'Other' }] })
  assert.equal(gone.ok, false)
  assert.equal(gone.code, 'NEW_WINDOW')
})

test('diffNodes is a multiset diff that ignores index shifts', () => {
  const before = [
    makeNode(1, 'ControlType.Window', 'Probe', [0, 0, 800, 600]),
    makeNode(2, 'ControlType.Button', 'OK', [10, 10, 80, 30]),
    makeNode(3, 'ControlType.Button', 'OK', [10, 10, 80, 30]),
  ]
  const after = [
    makeNode(1, 'ControlType.Window', 'Probe', [0, 0, 800, 600]),
    makeNode(2, 'ControlType.Button', 'OK', [10, 10, 80, 30]),
    makeNode(3, 'ControlType.Button', 'Cancel', [10, 50, 80, 30]),
  ]
  const diff = diffNodes(before, after)
  assert.equal(diff.added.length, 1)
  assert.equal(diff.removed.length, 1)
  assert.equal(diff.added[0].name, 'Cancel')
  assert.equal(diff.removed[0].name, 'OK')
  assert.match(formatDiff(diff), /\+1 -1/)
})

test('formatNode and formatWindows keep the stable model-facing shape', () => {
  assert.equal(formatNode(makeNode(7, 'ControlType.Button', '登录', [10, 20, 120, 36])), '[7] Button "登录" @(10,20) 120x36 actionable')
  assert.equal(formatNode(makeNode(8, 'ControlType.Edit', '', [0, 0, 10, 10], { enabled: false })), '[8] Edit @(0,0) 10x10 disabled actionable')
  const windows = formatWindows({ foreground: 10, windows: [{ id: 10, title: 'Probe', pid: 100, className: 'Test', bounds: [0, 0, 800, 600], foreground: true }] })
  assert.match(windows, /foreground=10 windows=1/)
  assert.match(windows, /hwnd=10 pid=100 "Probe" \[Test\] 800x600 @ \(0,0\) foreground/)
})

test('signature excludes index and includes state flags', () => {
  const a = makeNode(1, 'ControlType.Button', 'OK', [0, 0, 10, 10])
  const b = makeNode(2, 'ControlType.Button', 'OK', [0, 0, 10, 10])
  assert.equal(signatureOf(a), signatureOf(b))
  b.enabled = false
  assert.notEqual(signatureOf(a), signatureOf(b))
})
