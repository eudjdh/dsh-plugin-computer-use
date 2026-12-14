/**
 * Host entry for the Windows computer-use plugin.
 *
 * Registers one model-facing `computer` tool and one embedded skill. No
 * `@deepseek-ai/*` imports: a linked local bundle cannot resolve packages from
 * the DSH installation, so the tool definition is built directly.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ComputerUseService } from './src/service.js'
import { TOOL_DEFINITION } from './src/definition.js'

/** Stable Loader identity. */
export const name = 'computer-use-windows'

/** The tool registry is required; the skill registry is optional. */
export const inject = ['tools']

const backendPath = fileURLToPath(new URL('./backend/backend.ps1', import.meta.url))
const skillPath = fileURLToPath(new URL('./skill/SKILL.md', import.meta.url))

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx, config = {}) {
  const logger = ctx.logger
  let attachments
  if (config.inlineScreenshots === true) {
    ctx.inject(['attachments'], (scope) => scope.effect(() => {
      attachments = scope.get('attachments')
      return () => { attachments = undefined }
    }))
  }
  const service = new ComputerUseService({
    backendPath,
    cwd: process.cwd(),
    logger: (line) => logger?.debug?.(line),
    overlayOptions: {
      receiptSeconds: config.receiptSeconds,
      taskbarBadge: config.taskbarBadge,
      trayFallback: config.trayFallback,
    },
    restoreForeground: config.restoreForeground !== false,
    attachScreenshot: config.inlineScreenshots === true
      ? (image) => attachments?.saveImage(image)
      : undefined,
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
