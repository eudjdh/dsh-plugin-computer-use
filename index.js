/**
 * Host entry for the Windows computer-use plugin.
 *
 * Registers one model-facing `computer` tool and one embedded skill. No
 * `@deepseek-ai/*` imports: a linked local bundle cannot resolve packages from
 * the DSH installation, so the tool definition is built directly.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { ComputerUseService } from './src/service.js'
import { TOOL_DEFINITION } from './src/definition.js'

/** Stable Loader identity. */
export const name = 'computer-use-windows'

/** The tool registry is required; the skill registry is optional. */
export const inject = ['tools']

/** Per-profile settings, editable as a form on the Plugins page. */
export const Config = Schema.object({
  inlineScreenshots: Schema.boolean().default(true)
    .description('在工具结果里内联显示截图图片（关闭后只返回 PNG 路径）').volatile(),
  animations: Schema.boolean().default(true)
    .description('桌面叠加层的虚拟指针滑行、点击涟漪和脉动；关闭后只保留静态高亮').volatile(),
  restoreForeground: Schema.boolean().default(true)
    .description('type 把目标窗口切到前台后，尝试恢复之前的前台窗口').volatile(),
  receiptSeconds: Schema.number().step(1).min(0).max(120).default(6)
    .description('桌面完成回执保留的秒数').volatile(),
  taskbarBadge: Schema.boolean().default(true)
    .description('执行时在任务栏显示徽标').volatile(),
  trayFallback: Schema.boolean().default(true)
    .description('卡片隐藏时保留托盘回执').volatile(),
})

const backendPath = fileURLToPath(new URL('./backend/backend.ps1', import.meta.url))
const skillPath = fileURLToPath(new URL('./skill/SKILL.md', import.meta.url))

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx, config = {}) {
  const logger = ctx.logger
  const read = (value, fallback) => {
    if (value && typeof value === 'object' && typeof value.get === 'function') {
      const current = value.get()
      return current === undefined || current === null ? fallback : current
    }
    return value === undefined || value === null ? fallback : value
  }
  const inlineScreenshots = () => read(config.inlineScreenshots, true) !== false
  const animations = () => read(config.animations, true) !== false
  const restoreForeground = () => read(config.restoreForeground, true) !== false
  const receiptSeconds = () => {
    const value = Number(read(config.receiptSeconds, 6))
    return Number.isFinite(value) ? Math.min(120, Math.max(0, Math.trunc(value))) : 6
  }
  const taskbarBadge = () => read(config.taskbarBadge, true) !== false
  const trayFallback = () => read(config.trayFallback, true) !== false
  let attachments
  ctx.inject(['attachments'], (scope) => scope.effect(() => {
    attachments = scope.get('attachments')
    return () => { attachments = undefined }
  }))
  const service = new ComputerUseService({
    backendPath,
    cwd: process.cwd(),
    logger: (line) => logger?.debug?.(line),
    overlayOptions: { receiptSeconds, taskbarBadge, trayFallback, animations },
    restoreForeground,
    attachScreenshot: (image) => attachments?.saveImage(image),
    shouldAttachScreenshot: inlineScreenshots,
  })

  // Live preview frames for the session panel. A session id is the capability:
  // the route only serves frames for windows that session observed.
  ctx.inject(['webServer'], (scope) => {
    const webServer = scope.get('webServer')
    if (!webServer || typeof webServer.register !== 'function') return
    scope.effect(() => webServer.register({
      kind: 'prefix',
      path: '/dsh-computer-use/preview',
      auth: 'anonymous',
      handler: async (req, res) => {
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.statusCode = 405
          res.end('Method not allowed')
          return
        }
        let sessionId = ''
        try {
          const url = new URL(req.url ?? '/', 'http://localhost')
          const prefix = '/dsh-computer-use/preview/'
          if (url.pathname.startsWith(prefix)) sessionId = decodeURIComponent(url.pathname.slice(prefix.length))
        } catch {
          sessionId = ''
        }
        const png = sessionId && !sessionId.includes('/') ? await service.preview(sessionId) : null
        if (!png) {
          res.statusCode = 404
          res.end('No preview available')
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'image/png')
        res.setHeader('Content-Length', String(png.length))
        if (req.method === 'HEAD') { res.end(); return }
        res.end(png)
      },
    }))
  })

  // Same capability rule as the preview route: only facts for a session that
  // observed a window are readable, and only by someone who knows its id.
  ctx.inject(['webServer'], (scope) => {
    const webServer = scope.get('webServer')
    if (!webServer || typeof webServer.register !== 'function') return
    scope.effect(() => webServer.register({
      kind: 'prefix',
      path: '/dsh-computer-use/status',
      auth: 'anonymous',
      handler: async (req, res) => {
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        if (req.method !== 'GET') {
          res.statusCode = 405
          res.end('Method not allowed')
          return
        }
        let sessionId = ''
        try {
          const url = new URL(req.url ?? '/', 'http://localhost')
          const prefix = '/dsh-computer-use/status/'
          if (url.pathname.startsWith(prefix)) sessionId = decodeURIComponent(url.pathname.slice(prefix.length))
        } catch {
          sessionId = ''
        }
        const info = sessionId && !sessionId.includes('/') ? service.previewStatus(sessionId) : null
        if (!info) {
          res.statusCode = 404
          res.end('No preview available')
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(info))
      },
    }))
  })

  // App permissions and the desktop-wide live preview for the floating overlay.
  ctx.inject(['webServer'], (scope) => {
    const webServer = scope.get('webServer')
    if (!webServer || typeof webServer.register !== 'function') return
    const readJson = (req) => new Promise((resolve) => {
      let data = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => {
        data += chunk
        if (data.length > 16_384) { resolve(null); req.destroy() }
      })
      req.on('end', () => {
        try { resolve(JSON.parse(data)) } catch { resolve(null) }
      })
      req.on('error', () => resolve(null))
    })
    const json = (res, status, value) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end(JSON.stringify(value))
    }
    scope.effect(() => webServer.register({
      kind: 'prefix',
      path: '/dsh-computer-use/apps',
      auth: 'anonymous',
      handler: async (req, res) => {
        res.setHeader('Cache-Control', 'no-store')
        const url = new URL(req.url ?? '/', 'http://localhost')
        if (url.pathname === '/dsh-computer-use/apps' && req.method === 'GET') {
          json(res, 200, service.listApps())
          return
        }
        if (url.pathname === '/dsh-computer-use/apps/permission' && req.method === 'POST') {
          const body = await readJson(req)
          if (!body || typeof body.key !== 'string' || typeof body.permission !== 'string') {
            json(res, 400, { ok: false, error: '需要 JSON：{key, permission}' })
            return
          }
          const outcome = service.setAppPermission(body.key, body.permission)
          json(res, outcome.ok ? 200 : 400, outcome)
          return
        }
        json(res, 404, { ok: false, error: 'not found' })
      },
    }))
    scope.effect(() => webServer.register({
      kind: 'prefix',
      path: '/dsh-computer-use/live',
      auth: 'anonymous',
      handler: async (req, res) => {
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.statusCode = 405
          res.end('Method not allowed')
          return
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const info = service.latestPreviewInfo()
        if (!info) {
          res.statusCode = 404
          res.end('No live preview')
          return
        }
        if (url.pathname === '/dsh-computer-use/live') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({
            window: info.window,
            title: info.title,
            action: info.action,
            at: info.at,
            active: Date.now() - info.at < 20_000,
          }))
          return
        }
        if (url.pathname === '/dsh-computer-use/live/preview') {
          const png = await service.preview(info.sessionId)
          if (!png) {
            res.statusCode = 404
            res.end('No live preview')
            return
          }
          res.statusCode = 200
          res.setHeader('Content-Type', 'image/png')
          res.setHeader('Content-Length', String(png.length))
          if (req.method === 'HEAD') { res.end(); return }
          res.end(png)
          return
        }
        res.statusCode = 404
        res.end('not found')
      },
    }))
  })

  ctx.effect(() => ctx.tools.register({
    ...TOOL_DEFINITION,
    async execute(args, exec) { return service.execute(args, exec) },
  }))

  // D10/D18: destructive or sensitive actions become a pipeline `ask`, so the
  // decision comes from DSH's approval service rather than the model's prose.
  ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== 'computer') return next()
    const assessment = service.assessApproval(exec.arguments, exec.agent)
    if (!assessment) return next()
    await service.overlayWaiting(exec, assessment.displayReason.zh)
    return { kind: 'ask', reason: assessment.reason, displayReason: assessment.displayReason }
  }))

  // A denied `ask` never enters the tool body; reflect it on the overlay.
  ctx.effect(() => ctx.on('tools/result', (exec, result) => {
    if (exec.name === 'computer') void service.onComputerResult(exec, result)
  }))

  // The desktop overlay leaves a persistent receipt only when the host turn
  // actually ends. `turn/end` is a session event, so observe the session feed,
  // ignore every other event type, and ignore turns from other (sub)agents.
  ctx.effect(() => ctx.on('session/event', (...args) => {
    const event = args.find(item => item && typeof item === 'object' && (item.type === 'turn/end' || item.type === 'turn/start'))
    if (!event) return
    const session = args.find(item => item && typeof item === 'object' && item !== event && typeof item.id === 'string' && item.id.length > 0)
    const sessionId = event.sessionId ?? session?.id
    const outcome = typeof event.outcome === 'string'
      ? event.outcome
      : event.outcome?.kind ?? event.reason?.kind ?? event.data?.reason?.kind ?? event.status
    const endedEarly = ['abort', 'aborted', 'cancel', 'cancelled', 'canceled', 'error', 'failed', 'user'].includes(outcome)
    if (event.type === 'turn/end') void service.turnEnded(sessionId, endedEarly)
    else service.turnStarted(sessionId)
  }))

  ctx.effect(() => () => service.dispose())

  const skills = ctx.get('skills')
  if (skills) {
    try {
      const content = readFileSync(skillPath, 'utf8')
      ctx.effect(() => skills.register({
        name: 'computer-use-windows',
        description: 'Operate the Windows desktop through the computer tool: observe numbered UIA elements, act with a state_id, and verify every step.',
        source: 'custom',
        provider: 'computer-use-windows',
        content,
        invocation: { modelInvocable: true, userInvocable: true },
      }))
    } catch (error) {
      logger?.warn?.(`computer-use-windows: cannot register skill: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
