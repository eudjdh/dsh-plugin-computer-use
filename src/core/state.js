/** Per-agent observation state and the three action guards. */

/**
 * Create empty state for one agent.
 */
export function createAgentState() {
  return {
    /** Monotonic per-agent observation id. */
    nextStateId: 1,
    /** Latest accepted observation, or null. */
    current: null,
    /** Successful state-changing actions in this agent. */
    steps: 0,
    /** Last window observed, used when an action omits `window`. */
    lastWindow: undefined,
    /** New top-level windows that appeared but have not been observed yet. */
    blockedWindows: [],
  }
}

/**
 * Store a backend observation and assign the next state id.
 * @param {ReturnType<typeof createAgentState>} state
 * @param {any} observation
 */
export function acceptObservation(state, observation) {
  const snapshot = {
    ...observation,
    stateId: state.nextStateId++,
    observedAt: Date.now(),
  }
  state.current = snapshot
  state.lastWindow = snapshot.window?.id
  return snapshot
}

/**
 * Validate an action against the current observation.
 *
 * Three guards, in order: state id is current, the element still exists with the
 * same role, and no new top-level window appeared since the observation. A failure
 * carries a code the service turns into a model-facing result.
 *
 * @param {ReturnType<typeof createAgentState>} state
 * @param {{stateId?:number, element?:number, role?:string, elementId?:string, windowsNow?:any[]}} request
 */
export function checkAction(state, request) {
  const current = state.current
  if (!current) {
    return { ok: false, code: 'NO_OBSERVATION', message: '还没有观察过任何窗口。请先调用 observe，再按返回的 state_id 和元素编号操作。' }
  }
  if (request.stateId !== undefined && request.stateId !== current.stateId) {
    return {
      ok: false,
      code: 'STALE_STATE',
      message: `state_id=${request.stateId} 已过期（当前 state_id=${current.stateId}）。界面可能已变化；本次未注入任何输入。`,
    }
  }
  let node
  if (request.element !== undefined) {
    node = current.nodes?.[request.element - 1]
    if (!node || node.index !== request.element) {
      return {
        ok: false,
        code: 'STALE_STATE',
        message: `元素 ${request.element} 不在 state_id=${current.stateId} 的树里；本次未注入任何输入。`,
      }
    }
    if (request.role !== undefined && node.role !== request.role) {
      return {
        ok: false,
        code: 'STALE_STATE',
        message: `元素 ${request.element} 的角色已从 ${request.role} 变成 ${node.role}；本次未注入任何输入。`,
      }
    }
    if (request.elementId !== undefined && node.elementId !== request.elementId) {
      return {
        ok: false,
        code: 'STALE_STATE',
        message: `元素 ${request.element} 的身份已变化；本次未注入任何输入。`,
      }
    }
  }
  if (request.windowsNow !== undefined) {
    const known = new Set((current.windows ?? []).map(window => window.id))
    const added = request.windowsNow.find(window => !known.has(window.id))
    if (added) {
      return {
        ok: false,
        code: 'NEW_WINDOW',
        window: added,
        message: `检测到新窗口 hwnd=${added.id} "${added.title}"。动作已中止，未注入任何输入；请先处理/观察这个窗口。`,
      }
    }
    if (current.window?.id !== undefined && !request.windowsNow.some(window => window.id === current.window.id)) {
      return {
        ok: false,
        code: 'WINDOW_GONE',
        message: `窗口 hwnd=${current.window.id} 已不存在；请重新调用 windows。`,
      }
    }
  }
  return { ok: true, node }
}
