/**
 * Native overlay status bridge.
 *
 * The overlay is a separate topmost WPF process managed by the backend. Status
 * updates are best-effort: a failed overlay must never fail a computer action.
 */

/**
 * @param {unknown} value
 * @param {number} max
 */
function truncate(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** @param {unknown} value */
function firstLine(value) {
  const text = String(value ?? '')
  const line = text.split(/\r?\n/).find(item => item.trim().length > 0) ?? text
  return line.trim()
}

/** @param {number} ms */
function formatDuration(ms) {
  const seconds = Math.max(0, ms) / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m ${Math.round(seconds % 60)}s`
}

/**
 * @param {any} node
 * @param {number} max
 */
function nodeLabel(node, max = 28) {
  if (!node) return '目标'
  const name = truncate(node.name, max)
  if (name) return name
  return truncate(String(node.role ?? '目标').replace(/^ControlType\./, ''), max)
}

/**
 * @param {any} state
 * @param {any} args
 */
function nodeFor(state, args) {
  if (!state?.current || !Number.isInteger(args?.element)) return null
  return state.current.nodes?.[args.element - 1] ?? null
}

/**
 * @param {string} action
 * @param {any} args
 * @param {any} state
 */
function describe(action, args, state) {
  const node = nodeFor(state, args)
  switch (action) {
    case 'observe':
      return '观察窗口'
    case 'windows':
      return '列出窗口'
    case 'activate':
      return '激活窗口'
    case 'screenshot':
      return '截图'
    case 'diagnose':
      return '诊断环境'
    case 'move':
      return node ? `移动鼠标到「${nodeLabel(node)}」` : '移动鼠标'
    case 'click':
      return node && args.x === undefined
        ? `点击「${nodeLabel(node)}」`
        : `点击 (${Math.round(Number(args.x))}, ${Math.round(Number(args.y))})`
    case 'double_click':
      return node && args.x === undefined
        ? `双击「${nodeLabel(node)}」`
        : `双击 (${Math.round(Number(args.x))}, ${Math.round(Number(args.y))})`
    case 'right_click':
      return node && args.x === undefined
        ? `右键「${nodeLabel(node)}」`
        : `右键 (${Math.round(Number(args.x))}, ${Math.round(Number(args.y))})`
    case 'type':
      return `输入「${truncate(args.text, 22)}」`
    case 'key':
      return `按键 ${(Array.isArray(args.keys) ? args.keys : []).join('+')}`
    case 'set_value':
      return node ? `填写「${nodeLabel(node)}」` : '填写输入框'
    case 'scroll':
      return `滚动${args.direction === 'down' ? '向下' : args.direction === 'up' ? '向上' : args.direction === 'left' ? '向左' : '向右'}`
    case 'drag':
      return node && args.x === undefined
        ? `拖动「${nodeLabel(node)}」`
        : `拖动 (${Math.round(Number(args.x))}, ${Math.round(Number(args.y))})`
    case 'wait':
      return `等待 ${Math.round(Number(args.duration_ms ?? 0))} ms`
    case 'zoom':
      return '放大查看'
    case 'perform_action':
      return `执行 ${String(args.pattern ?? '操作')}`
    case 'launch':
      return `启动 ${truncate(args.app, 28)}`
    default:
      return action
  }
}

/**
 * @param {string} action
 * @param {any} args
 * @param {any} state
 * @returns {number[] | null}
 */
function targetOf(action, args, state) {
  const node = nodeFor(state, args)
  if (node && Array.isArray(node.bbox) && node.bbox.length === 4) {
    if (['click', 'double_click', 'right_click', 'type', 'set_value', 'scroll', 'move', 'drag'].includes(action) && args.x === undefined) {
      return [node.bbox[0], node.bbox[1], node.bbox[2], node.bbox[3]]
    }
  }
  if (['click', 'double_click', 'right_click', 'scroll', 'move', 'drag'].includes(action) && Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y))) {
    const bounds = state?.current?.window?.bounds
    const origin = Array.isArray(bounds) && bounds.length >= 2 ? bounds : [0, 0]
    const x = Math.round(origin[0] + Number(args.x))
    const y = Math.round(origin[1] + Number(args.y))
    return [x - 24, y - 24, 48, 48]
  }
  return null
}

/** Screen-space window rectangle, when a window has been observed. */
function windowRectOf(state) {
  const bounds = state?.current?.window?.bounds
  return Array.isArray(bounds) && bounds.length >= 4 ? bounds.slice(0, 4) : null
}

/** Screen-space drag destination from window-relative to_x/to_y. */
function dragEndOf(args, state) {
  if (!Number.isFinite(Number(args?.to_x)) || !Number.isFinite(Number(args?.to_y))) return null
  const bounds = state?.current?.window?.bounds
  if (!Array.isArray(bounds) || bounds.length < 2) return null
  return [Math.round(bounds[0] + Number(args.to_x)), Math.round(bounds[1] + Number(args.to_y))]
}

/** One instance per ComputerUseService. */
export class OverlayStatus {
  /**
   * @param {{request:(method:string, params?:Record<string, unknown>)=>Promise<any>}} backend
   * @param {(line:string)=>void} [logger]
   */
  constructor(backend, logger, options = {}) {
    this.backend = backend
    this.logger = logger ?? (() => {})
    this.taskbarPid = options.taskbarPid ?? process.pid
    const read = (value, fallback) => (typeof value === 'function' ? value() : value) ?? fallback
    this.readReceiptSeconds = () => {
      const value = Number(read(options.receiptSeconds, 6))
      return Number.isFinite(value) ? Math.min(120, Math.max(0, Math.trunc(value))) : 6
    }
    this.readTaskbarBadge = () => read(options.taskbarBadge, true) !== false
    this.readTrayFallback = () => read(options.trayFallback, true) !== false
    this.readAnimations = () => read(options.animations, true) !== false
    this.active = false
    this.awaitingApproval = false
    this.turnStart = 0
    this.steps = []
    this.lastAction = ''
  }

  /** @param {any} status */
  async #send(status) {
    try {
      await this.backend.request('overlay', {
        ...status,
        taskbarPid: this.taskbarPid,
        receiptSeconds: this.readReceiptSeconds(),
        taskbarBadge: this.readTaskbarBadge(),
        trayFallback: this.readTrayFallback(),
        animations: this.readAnimations(),
      })
    } catch (error) {
      this.logger(`overlay: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * @param {string} action
   * @param {any} args
   * @param {any} state
   */
  async acting(action, args, state) {
    this.awaitingApproval = false
    const description = describe(action, args, state)
    if (!this.active) {
      this.active = true
      this.turnStart = Date.now()
      this.steps = []
    }
    this.lastAction = description
    this.steps.push(description)
    const elapsed = Date.now() - this.turnStart
    await this.#send({
      phase: 'acting',
      label: '执行中',
      detail: description,
      meta: `第 ${this.steps.length} 步 · ${formatDuration(elapsed)}`,
      action: '停止',
      canStop: true,
      target: targetOf(action, args, state),
      cursor: true,
      toolAction: action,
      windowRect: windowRectOf(state),
      windowTitle: state?.current?.window?.title ?? '',
      dragEnd: action === 'drag' ? dragEndOf(args, state) : null,
      steps: this.steps.slice(),
      stepCount: this.steps.length,
      durationMs: elapsed,
      visible: true,
    })
  }

  /**
   * @param {string} action
   * @param {any} args
   * @param {any} state
   * @param {any} result
   */
  async after(action, args, state, result) {
    if (!result || result.ok !== true) {
      await this.failed(action, args, state, result)
      return
    }
    if (!this.active) return
    const elapsed = Date.now() - this.turnStart
    await this.#send({
      phase: 'thinking',
      label: '分析中',
      detail: `刚完成「${this.lastAction}」`,
      meta: `第 ${this.steps.length} 步 · ${formatDuration(elapsed)}`,
      action: '停止',
      canStop: true,
      target: null,
      cursor: true,
      windowRect: windowRectOf(state),
      windowTitle: state?.current?.window?.title ?? '',
      steps: this.steps.slice(),
      stepCount: this.steps.length,
      durationMs: elapsed,
      visible: true,
    })
  }

  /**
   * @param {string} action
   * @param {any} args
   * @param {any} state
   * @param {any} error
   */
  async failed(action, args, state, error) {
    const code = error?.code ?? 'ERROR'
    const paused = code === 'PAUSED'
    const message = firstLine(error?.text ?? error?.message ?? '操作失败')
    this.active = false
    this.awaitingApproval = false
    await this.#send({
      phase: paused ? 'paused' : 'error',
      label: paused ? '已暂停' : '已中止',
      detail: paused ? '用户已停止后续操作' : `[${code}] ${truncate(message, 46)}`,
      meta: paused ? '在当前会话发送新消息即可恢复' : `第 ${this.steps.length} 步 · ${formatDuration(this.turnStart ? Date.now() - this.turnStart : 0)}`,
      action: '查看',
      canStop: false,
      target: null,
      cursor: false,
      windowRect: windowRectOf(state),
      windowTitle: state?.current?.window?.title ?? '',
      steps: this.steps.slice(),
      stepCount: this.steps.length,
      durationMs: this.turnStart ? Date.now() - this.turnStart : 0,
      visible: true,
    })
  }

  /** The host turn ended; keep a persistent receipt. */
  async turnEnded(endedEarly) {
    if (this.awaitingApproval) {
      await this.approvalEnded(true)
      return
    }
    if (!this.active) return
    if (endedEarly) {
      await this.failed(null, null, null, { code: 'TURN_ENDED', text: '当前轮次已中止。' })
      return
    }
    this.active = false
    const duration = this.turnStart ? Date.now() - this.turnStart : 0
    await this.#send({
      phase: 'done',
      label: '已完成',
      detail: `${this.steps.length} 步 · ${formatDuration(duration)}`,
      meta: this.lastAction ? `最后：${this.lastAction}` : '',
      action: '查看步骤',
      canStop: false,
      target: null,
      cursor: false,
      steps: this.steps.slice(),
      stepCount: this.steps.length,
      durationMs: duration,
      visible: true,
    })
  }

  /** The user pressed stop: cancel the turn and hold further computer calls. */
  async stopRequested() {
    this.active = false
    this.awaitingApproval = false
    await this.#send({
      phase: 'paused',
      label: '已暂停',
      detail: '后续电脑操作已暂停',
      meta: '在当前会话发送新消息即可恢复',
      action: '查看',
      canStop: false,
      target: null,
      cursor: false,
      steps: this.steps.slice(),
      stepCount: this.steps.length,
      durationMs: this.turnStart ? Date.now() - this.turnStart : 0,
      visible: true,
    })
  }

  /** @param {string} [detail] */
  async waiting(detail) {
    this.awaitingApproval = true
    if (!this.active) {
      this.steps = []
      this.turnStart = 0
      this.lastAction = ''
    }
    const elapsed = this.turnStart ? Date.now() - this.turnStart : 0
    await this.#send({
      phase: 'waiting',
      label: '等待你确认',
      detail: detail || '需要你的确认',
      meta: this.active ? `第 ${this.steps.length} 步 · ${formatDuration(elapsed)}` : '',
      action: '查看',
      canStop: false,
      target: null,
      cursor: false,
      steps: this.steps.slice(),
      stepCount: this.steps.length,
      durationMs: elapsed,
      visible: true,
    })
  }

  async approvalEnded(cancelled, failed, detail) {
    if (!this.awaitingApproval) return
    if (cancelled || failed) {
      await this.failed(null, null, null, {
        code: cancelled ? 'APPROVAL_CANCELLED' : 'APPROVAL_DENIED',
        text: detail || (cancelled ? '等待确认已取消。' : '确认请求未获批准。'),
      })
      return
    }
    this.awaitingApproval = false
    await this.#send({ phase: 'hidden', visible: false })
  }
}
