/** Resident PowerShell backend client over a JSON-line stdio protocol. */

import { spawn } from 'node:child_process'
import { mkdtempSync, rmdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { BackendError } from '../core/errors.js'

/**
 * @typedef {object} BackendClientOptions
 * @property {string} scriptPath absolute path to backend.ps1
 * @property {string} [cwd]
 * @property {string} [command]
 * @property {string[]} [args]
 * @property {number} [timeoutMs]
 * @property {number} [startTimeoutMs]
 * @property {boolean} [autoRestartOnChange]
 * @property {(line:string)=>void} [logger]
 * @property {()=>void} [onOverlayStop]
 */

/** Default deadline for one backend request. */
const DEFAULT_TIMEOUT_MS = 60_000
/** Default startup deadline: helper compilation and UIA load happen before ready. */
const DEFAULT_START_TIMEOUT_MS = 30_000

/**
 * One resident backend process. Requests are serialized so two Agents can never
 * inject input concurrently on the shared desktop.
 */
export class BackendClient {
  /** @param {BackendClientOptions} options */
  constructor(options) {
    this.scriptPath = options.scriptPath
    this.cwd = options.cwd ?? undefined
    this.command = options.command ?? defaultPowerShell()
    this.args = options.args ?? []
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS
    this.autoRestartOnChange = options.autoRestartOnChange ?? true
    this.logger = options.logger ?? (() => {})
    this.onOverlayStop = options.onOverlayStop ?? null

    /** @type {import('node:child_process').ChildProcess | null} */
    this.child = null
    this.childExited = false
    this.disposed = false
    this.childStop = null
    this.scriptMtime = 0
    this.readyInfo = null
    this.nextId = 0
    this.pending = new Map()
    this.stderr = ''
    this.queue = Promise.resolve()
    /** @type {{resolve:()=>void,reject:(error:Error)=>void} | null} */
    this.readyDeferred = null
  }

  /** @returns {string} captured stderr tail for diagnostics */
  get stderrTail() {
    return this.stderr.slice(-16_384)
  }

  /**
   * Send one request, serialized behind all previous requests.
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {number} [timeoutMs]
   * @returns {Promise<any>}
   */
  request(method, params = {}, timeoutMs = this.timeoutMs, { signal, guardInput = false } = {}) {
    const run = () => this.#requestNow(method, params, timeoutMs, signal, guardInput)
    const task = this.queue.then(run, run)
    this.queue = task.then(() => undefined, () => undefined)
    if (!signal) return task
    if (signal.aborted) return Promise.reject(signal.reason)
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      task.then(resolve, reject).then(
        () => signal.removeEventListener('abort', abort),
        () => signal.removeEventListener('abort', abort),
      )
    })
  }

  /** Start the process and wait for its ready line. */
  async start() {
    if (this.disposed) throw new BackendError('BACKEND_STOPPED', '后端已关闭。')
    await this.childStop
    if (this.disposed) throw new BackendError('BACKEND_STOPPED', '后端已关闭。')
    if (this.child && !this.childExited) return
    this.childExited = false
    this.stderr = ''
    this.scriptMtime = statSync(this.scriptPath).mtimeMs

    const child = spawn(this.command, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath, ...this.args], {
      cwd: this.cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, DSH_COMPUTER_USE_BACKEND: '1' },
    })
    this.child = child
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdin?.setDefaultEncoding?.('utf8')
    child.stderr?.on('data', (chunk) => {
      this.stderr = (this.stderr + String(chunk)).slice(-32_768)
    })
    const onExit = (error) => {
      if (this.child !== child) return
      this.childExited = true
      this.child = null
      this.readyInfo = null
      this.readyDeferred?.reject(error)
      this.readyDeferred = null
      this.#failAll(error)
    }
    child.on('error', (error) => onExit(new BackendError('BACKEND_SPAWN_FAILED', error.message)))
    child.on('exit', (code, signal) => {
      const suffix = this.stderrTail ? `\n${this.stderrTail.trim()}` : ''
      onExit(new BackendError('BACKEND_EXITED', `PowerShell 后端已退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})。${suffix}`))
    })
    if (child.stdin) child.stdin.on('error', () => {})
    if (child.stdout) {
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
      lines.on('line', (line) => { if (this.child === child) this.#onLine(line) })
    }

    const ready = new Promise((resolve, reject) => {
      this.readyDeferred = { resolve, reject }
    })
    const timer = setTimeout(() => {
      this.readyDeferred?.reject(new BackendError('BACKEND_START_TIMEOUT', `后端在 ${this.startTimeoutMs}ms 内没有就绪。${this.stderrTail.trim()}`))
      this.readyDeferred = null
      void this.stop().catch(error => this.logger(error.message))
    }, this.startTimeoutMs)
    timer.unref?.()
    try {
      await ready
    } finally {
      clearTimeout(timer)
    }
  }

  /** Stop the process and reject pending requests. */
  async stop() {
    if (this.childStop) return this.childStop
    const error = new BackendError('BACKEND_STOPPED', '后端已停止。')
    this.#failAll(error)
    const child = this.child
    this.child = null
    this.readyDeferred?.reject(error)
    this.readyDeferred = null
    this.readyInfo = null
    if (!child) return
    if (child.exitCode !== null || child.signalCode !== null) return
    this.childStop = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new BackendError('BACKEND_STOP_FAILED', '旧后端尚未退出，已禁止启动第二个后端。')), 5_000)
      child.once('exit', () => {
        clearTimeout(timer)
        this.childStop = null
        resolve()
      })
      try { child.kill() } catch (error) { this.logger(`backend stop: ${error.message}`) }
    })
    return this.childStop
  }

  /** Permanently dispose this client. */
  async dispose() {
    this.disposed = true
    await this.stop()
  }

  /** @param {string} line */
  #onLine(line) {
    const text = line.replace(/^\uFEFF/, '').trim()
    if (!text) return
    let message
    try {
      message = JSON.parse(text)
    } catch {
      this.stderr = `${this.stderr}\n[stdout] ${text}`.slice(-32_768)
      return
    }
    if (message?.type === 'ready') {
      this.readyInfo = message
      const deferred = this.readyDeferred
      this.readyDeferred = null
      deferred?.resolve()
      return
    }
    if (message?.type === 'overlay/stop') {
      try { this.onOverlayStop?.() } catch (error) {
        this.logger(`[computer-use overlay] stop callback failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    if (typeof message?.id !== 'number') {
      this.logger(`[computer-use backend] ${text}`)
      return
    }
    const entry = this.pending.get(message.id)
    if (!entry) return
    this.pending.delete(message.id)
    clearTimeout(entry.timer)
    entry.abort?.()
    if (message.ok) {
      entry.resolve(message.result)
    } else {
      const error = message.error ?? {}
      entry.reject(new BackendError(error.code ?? 'BACKEND_ERROR', error.message ?? '后端返回失败。', error.data))
    }
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {number} timeoutMs
   */
  async #requestNow(method, params, timeoutMs, signal, guardInput) {
    if (this.disposed) throw new BackendError('BACKEND_STOPPED', '后端已关闭。')
    signal?.throwIfAborted()
    await this.#ensureStarted()
    signal?.throwIfAborted()
    const child = this.child
    if (!child || !child.stdin || this.childExited) {
      throw new BackendError('BACKEND_NOT_RUNNING', 'PowerShell 后端未运行。')
    }
    const inputGuard = guardInput ? mkdtempSync(join(tmpdir(), 'dsh-cu-input-')) : null
    let guardRemoved = false
    const removeGuard = () => {
      if (!inputGuard || guardRemoved) return
      try {
        rmdirSync(inputGuard)
        guardRemoved = true
      } catch (error) {
        this.logger(`[computer-use] input guard cleanup: ${error.message}`)
      }
    }
    signal?.addEventListener('abort', removeGuard, { once: true })
    try {
      signal?.throwIfAborted()
      const result = await this.#exchange(child, method, inputGuard ? { ...params, inputGuard } : params, timeoutMs, signal)
      signal?.throwIfAborted()
      return result
    } catch (error) {
      if (error.code === 'BACKEND_TIMEOUT') {
        removeGuard()
        await this.stop().catch(stopError => this.logger(stopError.message))
      }
      throw error
    } finally {
      signal?.removeEventListener('abort', removeGuard)
      removeGuard()
    }
  }

  #exchange(child, method, params, timeoutMs, signal) {
    const id = ++this.nextId
    const promise = new Promise((resolve, reject) => {
      const abort = () => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        clearTimeout(entry.timer)
        entry.abort?.()
        if (typeof child.kill === 'function' && typeof child.once === 'function') {
          void this.stop().catch(error => this.logger(`backend cancel: ${error.message}`))
        }
        reject(signal.reason)
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        signal?.removeEventListener('abort', abort)
        reject(new BackendError('BACKEND_TIMEOUT', `后端请求 ${method} 超过 ${timeoutMs}ms。${this.stderrTail.trim()}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer, abort: () => signal?.removeEventListener('abort', abort) })
      signal?.addEventListener('abort', abort, { once: true })
    })
    const payload = `${JSON.stringify({ id, method, params })}\n`
    child.stdin.write(payload, 'utf8', (error) => {
      if (!error) return
      const entry = this.pending.get(id)
      if (!entry) return
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.abort?.()
      entry.reject(new BackendError('BACKEND_WRITE_FAILED', error.message))
    })
    return promise
  }

  async #ensureStarted() {
    if (this.child && !this.childExited) {
      if (!this.autoRestartOnChange) return
      let mtime = 0
      try {
        mtime = statSync(this.scriptPath).mtimeMs
      } catch {
        return
      }
      if (mtime === this.scriptMtime) return
      await this.stop()
    }
    await this.start()
  }

  /** @param {Error} error */
  #failAll(error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.abort?.()
      entry.reject(error)
    }
    this.pending.clear()
  }
}

/** Resolve the Windows PowerShell 5.1 executable. */
function defaultPowerShell() {
  const root = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows'
  return `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
}
