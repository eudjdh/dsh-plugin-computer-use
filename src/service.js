/** Computer-use orchestration: state epoch, window guards, backend transport. */

import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackendClient } from './backend/client.js'
import { BackendError, ComputerError, errorText } from './core/errors.js'
import { createAgentState, acceptObservation, checkAction } from './core/state.js'
import { diffNodes, formatDiff, formatObservation, formatWindows } from './core/tree.js'
import { validateArgs } from './definition.js'
import { OverlayStatus } from './overlay.js'

/** Actions that do not change UI and therefore skip the state guards. */
const READ_ONLY_ACTIONS = new Set(['windows', 'screenshot', 'diagnose', 'move'])
/** Actions accepted by the tool. */
const ACTIONS = new Set([
  'observe', 'windows', 'activate', 'click', 'double_click', 'right_click',
  'type', 'key', 'set_value', 'scroll', 'move', 'screenshot', 'diagnose', 'launch', 'perform_action',
])
/** Operations that require a one-shot approval before injection (D10/D18). */
const APPROVAL_PATTERNS = [
  { code: 'captcha', re: /(captcha|recaptcha|hcaptcha|人机验证|验证码|安全验证)/i, label: '人机验证', en: 'CAPTCHA' },
  { code: 'pay', re: /(pay|payment|purchase|buy|checkout|支付|付款|购买|下单|结算)/i, label: '支付/购买', en: 'payment' },
  { code: 'delete', re: /(delete|remove|删除|移除|清空)/i, label: '删除', en: 'delete' },
  { code: 'login', re: /(login|log in|sign in|signin|authorize|authorization|登录|登陆|授权|密码|password)/i, label: '登录/授权', en: 'login/authorization' },
  { code: 'install', re: /(install|installer|setup|uninstall|安装|卸载)/i, label: '安装/卸载', en: 'install/uninstall' },
  { code: 'upload', re: /(upload|上传)/i, label: '上传', en: 'upload' },
  { code: 'submit', re: /(submit|提交|确认订单|confirm order)/i, label: '提交', en: 'submit' },
  { code: 'settings', re: /(system settings|windows 设置|系统设置|防火墙|注册表)/i, label: '系统设置', en: 'system settings' },
]

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(number)))
}

/** @param {unknown} value */
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * JSON values must not carry undefined properties; the output validator sees them.
 * @param {any} value
 */
function stripUndefined(value) {
  if (Array.isArray(value)) return value.map(stripUndefined)
  if (value && typeof value === 'object') {
    const result = {}
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) result[key] = stripUndefined(item)
    }
    return result
  }
  return value
}

/**
 * Validate that exactly one target form was provided.
 * @param {any} args
 * @param {boolean} allowPoint
 */
function requireSingleTarget(args, allowPoint = true) {
  const hasElement = args.element !== undefined && args.element !== null
  const hasPoint = args.x !== undefined || args.y !== undefined
  if (hasElement && hasPoint) {
    throw new ComputerError('INVALID_ARGS', 'element 与 x/y 互斥，不能同时给。请只传其中一种。')
  }
  if (!hasElement && !hasPoint && !allowPoint) {
    throw new ComputerError('INVALID_ARGS', '需要 element 或 x/y。')
  }
  if (hasPoint && (!isFiniteNumber(args.x) || !isFiniteNumber(args.y))) {
    throw new ComputerError('INVALID_ARGS', 'x 和 y 必须同时是数字。')
  }
  if (hasElement && (!Number.isInteger(args.element) || args.element < 1)) {
    throw new ComputerError('INVALID_ARGS', 'element 必须是 >=1 的整数（树里的编号）。')
  }
}

/** One service instance per plugin activation. */
export class ComputerUseService {
  /**
   * @param {{backendPath:string, cwd?:string, logger?:(line:string)=>void, autoRestartOnChange?:boolean}} options
   */
  constructor(options) {
    this.logger = options.logger ?? (() => {})
    this.backend = new BackendClient({
      scriptPath: options.backendPath,
      cwd: options.cwd,
      logger: this.logger,
      autoRestartOnChange: options.autoRestartOnChange ?? true,
      onOverlayStop: () => { void this.#onOverlayStop() },
    })
    this.overlayOptions = options.overlayOptions ?? {}
    this.overlay = new OverlayStatus(this.backend, this.logger, { taskbarPid: process.pid, ...this.overlayOptions })
    /** @type {any} */
    this.lastAgent = null
    this.stopped = false
    /** @type {WeakMap<object, ReturnType<typeof createAgentState>>} */
    this.states = new WeakMap()
    this.anonymous = createAgentState()
  }

  /**
   * @param {any} agent
   */
  stateFor(agent) {
    if (!agent || typeof agent !== 'object') return this.anonymous
    let state = this.states.get(agent)
    if (!state) {
      state = createAgentState()
      this.states.set(agent, state)
    }
    return state
  }

  /** Stop the backend. */
  async dispose() {
    await this.backend.dispose()
  }

  /** The host's turn ended: leave a persistent completion receipt on the desktop. */
  async turnEnded(sessionId) {
    if (this.stopped) return
    const active = this.lastAgent?.session?.id
    if (sessionId && active && sessionId !== active) return
    await this.overlay.turnEnded()
  }

  /** A new user turn may resume after an overlay stop. */
  turnStarted(sessionId) {
    const active = this.lastAgent?.session?.id
    if (sessionId && active && sessionId !== active) return
    this.stopped = false
  }

  /**
   * Return an approval request for destructive/sensitive actions, or null.
   * The Host `tools/pre-execute` listener turns this into `kind: "ask"`, so
   * the approval decision is made by the DSH approval service, not by the model.
   * @param {any} args
   * @param {any} agent
   */
  assessApproval(args, agent) {
    const action = args?.action
    if (action === 'launch') {
      const haystack = [String(args?.app ?? ''), ...(Array.isArray(args?.args) ? args.args.map(String) : [])].join(' ')
      const install = APPROVAL_PATTERNS.find(item => item.code === 'install' && item.re.test(haystack))
      if (!install) return null
      return {
        code: install.code,
        reason: `需要用户确认：启动${install.label} (${haystack})`,
        displayReason: {
          en: `Approval required: launch ${install.en} (${haystack})`,
          zh: `需要你的确认：启动${install.label} (${haystack})`,
        },
      }
    }
    if (!['click', 'double_click', 'right_click', 'type', 'set_value', 'key', 'perform_action'].includes(action)) return null
    const state = this.stateFor(agent)
    const node = Number.isInteger(args.element) ? state.current?.nodes?.[args.element - 1] : null
    const windowTitle = state.current?.window?.title ?? ''
    const typed = action === 'type' || action === 'set_value' ? String(args.text ?? '') : ''
    const keys = Array.isArray(args.keys) ? args.keys.join(' ') : ''
    // Screen-coordinate clicks have no node and must not inherit the page title:
    // a title that mentions "安装" would otherwise turn every x/y click into an
    // install approval. The coordinate itself is the target.
    const hasCoordinates = !Number.isInteger(args.element) && (typeof args.x === 'number' || typeof args.y === 'number')
    const coordinateTarget = hasCoordinates ? `screen ${args.x ?? '?'},${args.y ?? '?'}` : ''
    const target = [node?.name, node?.role, typed, keys, coordinateTarget].filter(Boolean).join('\n')
    const useWindow = !hasCoordinates && !node && !typed && !keys && windowTitle.length > 0
    const haystack = [useWindow ? windowTitle : '', target].filter(Boolean).join('\n')
    const hit = APPROVAL_PATTERNS.find(item => item.re.test(haystack))
    if (!hit) return null
    const displayTarget = node?.name ? `「${node.name}」` : hasCoordinates ? `坐标 (${args.x ?? '?'}, ${args.y ?? '?'})` : windowTitle ? `窗口「${windowTitle}」` : ''
    return {
      code: hit.code,
      reason: `需要用户确认：${hit.label}${displayTarget ? ` (${displayTarget})` : ''}`,
      displayReason: {
        en: `Approval required: ${hit.en}${displayTarget ? ` (${displayTarget})` : ''}`,
        zh: `需要你的确认：${hit.label}${displayTarget ? ` (${displayTarget})` : ''}`,
      },
    }
  }

  /** @param {string} detail */
  async overlayWaiting(detail) {
    try { await this.overlay.waiting(detail) } catch (error) {
      this.logger(`overlay waiting: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * A denied approval never executes the tool body, so the normal after/failed
   * path does not run. Surface that denial on the overlay from `tools/result`.
   * @param {any} exec
   * @param {any} result
   */
  async onComputerResult(exec, result) {
    if (this.stopped || !result?.isError) return
    const message = result.error?.message ?? result.error?.info?.reason ?? ''
    if (!/approval|approve|批准|确认|拒绝|denied|rejected|unavailable/i.test(message)) return
    const state = this.stateFor(exec.agent)
    await this.overlay.failed('approval', exec.arguments ?? {}, state, { code: 'APPROVAL_DENIED', text: message })
  }

  /**
   * The overlay stop button cancels the current turn and holds further
   * computer calls until the next user turn.
   */
  async #onOverlayStop() {
    if (this.stopped) return
    this.stopped = true
    const agent = this.lastAgent
    try {
      if (agent && typeof agent.cancel === 'function') {
        await agent.cancel({ kind: 'user' })
      }
    } catch (error) {
      this.logger(`overlay stop: cancel failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    await this.overlay.stopRequested()
  }

  /**
   * Execute one tool call and always return a canonical result (never throw).
   * @param {any} rawArgs
   * @param {any} exec
   */
  async execute(rawArgs, exec) {
    const violation = validateArgs(rawArgs ?? {})
    if (violation) {
      return { ok: false, code: 'INVALID_ARGS', text: `Error: [INVALID_ARGS] ${violation}` }
    }
    try {
      return stripUndefined(await this.#execute(rawArgs ?? {}, exec ?? {}))
    } catch (error) {
      const code = error instanceof ComputerError || error instanceof BackendError ? error.code : 'INTERNAL'
      return stripUndefined({ ok: false, code, text: errorText(error) })
    }
  }

  /**
   * @param {any} args
   * @param {any} exec
   */
  async #execute(args, exec) {
    const action = args.action
    if (typeof action !== 'string' || !ACTIONS.has(action)) {
      throw new ComputerError('INVALID_ARGS', `action 必须是 ${[...ACTIONS].join(' | ')} 之一。`)
    }
    if (exec.signal?.aborted) throw new ComputerError('ABORTED', '调用已取消。')
    if (this.stopped) {
      return { ok: false, code: 'PAUSED', text: '用户已停止；后续 computer 调用已暂停。发送新消息即可恢复。' }
    }
    this.lastAgent = exec.agent ?? null
    const state = this.stateFor(exec.agent)

    await this.overlay.acting(action, args, state)
    try {
      const result = await this.#dispatch(action, args, state)
      if (!this.stopped) await this.overlay.after(action, args, state, result)
      return result
    } catch (error) {
      if (!this.stopped) await this.overlay.failed(action, args, state, error)
      throw error
    }
  }

  /**
   * @param {string} action
   * @param {any} args
   * @param {any} state
   */
  async #dispatch(action, args, state) {
    switch (action) {
      case 'observe':
        return this.#observe(args, state)
      case 'windows':
        return this.#windows(state)
      case 'activate':
        return this.#activate(args, state)
      case 'screenshot':
        return this.#screenshot(args, state)
      case 'diagnose':
        return this.#diagnose()
      case 'move':
        return this.#move(args, state)
      case 'launch':
        return this.#launch(args, state)
      default:
        return this.#stateChanging(action, args, state)
    }
  }

  /**
   * @param {any} args
   * @param {any} state
   */
  async #observe(args, state) {
    const window = await this.#resolveWindow(args, state)
    const maxNodes = clampInt(args.max_nodes, 800, 50, 2000)
    const maxDepth = clampInt(args.max_depth, 30, 2, 60)
    const result = await this.backend.request('ax', {
      windowId: window,
      maxNodes,
      maxDepth,
      includeOffscreen: args.include_offscreen === true,
    })
    const snapshot = acceptObservation(state, result)
    // Ledger of windows that appeared without being observed: the model must look
    // at a dialog before any further injection, even if the action that opened it
    // already succeeded.
    const known = new Set((snapshot.windows ?? []).map(item => item.id))
    state.blockedWindows = (state.blockedWindows ?? []).filter(item => known.has(item.id))
    state.blockedWindows = state.blockedWindows.filter(item => item.id !== snapshot.window?.id)
    const lines = [formatObservation(snapshot)]
    if (state.blockedWindows.length > 0) {
      lines.push(`pending_new_window: ${state.blockedWindows.map(item => `hwnd=${item.id} "${item.title}"`).join('; ')} — 先 observe 它，否则后续动作会被拒绝`)
    }
    return {
      ok: true,
      state_id: snapshot.stateId,
      window: snapshot.window?.id,
      text: lines.join('\n'),
    }
  }

  /** @param {any} args @param {any} state */
  async #launch(args, state) {
    void state
    const app = String(args.app ?? '').trim()
    if (!app) throw new ComputerError('INVALID_ARGS', 'launch 需要非空 app。')
    const appArgs = Array.isArray(args.args) ? args.args.map(item => String(item)) : []
    const result = await this.backend.request('launch', { app, args: appArgs }, 30_000)
    const lines = [`launched ${result.app} (foreground=${result.foreground})`, formatWindows(result)]
    return { ok: true, text: lines.join('\n') }
  }

  /** @param {any} state */
  async #windows(state) {
    const result = await this.backend.request('windows')
    const lines = [formatWindows(result)]
    if (state.blockedWindows?.length) {
      lines.push(`pending_new_window: ${state.blockedWindows.map(item => `hwnd=${item.id} "${item.title}"`).join('; ')} — 需要先 observe`)
    }
    return { ok: true, count: result.windows?.length ?? 0, text: lines.join('\n') }
  }

  /**
   * @param {any} args
   * @param {any} state
   */
  async #activate(args, state) {
    const window = await this.#resolveWindow(args, state, true)
    const result = await this.backend.request('activate', { windowId: window })
    state.current = null
    state.lastWindow = window
    return {
      ok: true,
      window,
      text: `activated hwnd=${window} foreground=${result.foreground ?? 0}\n已清除观察状态；继续操作前请重新 observe。`,
    }
  }

  /**
   * @param {any} args
   * @param {any} state
   */
  async #screenshot(args, state) {
    const window = await this.#resolveWindow(args, state, true)
    const directory = join(tmpdir(), 'dsh-computer-use', 'shots')
    mkdirSync(directory, { recursive: true })
    const path = join(directory, `shot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`)
    const result = await this.backend.request('screenshot', {
      windowId: window,
      outPath: path,
      grid: args.grid === true,
      gridSize: args.grid_size ?? 200,
      region: Array.isArray(args.region) ? args.region : undefined,
      scale: args.scale ?? 1,
    })
    return {
      ok: true,
      window,
      text: `screenshot=${result.path}\nsize=${result.width}x${result.height} bytes=${result.bytes} grid=${result.grid ? result.gridSize : 'off'} scale=${result.scale ?? 1}${Array.isArray(result.region) ? ` region=${result.region.join(',')}` : ''}\nNext: call read_image on the path to view the grid, then click with x/y (window-relative physical pixels; x/y are the labels in the image). AX tree remains the primary path; use this when the tree is empty or not actionable.`,
    }
  }

  async #diagnose() {
    const report = await this.backend.request('diagnose')
    return { ok: true, text: `diagnose:\n${JSON.stringify(report, null, 2)}` }
  }

  /**
   * @param {any} args
   * @param {any} state
   */
  async #move(args, state) {
    const hasElement = args.element !== undefined
    const hasPoint = args.x !== undefined || args.y !== undefined
    if (hasElement && hasPoint) throw new ComputerError('INVALID_ARGS', 'element 与 x/y 互斥。')
    if (!hasElement && !hasPoint) throw new ComputerError('INVALID_ARGS', '需要 element 或 x/y。')
    let x = args.x
    let y = args.y
    if (hasElement) {
      if (!state.current) return this.#failure('NO_OBSERVATION', 'move(element) 需要先 observe。', state)
      const node = state.current.nodes?.[args.element - 1]
      if (!node || !Array.isArray(node.bbox)) return this.#failure('STALE_STATE', `元素 ${args.element} 没有可用坐标。`, state)
      const origin = state.current.window?.bounds ?? [0, 0]
      x = node.bbox[0] + Math.floor(node.bbox[2] / 2) - origin[0]
      y = node.bbox[1] + Math.floor(node.bbox[3] / 2) - origin[1]
    }
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) throw new ComputerError('INVALID_ARGS', 'x 和 y 必须同时是数字。')
    const window = await this.#resolveWindow(args, state, true)
    const result = await this.backend.request('input', {
      windowId: window,
      event: { type: 'move', x, y },
    })
    return {
      ok: true,
      window,
      text: `move hwnd=${window} cursor=(${result.cursor?.join(',') ?? '?'})${result.dispatched === false ? ' (not dispatched)' : ''}`,
    }
  }

  /**
   * One state-changing action.
   * @param {string} action
   * @param {any} args
   * @param {any} state
   */
  async #stateChanging(action, args, state) {
    if (!state.current) {
      return this.#failure('NO_OBSERVATION', '还没有观察过任何窗口。请先调用 observe，再按返回的 state_id 和元素编号操作。', state)
    }
    if (state.blockedWindows?.length) {
      return this.#failure('NEW_WINDOW', `检测到尚未处理的新窗口：${state.blockedWindows.map(item => `hwnd=${item.id} "${item.title}"`).join('; ')}。动作已中止，未注入任何输入；请先 observe 该窗口。`, state)
    }
    if (args.window !== undefined && args.window !== state.current.window?.id) {
      return this.#failure('STALE_STATE', `window=${args.window} 与当前观察的 hwnd=${state.current.window?.id} 不一致；请先 observe 该窗口。`, state)
    }

    const stateId = args.state_id === undefined ? state.current.stateId : args.state_id
    if (args.state_id !== undefined && !Number.isInteger(args.state_id)) {
      throw new ComputerError('INVALID_ARGS', 'state_id 必须是整数。')
    }
    if (action === 'click' || action === 'double_click' || action === 'right_click' || action === 'perform_action') requireSingleTarget(args, false)
    if (action === 'perform_action') {
      if (!['invoke', 'toggle', 'select', 'expand', 'collapse', 'value', 'scroll'].includes(args.pattern)) {
        throw new ComputerError('INVALID_ARGS', 'perform_action 需要 pattern=invoke|toggle|select|expand|collapse|value|scroll。')
      }
      if (args.pattern === 'value' && (typeof args.text !== 'string' || args.text.length === 0)) {
        throw new ComputerError('INVALID_ARGS', 'perform_action pattern=value 需要非空 text。')
      }
      if (args.pattern === 'scroll' && !['up', 'down', 'left', 'right'].includes(args.direction)) {
        throw new ComputerError('INVALID_ARGS', 'perform_action pattern=scroll 需要 direction=up|down|left|right。')
      }
    }
    if (action === 'type' && (typeof args.text !== 'string' || args.text.length === 0)) {
      throw new ComputerError('INVALID_ARGS', 'type 需要非空 text。')
    }
    if (action === 'key' && (!Array.isArray(args.keys) || args.keys.length === 0 || args.keys.some(key => typeof key !== 'string'))) {
      throw new ComputerError('INVALID_ARGS', 'key 需要非空字符串数组 keys，例如 ["ctrl","s"]。')
    }
    if (action === 'set_value' && (args.element === undefined || typeof args.text !== 'string')) {
      throw new ComputerError('INVALID_ARGS', 'set_value 需要 element 和 text。')
    }
    if (action === 'scroll' && !['up', 'down', 'left', 'right'].includes(args.direction)) {
      throw new ComputerError('INVALID_ARGS', 'scroll 需要 direction=up|down|left|right。')
    }
    if (action === 'scroll' && args.element !== undefined && (args.x !== undefined || args.y !== undefined)) {
      throw new ComputerError('INVALID_ARGS', 'scroll 的 element 与 x/y 互斥。')
    }

    const check = checkAction(state, { stateId, element: args.element })
    if (!check.ok) return this.#failure(check.code, check.message, state)

    const event = this.#buildEvent(action, args, check.node)
    const before = state.current
    const response = await this.backend.request('input', {
      windowId: before.window.id,
      treeHash: before.treeHash,
      knownWindowIds: (before.windows ?? []).map(item => item.id),
      maxNodes: before.maxNodes,
      maxDepth: before.maxDepth,
      includeOffscreen: before.includeOffscreen,
      elementIndex: args.element,
      elementRole: check.node?.role,
      event,
    }, 60_000)

    if (!response.ok) {
      return this.#backendFailure(response, state, action)
    }

    const after = acceptObservation(state, response.after)
    state.steps += 1
    {
      const beforeIds = new Set((before.windows ?? []).map(item => item.id))
      state.blockedWindows = (after.windows ?? []).filter(item => !beforeIds.has(item.id))
    }
    const diff = diffNodes(before.nodes, after.nodes)
    const changed = diff.added.length > 0 || diff.removed.length > 0 || diff.changed > 0
    if (args.expect === 'no_change' && changed) {
      return {
        ok: false,
        code: 'EXPECTATION_FAILED',
        state_id: after.stateId,
        window: after.window?.id,
        changed: true,
        via: response.via,
        text: `Error: [EXPECTATION_FAILED] 你声明 expect=no_change，但界面发生了变化（+${diff.added.length} -${diff.removed.length} ~${diff.changed}）。\n${this.#actionText(action, args, check.node, response, before, after, diff, changed)}`,
      }
    }
    return {
      ok: true,
      state_id: after.stateId,
      window: after.window?.id,
      changed,
      via: response.via,
      text: this.#actionText(action, args, check.node, response, before, after, diff, changed),
    }
  }

  /**
   * @param {string} action
   * @param {any} args
   * @param {any} node
   */
  #buildEvent(action, args, node) {
    const point = args.x !== undefined ? { x: args.x, y: args.y } : undefined
    switch (action) {
      case 'click':
        return node && !point
          ? { type: 'invoke' }
          : { type: 'click', x: point?.x, y: point?.y, button: args.button ?? 'left', count: 1 }
      case 'double_click':
        return { type: 'click', x: point?.x, y: point?.y, button: args.button ?? 'left', count: clampInt(args.count, 2, 1, 3) }
      case 'right_click':
        return { type: 'click', x: point?.x, y: point?.y, button: 'right', count: 1 }
      case 'type':
        return { type: 'type', text: args.text }
      case 'key':
        return { type: 'key', keys: args.keys }
      case 'set_value':
        return { type: 'setValue', value: args.text }
      case 'scroll':
        return { type: 'scroll', direction: args.direction, amount: clampInt(args.amount, 3, 1, 20), x: point?.x, y: point?.y }
      case 'perform_action':
        return { type: 'perform', pattern: args.pattern, value: args.text, direction: args.direction, amount: clampInt(args.amount, 3, 1, 20) }
      default:
        throw new ComputerError('INVALID_ARGS', `不支持的 action: ${action}`)
    }
  }

  /**
   * @param {string} action
   * @param {any} args
   * @param {any} node
   * @param {any} response
   * @param {any} before
   * @param {any} after
   * @param {any} diff
   * @param {boolean} changed
   */
  #actionText(action, args, node, response, before, after, diff, changed) {
    const target = node ? ` element=${node.index} ${String(node.role).replace(/^ControlType\./, '')}` : (args.x !== undefined ? ` point=(${args.x},${args.y})` : '')
    const pattern = action === 'perform_action' ? ` pattern=${args.pattern}` : ''
    const lines = [
      `action=${action}${target}${pattern} via=${response.via ?? 'unknown'} changed=${changed} state_id=${after.stateId}`,
      formatDiff(diff),
    ]
    if (response.foregroundChanged) lines.push('note: 为输入切换了前台窗口（发送后未恢复）')
    if (response.cursor) lines.push(`cursor=(${response.cursor.join(',')})`)
    const beforeIds = new Set((before.windows ?? []).map(item => item.id))
    const newWindows = (after.windows ?? []).filter(item => !beforeIds.has(item.id))
    if (newWindows.length > 0) {
      lines.push(`new_window: ${newWindows.map(item => `hwnd=${item.id} "${item.title}"`).join('; ')} — 继续操作前请先 observe 它`)
    }
    lines.push(formatObservation(after))
    return lines.join('\n')
  }

  /**
   * @param {any} response
   * @param {any} state
   * @param {string} action
   */
  #backendFailure(response, state, action) {
    if (response.latest) {
      const latest = acceptObservation(state, response.latest)
      return {
        ok: false,
        code: response.code,
        state_id: latest.stateId,
        window: latest.window?.id,
        text: `Error: [${response.code}] ${response.message}\n动作未注入输入；已刷新观察，最新 state_id=${latest.stateId}。\n${formatObservation(latest)}`,
      }
    }
    if (response.code === 'NEW_WINDOW' && response.window) {
      state.blockedWindows = [response.window]
      state.current = null
      return this.#failure(response.code, response.message, state, response.windows)
    }
    if (response.code === 'WINDOW_GONE') {
      state.current = null
      return this.#failure(response.code, response.message, state)
    }
    return this.#failure(response.code ?? 'ACTION_FAILED', response.message ?? `${action} 失败。`, state)
  }

  /**
   * @param {string} code
   * @param {string} message
   * @param {any} state
   * @param {any[]} [windows]
   */
  #failure(code, message, state, windows) {
    const lines = [`Error: [${code}] ${message}`]
    if (state.steps > 0) lines.push(`已完成 ${state.steps} 步（本会话）。`)
    if (state.current) {
      lines.push(formatObservation(state.current))
    } else if (windows) {
      lines.push(formatWindows({ windows, foreground: 0 }))
    } else {
      lines.push('当前没有有效观察；请调用 observe。')
    }
    return {
      ok: false,
      code,
      state_id: state.current?.stateId,
      text: lines.join('\n'),
    }
  }

  /**
   * Resolve the target window id for an action.
   * @param {any} args
   * @param {any} state
   * @param {boolean} [allowMissingState]
   */
  async #resolveWindow(args, state, allowMissingState = false) {
    if (args.window !== undefined) {
      if (!Number.isInteger(args.window) || args.window <= 0) {
        throw new ComputerError('INVALID_ARGS', 'window 必须是正整数 hwnd（来自 windows/observe）。')
      }
      return args.window
    }
    if (state.current?.window?.id) return state.current.window.id
    if (state.lastWindow) return state.lastWindow
    const result = await this.backend.request('windows')
    if (!result.foreground) {
      throw new ComputerError('NO_FOREGROUND', '没有前台窗口；请先调用 windows 选择一个窗口。')
    }
    if (!allowMissingState) return result.foreground
    return result.foreground
  }
}
