/** Computer-use orchestration: state epoch, window guards, backend transport. */

import { readFileSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { BackendClient } from './backend/client.js'
import { BackendError, ComputerError, errorText } from './core/errors.js'
import { createAgentState, acceptObservation, checkAction } from './core/state.js'
import { diffNodes, formatDiff, formatObservation, formatWindows } from './core/tree.js'
import { validateArgs, WRITE_ACTIONS } from './definition.js'
import { OverlayStatus } from './overlay.js'
import { AppPermissions, appKeyOf } from './permissions.js'

const INPUT_METHODS = new Set(['input', 'activate', 'launch'])
const ABORT_MESSAGE = '调用已取消。已送达的输入可能已改变界面，请重新 observe。'
const SHOTS_ROOT = join(tmpdir(), 'dsh-computer-use', 'shots')
const SHOT_TTL_MS = 24 * 60 * 60 * 1000

function isRelevantWindow(window, target) {
  return window.title || window.foreground || window.isDialog || (target?.pid !== undefined && window.pid === target.pid)
}

function newWindowsSince(before, windows) {
  const beforeIds = new Set((before.windows ?? []).map(item => item.id))
  return (windows ?? []).filter(item => !beforeIds.has(item.id) && isRelevantWindow(item, before.window))
}

function approval(code, zh, en, target, whyZh = '', whyEn = '') {
  const suffix = target ? ` (${String(target).slice(0, 160)})` : ''
  const reason = `需要你的确认：${zh}${suffix}${whyZh ? `。${whyZh}` : ''}`
  return {
    code,
    reason,
    displayReason: {
      en: `Approval required: ${en}${suffix}${whyEn ? `. ${whyEn}` : ''}`,
      zh: reason,
    },
  }
}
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
    this.stopController = new AbortController()
    this.resumePending = null
    this.observationEpoch = 0
    this.overlayRevision = 0
    this.pendingApproval = null
    this.control = null
    this.restoreForeground = typeof options.restoreForeground === 'function'
      ? () => options.restoreForeground() !== false
      : () => options.restoreForeground === true
    this.shouldAttachScreenshot = typeof options.shouldAttachScreenshot === 'function'
      ? () => options.shouldAttachScreenshot() !== false
      : () => true
    this.attachScreenshot = options.attachScreenshot
    this.previewWindows = new Map()
    this.previewCache = new Map()
    this.previewPending = new Map()
    this.previewInfo = new Map()
    this.permissions = new AppPermissions(options.permissionsFile)
    this.apps = new Map()
    this.windowApps = new Map()
    this.shots = join(SHOTS_ROOT, randomUUID())
    /** @type {WeakMap<object, ReturnType<typeof createAgentState>>} */
    this.states = new WeakMap()
    this.anonymous = createAgentState()
  }

  /**
   * @param {any} agent
   */
  stateFor(agent) {
    const hasAgent = agent && typeof agent === 'object'
    let state = hasAgent ? this.states.get(agent) : this.anonymous
    if (hasAgent && !state) {
      state = createAgentState()
      this.states.set(agent, state)
    }
    if (state.observationEpoch !== this.observationEpoch) {
      state.observationEpoch = this.observationEpoch
      state.current = null
      state.lastWindow = undefined
    }
    return state
  }

  get stopped() {
    return this.stopController.signal.aborted
  }

  /** Stop the backend. */
  async dispose() {
    await this.backend.dispose()
    this.previewWindows.clear()
    this.previewCache.clear()
    this.previewPending.clear()
    this.previewInfo.clear()
    rmSync(this.shots, { recursive: true, force: true })
  }

  #sessionKey(exec) {
    const id = exec?.agent?.session?.id
    return typeof id === 'string' && id.length > 0 ? id : null
  }

  #rememberPreviewWindow(exec, state, action) {
    const key = this.#sessionKey(exec)
    if (!key) return
    const windowId = state?.current?.window?.id ?? state?.lastWindow
    if (!Number.isInteger(windowId)) return
    this.previewWindows.set(key, windowId)
    this.previewInfo.set(key, {
      window: windowId,
      title: state?.current?.window?.title ?? this.previewInfo.get(key)?.title ?? '',
      action: typeof action === 'string' ? action : '',
      at: Date.now(),
    })
  }

  /**
   * Current preview facts for one session (window title, last action, time).
   * @param {string} sessionId
   */
  previewStatus(sessionId) {
    if (typeof sessionId !== 'string' || !this.previewWindows.has(sessionId)) return null
    const info = this.previewInfo.get(sessionId)
    if (!info) return null
    return { ...info, hasPreview: true }
  }

  /** Most recently operated session with a live preview, or null when stale. */
  latestPreviewInfo() {
    let best = null
    for (const [sessionId, info] of this.previewInfo) {
      if (!this.previewWindows.has(sessionId)) continue
      if (!best || info.at > best.at) best = { ...info, sessionId }
    }
    if (!best || Date.now() - best.at > 10 * 60 * 1000) return null
    return best
  }

  #rememberApp(window) {
    const key = appKeyOf(window)
    if (!key) return
    const previous = this.apps.get(key)
    this.apps.set(key, {
      title: typeof window.title === 'string' && window.title ? window.title : previous?.title ?? '',
      lastSeenAt: Date.now(),
    })
  }

  #permissionOf(window) {
    return this.permissions.get(appKeyOf(window))
  }

  /** Applications this activation has seen, merged with stored permissions. */
  listApps() {
    const result = new Map()
    for (const [key, app] of this.apps) {
      result.set(key, { key, title: app.title, lastSeenAt: app.lastSeenAt, permission: this.permissions.get(key) })
    }
    for (const [key, permission] of this.permissions.entries()) {
      if (!result.has(key)) result.set(key, { key, title: '', lastSeenAt: 0, permission })
    }
    return [...result.values()].sort((left, right) => (right.lastSeenAt - left.lastSeenAt) || left.key.localeCompare(right.key))
  }

  /**
   * Set one application's permission ('ask' | 'allow' | 'deny').
   * @param {string} key
   * @param {string} permission
   */
  setAppPermission(key, permission) {
    const normalized = typeof key === 'string' ? key.trim().toLowerCase() : ''
    const outcome = this.permissions.set(normalized, String(permission ?? ''))
    return { ...outcome, apps: this.listApps() }
  }

  /**
   * Latest live preview frame for one session (PNG bytes), captured on demand.
   * Returns null until the session has observed a window or when capture fails.
   * @param {string} sessionId
   */
  async preview(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    const windowId = this.previewWindows.get(sessionId)
    if (!Number.isInteger(windowId)) return null
    const cached = this.previewCache.get(sessionId)
    if (cached && Date.now() - cached.at < 1000) return cached.png
    const pending = this.previewPending.get(sessionId)
    if (pending) return pending
    const task = (async () => {
      try {
        mkdirSync(this.shots, { recursive: true })
        const path = join(this.shots, `preview-${randomUUID()}.png`)
        await this.backend.request('screenshot', {
          windowId,
          outPath: path,
          grid: false,
          gridSize: 200,
          region: undefined,
          scale: 0.5,
        }, 8_000)
        const png = readFileSync(path)
        rmSync(path, { force: true })
        this.previewCache.set(sessionId, { at: Date.now(), png })
        if (this.previewCache.size > 16) {
          const oldest = this.previewCache.keys().next().value
          if (oldest !== undefined) this.previewCache.delete(oldest)
        }
        return png
      } catch {
        this.previewWindows.delete(sessionId)
        this.previewCache.delete(sessionId)
        return null
      } finally {
        this.previewPending.delete(sessionId)
      }
    })()
    this.previewPending.set(sessionId, task)
    return task
  }

  /** The host's turn ended: leave a persistent completion receipt on the desktop. */
  async turnEnded(sessionId, cancelled = false) {
    if (this.control && sessionId === this.control.sessionId) {
      this.control.controller.abort(new ComputerError('ABORTED', ABORT_MESSAGE))
      this.control = null
    }
    if (this.stopped) return
    const active = this.lastAgent?.session?.id
    if (sessionId && active && sessionId !== active) return
    this.overlayRevision += 1
    this.pendingApproval = null
    await this.overlay.turnEnded(cancelled)
  }

  /** A new user turn may resume after an overlay stop. */
  turnStarted(sessionId) {
    const active = this.lastAgent?.session?.id
    if (!this.stopped || this.resumePending || (active && sessionId !== active)) return
    this.resumePending = this.backend.request('overlay/resume').then(
      () => { this.stopController = new AbortController() },
      (error) => { this.logger(`overlay resume: ${error instanceof Error ? error.message : String(error)}`) },
    ).finally(() => { this.resumePending = null })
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
    if (validateArgs(args)) return null
    if (action === 'launch') {
      return approval('launch', '启动程序或打开资源', 'launch', [args.app, ...(args.args ?? [])].join(' '),
        '被启动的程序可以访问你的桌面与文件', 'A launched program can access your desktop and files')
    }
    if (!['click', 'double_click', 'right_click', 'drag', 'type', 'set_value', 'key', 'perform_action'].includes(action)) return null
    const state = this.stateFor(agent)
    const snapshot = state.current
    if (snapshot?.stateId !== args.state_id) return null
    if (this.#permissionOf(snapshot.window) === 'allow') return null
    const node = args.element === undefined
      ? snapshot.nodes?.find(item => item.focused)
      : snapshot.nodes?.[args.element - 1]
    const windowTitle = snapshot.window?.title ?? ''
    if (node?.isPassword && ['type', 'set_value', 'key', 'perform_action'].includes(action)) {
      return approval('password', '操作密码字段', 'access password field', windowTitle,
        '输入的内容可能被该窗口读取，请确认这是你信任的界面', 'Text you type can be read by this window; confirm it is trusted')
    }
    if (['click', 'double_click', 'right_click', 'drag'].includes(action) && args.element === undefined) {
      return approval('coordinates', '操作未识别的屏幕坐标', 'act at unrecognized coordinates', windowTitle,
        '该位置没有对应的可识别元素，可能点到意想不到的控件', 'No recognized element is at this point; it may hit an unintended control')
    }
    const keys = (args.keys ?? []).flatMap(key => key.toLowerCase().split('+')).map(key => key.trim()).filter(Boolean)
    if (action === 'key' && (['enter', 'return', 'delete', 'del'].includes(keys.at(-1)) ||
        ((keys.includes('ctrl') || keys.includes('control')) && keys.at(-1) === 's'))) {
      return approval('shortcut', '使用提交、保存或删除按键', 'submit, save or delete with shortcut', windowTitle,
        '该快捷键可能提交表单、保存文件或删除内容', 'This shortcut may submit, save, or delete')
    }
    if (action === 'type' && !node) {
      return approval('unknown_input', '向未识别的输入字段写入内容', 'type into an unidentified field', windowTitle,
        '没有识别到输入框，文字可能进入错误的位置', 'No input field was identified; the text may land in the wrong place')
    }
    const hit = APPROVAL_PATTERNS.find(item => item.re.test([node?.name, node?.automationId, windowTitle].filter(Boolean).join('\n')))
    if (!hit) return null
    return approval(hit.code, hit.label, hit.en, node?.name || windowTitle,
      '目标名称或窗口标题包含敏感操作关键词，请确认这是你想做的操作', 'The target name or window title matched a sensitive-action keyword; confirm this is intended')
  }

  async overlayWaiting(exec, detail) {
    await this.resumePending
    if (this.stopped || exec.signal?.aborted) return
    if (!this.#canControl(exec) || (this.pendingApproval && !this.#matchesApproval(exec))) return
    this.lastAgent = exec.agent ?? null
    this.overlayRevision += 1
    this.pendingApproval = exec
    await this.overlay.waiting(detail)
  }

  #matchesApproval(exec) {
    const pending = this.pendingApproval
    if (!pending) return false
    if (pending === exec) return true
    const pendingCall = pending.callId ?? pending.id
    return pendingCall !== undefined && pendingCall === (exec.callId ?? exec.id) && pending.agent === exec.agent
  }

  /**
   * A denied approval never executes the tool body, so the normal after/failed
   * path does not run. Surface that denial on the overlay from `tools/result`.
   * @param {any} exec
   * @param {any} result
   */
  async onComputerResult(exec, result) {
    if (this.stopped || !this.#matchesApproval(exec)) return
    this.pendingApproval = null
    await this.overlay.approvalEnded(exec.signal?.aborted, result?.isError, result?.error?.message)
  }

  /**
   * The overlay stop button cancels the current turn and holds further
   * computer calls until the next user turn.
   */
  async #onOverlayStop() {
    if (this.stopped) return
    this.stopController.abort(new ComputerError('ABORTED', ABORT_MESSAGE))
    this.observationEpoch += 1
    this.overlayRevision += 1
    this.pendingApproval = null
    this.control = null
    const agent = this.lastAgent
    const receipt = this.overlay.stopRequested()
    try {
      if (agent && typeof agent.cancel === 'function') {
        await agent.cancel({ kind: 'user' })
      }
    } catch (error) {
      this.logger(`overlay stop: cancel failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    await receipt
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
    await this.resumePending
    if (exec.signal?.aborted) throw new ComputerError('ABORTED', ABORT_MESSAGE)
    if (this.stopped) {
      return { ok: false, code: 'PAUSED', text: '用户已停止；后续 computer 调用已暂停。在当前会话发送新消息即可恢复。' }
    }
    const state = this.stateFor(exec.agent)
    const appKey = appKeyOf(state.current?.window)
    if (appKey && this.permissions.get(appKey) === 'deny' && action !== 'diagnose' && action !== 'windows') {
      return this.#failure('APP_DENIED', `应用 ${appKey} 已被设为「拒绝」；请在 Plugins → 电脑操作（Windows）的配置页把应用权限改为「询问」或「允许」。`, state)
    }
    const writes = WRITE_ACTIONS.has(action)
    if (writes && (!this.#canControl(exec) || (this.pendingApproval && !this.#matchesApproval(exec)))) {
      return this.#failure('DESKTOP_BUSY', '另一个调用正在控制桌面或等待审批。请在它结束后重试。', state)
    }
    if (writes) {
      this.control ??= { owner: this.#ownerFor(exec), sessionId: exec.agent?.session?.id, controller: new AbortController(), lastUse: Date.now(), active: false }
      if (this.control.active) return this.#failure('DESKTOP_BUSY', '桌面动作仍在执行。请等待回执后重试。', state)
      this.control.active = true
    }
    const control = writes ? this.control : null
    const observationEpoch = this.observationEpoch
    const approved = this.#matchesApproval(exec)
    if (approved) this.pendingApproval = null
    const overlayRevision = this.pendingApproval || !this.#canControl(exec) || (!writes && this.control?.active)
      ? null : ++this.overlayRevision
    if (overlayRevision !== null) this.lastAgent = exec.agent ?? null
    const signal = AbortSignal.any([this.stopController.signal, control?.controller.signal, exec.signal].filter(Boolean))
    const assertActive = () => {
      if (signal.aborted) throw new ComputerError('ABORTED', ABORT_MESSAGE)
    }
    const request = async (method, params, timeoutMs) => {
      assertActive()
      try {
        const payload = method === 'input' ? { ...params, approved } : params
        const result = await this.backend.request(method, payload, timeoutMs, { signal, guardInput: INPUT_METHODS.has(method) })
        assertActive()
        return result
      } catch (error) {
        assertActive()
        throw error
      }
    }

    try {
      if (overlayRevision !== null) await this.overlay.acting(action, args, state)
      assertActive()
      const result = await this.#dispatch(action, args, state, request, signal)
      this.#rememberPreviewWindow(exec, state, action)
      this.#rememberApp(state?.current?.window)
      assertActive()
      if (overlayRevision === this.overlayRevision) await this.overlay.after(action, args, state, result)
      return result
    } catch (error) {
      if (signal.aborted) error = new ComputerError('ABORTED', ABORT_MESSAGE)
      if (observationEpoch === this.observationEpoch) {
        if (error.code === 'WINDOW_GONE') {
          this.#forgetWindow(state, args.window ?? state.current?.window?.id ?? state.lastWindow)
          const key = this.#sessionKey(exec)
          if (key) {
            this.previewWindows.delete(key)
            this.previewCache.delete(key)
            this.previewInfo.delete(key)
          }
        }
        if (['ABORTED', 'POINTER_MOVED', 'BACKEND_TIMEOUT', 'INPUT_PARTIAL'].includes(error.code)) state.current = null
      }
      if (overlayRevision === this.overlayRevision) await this.overlay.failed(action, args, state, error)
      throw error
    } finally {
      if (control) {
        control.active = false
        control.lastUse = Date.now()
      }
    }
  }

  #ownerFor(exec) {
    return exec.agent?.session?.id ?? exec.agent ?? this.anonymous
  }

  #canControl(exec) {
    if (this.control && !this.control.active && Date.now() - this.control.lastUse > 120_000) {
      this.control = null
    }
    return !this.control || this.control.owner === this.#ownerFor(exec)
  }

  /**
   * @param {string} action
   * @param {any} args
   * @param {any} state
   */
  async #dispatch(action, args, state, request, signal) {
    switch (action) {
      case 'observe':
        return this.#observe(args, state, request)
      case 'windows':
        return this.#windows(state, request)
      case 'activate':
        return this.#activate(args, state, request)
      case 'screenshot':
        return this.#screenshot(args, state, request)
      case 'zoom':
        return this.#screenshot({ ...args, scale: args.scale ?? 2 }, state, request)
      case 'diagnose':
        return this.#diagnose(request)
      case 'wait':
        await delay(args.duration_ms, undefined, { signal })
        return { ok: true, text: `已等待 ${args.duration_ms} ms；需要确认界面变化时请 observe。` }
      case 'launch':
        return this.#launch(args, state, request)
      default:
        return this.#stateChanging(action, args, state, request)
    }
  }

  /**
   * @param {any} args
   * @param {any} state
   */
  async #observe(args, state, request) {
    const window = await this.#resolveWindow(args, state, request)
    const maxNodes = clampInt(args.max_nodes, 800, 50, 2000)
    const maxDepth = clampInt(args.max_depth, 30, 2, 60)
    const result = await request('ax', {
      windowId: window,
      maxNodes,
      maxDepth,
      includeOffscreen: args.include_offscreen === true,
    })
    if (this.#permissionOf(result.window) === 'deny') {
      return this.#failure('APP_DENIED', `应用 ${appKeyOf(result.window)} 已被设为「拒绝」；请在 Plugins → 电脑操作（Windows）的配置页把应用权限改为「询问」或「允许」。`, state)
    }
    const snapshot = acceptObservation(state, result)
    const observedKey = appKeyOf(result.window)
    if (observedKey) this.windowApps.set(result.window.id, observedKey)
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
  async #launch(args, state, request) {
    const app = String(args.app ?? '').trim()
    if (!app) throw new ComputerError('INVALID_ARGS', 'launch 需要非空 app。')
    const appArgs = Array.isArray(args.args) ? args.args.map(item => String(item)) : []
    const result = await request('launch', { app, args: appArgs }, 30_000)
    state.current = null
    state.lastWindow = undefined
    const lines = [`launched ${result.app} (foreground=${result.foreground})`, formatWindows(result)]
    return { ok: true, text: lines.join('\n') }
  }

  /** @param {any} state */
  async #windows(state, request) {
    const result = await request('windows')
    const all = result.windows ?? []
    for (const window of all) {
      const key = appKeyOf(window)
      if (key) this.windowApps.set(window.id, key)
      if (this.#permissionOf(window) !== 'deny') this.#rememberApp(window)
    }
    const allowed = all.filter(window => this.#permissionOf(window) !== 'deny')
    const live = new Set(allowed.map(item => item.id))
    state.blockedWindows = state.blockedWindows.filter(item => live.has(item.id))
    const windows = allowed.filter(window => isRelevantWindow(window))
    const lines = [formatWindows({ ...result, windows })]
    if (state.blockedWindows?.length) {
      lines.push(`pending_new_window: ${state.blockedWindows.map(item => `hwnd=${item.id} "${item.title}"`).join('; ')} — 需要先 observe`)
    }
    return { ok: true, count: windows.length, text: lines.join('\n') }
  }

  /**
   * @param {any} args
   * @param {any} state
   */
  async #activate(args, state, request) {
    const window = await this.#resolveWindow(args, state, request)
    const windowKey = this.windowApps.get(window)
    if (windowKey && this.permissions.get(windowKey) === 'deny') {
      return this.#failure('APP_DENIED', `应用 ${windowKey} 已被设为「拒绝」；请在配置页把应用权限改为「询问」或「允许」。`, state)
    }
    const result = await request('activate', { windowId: window })
    state.current = null
    state.lastWindow = undefined
    if (result.foreground !== window) {
      return this.#failure('FOCUS_FAILED', `无法激活 hwnd=${window}，当前前台 hwnd=${result.foreground ?? 0}。请重新 observe。`, state)
    }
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
  async #screenshot(args, state, request) {
    const window = await this.#resolveWindow(args, state, request)
    const shotKey = appKeyOf(state.current?.window) || this.windowApps.get(window)
    if (shotKey && this.permissions.get(shotKey) === 'deny') {
      return this.#failure('APP_DENIED', `应用 ${shotKey} 已被设为「拒绝」；请在配置页把应用权限改为「询问」或「允许」。`, state)
    }
    let region = Array.isArray(args.region) ? args.region : undefined
    if (!region && Number.isInteger(args.element)) {
      const observed = state.current
      if (!observed || (args.window !== undefined && args.window !== observed.window?.id)) {
        return this.#failure('NO_OBSERVATION', 'screenshot(element) 需要先 observe 这个窗口。', state)
      }
      const node = observed.nodes?.[args.element - 1]
      if (!node || !Array.isArray(node.bbox)) {
        return this.#failure('STALE_STATE', `元素 ${args.element} 不在最新观察里；请重新 observe。`, state)
      }
      const bounds = Array.isArray(observed.window?.bounds) ? observed.window.bounds : [0, 0, 0, 0]
      const margin = 12
      const left = Math.max(0, node.bbox[0] - bounds[0] - margin)
      const top = Math.max(0, node.bbox[1] - bounds[1] - margin)
      const width = Math.min(bounds[2] - left, node.bbox[2] + margin * 2)
      const height = Math.min(bounds[3] - top, node.bbox[3] + margin * 2)
      if (width > 0 && height > 0) region = [left, top, width, height]
    }
    mkdirSync(this.shots, { recursive: true })
    this.#pruneShots()
    const path = join(this.shots, `${randomUUID()}.png`)
    const result = await request('screenshot', {
      windowId: window,
      outPath: path,
      grid: args.grid === true,
      gridSize: args.grid_size ?? 200,
      region,
      scale: args.scale ?? 1,
    })
    let image
    if (this.attachScreenshot && this.shouldAttachScreenshot() && result.bytes <= 2_000_000) {
      try {
        const stored = await this.attachScreenshot({ data: readFileSync(path), mediaType: 'image/png', name: 'screenshot.png' })
        if (stored) {
          const { attachmentId, mediaType, bytes, width, height } = stored
          image = { attachmentId, mediaType, bytes, width, height }
        }
      } catch (error) {
        this.logger(`screenshot attachment: ${error.message}`)
      }
    }
    const next = image ? '附图可用于检查界面。' : '使用 read_image 的 file_path 参数查看截图。'
    return {
      ok: true,
      window,
      image_path: path,
      image,
      text: `screenshot=${path}\nsize=${result.width}x${result.height} bytes=${result.bytes} grid=${result.grid ? result.gridSize : 'off'} scale=${result.scale ?? 1}${Array.isArray(result.region) ? ` region=${result.region.join(',')}` : ''}\n${next} 坐标使用窗口相对物理像素。截图不会自动刷新 state_id。`,
    }
  }

  #pruneShots() {
    const cutoff = Date.now() - SHOT_TTL_MS
    try {
      const files = readdirSync(this.shots).map(name => {
        const path = join(this.shots, name)
        return { path, time: statSync(path).mtimeMs }
      }).sort((a, b) => b.time - a.time)
      for (const [index, file] of files.entries()) {
        if (index >= 49 || file.time < cutoff) rmSync(file.path, { force: true })
      }
      for (const entry of readdirSync(SHOTS_ROOT, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/.test(entry.name)) continue
        const path = join(SHOTS_ROOT, entry.name)
        if (path !== this.shots && statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true })
      }
    } catch (error) {
      this.logger(`screenshot cleanup: ${error.message}`)
    }
  }

  async #diagnose(request) {
    const report = await request('diagnose')
    return { ok: true, text: `diagnose:\n${JSON.stringify(report, null, 2)}` }
  }

  /**
   * @param {any} args
   * @param {any} state
   */
  /**
   * One state-changing action.
   * @param {string} action
   * @param {any} args
   * @param {any} state
   */
  async #stateChanging(action, args, state, request) {
    if (state.blockedWindows?.length) {
      return this.#failure('NEW_WINDOW', `检测到尚未处理的新窗口：${state.blockedWindows.map(item => `hwnd=${item.id} "${item.title}"`).join('; ')}。动作已中止，未注入任何输入；请先 observe 该窗口。`, state)
    }
    if (!state.current) {
      return this.#failure('NO_OBSERVATION', '还没有观察过任何窗口。请先调用 observe，再按返回的 state_id 和元素编号操作。', state)
    }
    if (args.window !== undefined && args.window !== state.current.window?.id) {
      return this.#failure('STALE_STATE', `window=${args.window} 与当前观察的 hwnd=${state.current.window?.id} 不一致；请先 observe 该窗口。`, state)
    }

    if (['click', 'double_click', 'right_click', 'perform_action', 'move', 'drag'].includes(action)) requireSingleTarget(args, false)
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

    const check = checkAction(state, { stateId: args.state_id, element: args.element, elementId: args.element_id })
    if (!check.ok) return this.#failure(check.code, check.message, state)

    const event = this.#buildEvent(action, args, check.node)
    const before = state.current
    const response = await request('input', {
      windowId: before.window.id,
      treeHash: before.treeHash,
      knownWindowIds: (before.windows ?? []).map(item => item.id),
      maxNodes: before.maxNodes,
      maxDepth: before.maxDepth,
      includeOffscreen: before.includeOffscreen,
      elementIndex: args.element,
      elementRole: check.node?.role,
      elementId: check.node?.elementId,
      windowPid: before.window.pid,
      windowGeneration: before.window.generation,
      backendPid: before.window.backendPid,
      windowBounds: before.window.bounds,
      restoreForeground: this.restoreForeground(),
      event,
    }, 60_000)

    if (!response.ok) {
      return this.#backendFailure(response, state, action)
    }

    state.steps += 1
    state.blockedWindows = newWindowsSince(before, response.after?.windows ?? response.windows)
    if (!response.after) {
      this.#forgetWindow(state, before.window.id)
      const windows = response.windows ? `\n${formatWindows({ windows: response.windows, foreground: response.foreground })}` : ''
      return {
        ok: args.expect !== 'no_change',
        code: args.expect === 'no_change' ? 'EXPECTATION_UNVERIFIED' : undefined,
        via: response.via,
        dispatched: response.dispatched ?? true,
        verified: false,
        verification: response.observationCode === 'WINDOW_GONE' ? 'target_window_closed' : 'observation_unavailable',
        text: `action=${action} via=${response.via} 已送达。操作后未取得目标窗口的新观察，请先 observe。\n${response.observationError ?? ''}${windows}`,
      }
    }
    const after = acceptObservation(state, response.after)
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
        dispatched: response.dispatched ?? true,
        verified: true,
        verification: 'tree_changed',
        text: `Error: [EXPECTATION_FAILED] 你声明 expect=no_change，但界面发生了变化（+${diff.added.length} -${diff.removed.length} ~${diff.changed}）。\n${this.#actionText(action, args, check.node, response, before, after, diff, changed)}`,
      }
    }
    return {
      ok: true,
      state_id: after.stateId,
      window: after.window?.id,
      changed,
      via: response.via,
      dispatched: response.dispatched ?? true,
      verified: changed || args.expect === 'no_change',
      verification: changed ? 'tree_changed' : 'tree_unchanged',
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
      case 'move':
        return { type: 'move', ...point }
      case 'drag':
        return { type: 'drag', ...point, toX: args.to_x, toY: args.to_y, button: args.button ?? 'left' }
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
    if (response.foregroundChanged) lines.push(`foreground_restored=${response.foregroundRestored === true}`)
    if (response.cursor) lines.push(`cursor=(${response.cursor.join(',')})`)
    const newWindows = newWindowsSince(before, after.windows)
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
        text: `Error: [${response.code}] ${response.message}\n已刷新观察，最新 state_id=${latest.stateId}。\n${formatObservation(latest)}`,
      }
    }
    if (response.code === 'NEW_WINDOW' && response.window) {
      state.blockedWindows = response.newWindows ?? [response.window]
      state.current = null
      return this.#failure(response.code, response.message, state, response.windows)
    }
    if (response.code === 'WINDOW_GONE') {
      this.#forgetWindow(state, state.current?.window?.id ?? state.lastWindow)
      return this.#failure(response.code, response.message, state)
    }
    return this.#failure(response.code ?? 'ACTION_FAILED', response.message ?? `${action} 失败。`, state)
  }

  #forgetWindow(state, window) {
    if (state.current?.window?.id === window) state.current = null
    if (state.lastWindow === window) state.lastWindow = undefined
    state.blockedWindows = state.blockedWindows.filter(item => item.id !== window)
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
   * @param {Function} request
   */
  async #resolveWindow(args, state, request) {
    if (args.window !== undefined) {
      if (!Number.isInteger(args.window) || args.window <= 0) {
        throw new ComputerError('INVALID_ARGS', 'window 必须是正整数 hwnd（来自 windows/observe）。')
      }
      return args.window
    }
    if (state.current?.window?.id) return state.current.window.id
    if (state.lastWindow) return state.lastWindow
    const result = await request('windows')
    if (!result.foreground) {
      throw new ComputerError('NO_FOREGROUND', '没有前台窗口；请先调用 windows 选择一个窗口。')
    }
    return result.foreground
  }
}
