/** Model-facing tool schema and argument validation (no DSH imports). */

/** Stable model-facing tool name. */
export const TOOL_NAME = 'computer'

/** All accepted actions. */
export const ACTIONS = [
  'observe', 'windows', 'activate', 'click', 'double_click', 'right_click',
  'type', 'key', 'set_value', 'scroll', 'move', 'drag', 'wait', 'screenshot', 'zoom', 'diagnose', 'launch', 'perform_action',
]
export const WRITE_ACTIONS = new Set([
  'activate', 'click', 'double_click', 'right_click', 'type', 'key', 'set_value',
  'scroll', 'move', 'drag', 'launch', 'perform_action',
])
export const STATEFUL_ACTIONS = new Set([
  'click', 'double_click', 'right_click', 'type', 'key', 'set_value',
  'scroll', 'move', 'drag', 'perform_action',
])

/** Tool description: the critical discipline appears before the action list. */
export const TOOL_DESCRIPTION = [
  'Operate the Windows desktop through the foreground UI.',
  'Call observe first: it returns a numbered accessibility tree and a state_id.',
  'Then pass that state_id with click/type/key/set_value/scroll/move/drag/perform_action. Every action re-validates the tree and the window set; if the UI changed, the action is NOT injected and the result returns STALE_STATE or NEW_WINDOW with a fresh tree.',
  'Prefer element (the number in brackets) over x/y. Never pass both. Do one state-changing action at a time, read the returned tree, then decide the next step.',
  'Element clicks use UIA/MSAA default actions when available (no pointer movement); otherwise they fall back to a real pointer click and say so in via.',
  'Use launch with app (and optional args) to start an application, document, or URI after user approval, then observe the window it opens.',
  'Use perform_action with element and pattern (invoke|toggle|select|expand|collapse|value|scroll) when a specific UIA pattern is needed; value also needs text, scroll needs direction.',
  'Clicking Submit/Delete/Pay/Login/Install/Upload, entering credentials, and CAPTCHA require the user to decide; stop and ask instead of attempting them.',
].join(' ')

/** Raw JSON Schema for the arguments. */
export const PARAMETERS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ACTIONS,
      description: ACTIONS.join(' | '),
    },
    window: { type: 'integer', description: 'Window hwnd from windows/observe. Omit to use the last observed window, else the foreground window.' },
    state_id: { type: 'integer', description: 'Required for click, double_click, right_click, type, key, set_value, scroll, move, drag, and perform_action.' },
    element: { type: 'integer', description: 'Element number from the latest observation (1-based). For screenshot, crop to this element (region wins when both are given). Mutually exclusive with x/y.' },
    element_id: { type: 'string', description: 'Optional stable element identity returned by observe. The backend verifies it when present.' },
    x: { type: 'number', description: 'Window-relative X in physical pixels. Mutually exclusive with element.' },
    y: { type: 'number', description: 'Window-relative Y in physical pixels. Mutually exclusive with element.' },
    text: { type: 'string', description: 'Literal text for type/set_value. Newlines are sent as LF Unicode characters; use key ["enter"] to submit. Chinese and emoji are supported.' },
    keys: { type: 'array', items: { type: 'string' }, description: 'Key chord for key, e.g. ["ctrl","shift","t"] or ["enter"].' },
    button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button for double_click/right_click: left (default), right, middle.' },
    count: { type: 'integer', description: 'Click count for double_click (default 2).' },
    to_x: { type: 'number', description: 'drag: window-relative destination X in physical pixels.' },
    to_y: { type: 'number', description: 'drag: window-relative destination Y in physical pixels.' },
    direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction.' },
    amount: { type: 'integer', description: 'Scroll amount in wheel lines (default 3).' },
    expect: { type: 'string', enum: ['no_change', 'any'], description: 'Optional expectation: no_change fails if the tree changed; any accepts any result.' },
    max_nodes: { type: 'integer', description: 'observe: maximum nodes to read (default 800, max 2000).' },
    max_depth: { type: 'integer', description: 'observe: reserved for hierarchical trees; the current flat tree ignores it.' },
    include_offscreen: { type: 'boolean', description: 'observe: include offscreen nodes instead of pruning them (default false).' },
    app: { type: 'string', description: 'launch: executable, document path, or URI, e.g. notepad.exe or https://example.com.' },
    args: { type: 'array', items: { type: 'string' }, description: 'launch: optional command-line arguments passed to app.' },
    pattern: { type: 'string', enum: ['invoke', 'toggle', 'select', 'expand', 'collapse', 'value', 'scroll'], description: 'perform_action: UIA pattern to invoke on element.' },
    grid: { type: 'boolean', description: 'screenshot: draw a labeled coordinate grid (every grid_size physical pixels) so x/y can be read from the image. Pair with the read_image tool on the returned path.' },
    grid_size: { type: 'integer', description: 'screenshot: grid spacing in physical pixels (default 200, minimum 40).' },
    region: { type: 'array', items: { type: 'number' }, description: 'screenshot: crop [x, y, width, height] in window-relative physical pixels before scaling (zoom).' },
    scale: { type: 'number', description: 'screenshot: scale factor 0.1-4 (default 1; >1 zooms in). Grid labels remain window coordinates.' },
    duration_ms: { type: 'integer', description: 'wait: delay in milliseconds, maximum 30000.' },
  },
}

/** Canonical output schema. */
export const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    code: { type: 'string' },
    text: { type: 'string' },
    state_id: { type: 'integer' },
    window: { type: 'integer' },
    changed: { type: 'boolean' },
    dispatched: { type: 'boolean' },
    verified: { type: 'boolean' },
    verification: { type: 'string' },
    image_path: { type: 'string' },
    image: {
      type: 'object',
      additionalProperties: false,
      properties: {
        attachmentId: { type: 'string' },
        mediaType: { type: 'string' },
        bytes: { type: 'integer' },
        width: { type: 'integer' },
        height: { type: 'integer' },
      },
      required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
    },
    via: { type: 'string' },
    count: { type: 'integer' },
  },
  required: ['ok', 'text'],
}

/** Render the screenshot through DSH's attachment store if available. */
export function renderResult(_args, value) {
  const blocks = [{ type: 'text', text: String(value?.text ?? '') }]
  if (value?.image) blocks.push({ type: 'image', attachment: value.image })
  return blocks
}

/** Compact one-line action label for the Web tool row and UI cards. */
export function actionLabel(action, args) {
  const value = args && typeof args === 'object' ? args : {}
  const clip = (text, max) => {
    const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
  }
  const num = (number) => (Number.isFinite(Number(number)) ? Math.round(Number(number)) : '?')
  switch (action) {
    case 'observe': return '观察窗口'
    case 'windows': return '列出窗口'
    case 'activate': return '激活窗口'
    case 'screenshot': return '截图'
    case 'zoom': return '放大查看'
    case 'diagnose': return '诊断环境'
    case 'wait': return `等待 ${num(value.duration_ms)} ms`
    case 'launch': return `启动 ${clip(value.app, 36) || '应用程序'}`
    case 'click': return Number.isInteger(value.element) ? `点击元素 #${value.element}` : `点击 (${num(value.x)}, ${num(value.y)})`
    case 'double_click': return Number.isInteger(value.element) ? `双击元素 #${value.element}` : `双击 (${num(value.x)}, ${num(value.y)})`
    case 'right_click': return Number.isInteger(value.element) ? `右键元素 #${value.element}` : `右键 (${num(value.x)}, ${num(value.y)})`
    case 'move': return Number.isInteger(value.element) ? `移动鼠标到元素 #${value.element}` : `移动鼠标 (${num(value.x)}, ${num(value.y)})`
    case 'drag': return Number.isInteger(value.element) ? `拖动元素 #${value.element}` : `拖动 (${num(value.x)}, ${num(value.y)})`
    case 'type': return `输入「${clip(value.text, 22)}」`
    case 'key': return `按键 ${Array.isArray(value.keys) ? value.keys.join('+') : ''}`.trim()
    case 'set_value': return Number.isInteger(value.element) ? `填写元素 #${value.element}` : '填写输入框'
    case 'scroll': {
      const direction = { up: '向上', down: '向下', left: '向左', right: '向右' }[value.direction] ?? ''
      return `滚动${direction}`
    }
    case 'perform_action': return Number.isInteger(value.element)
      ? `执行 ${String(value.pattern ?? '操作')} · 元素 #${value.element}`
      : `执行 ${String(value.pattern ?? '操作')}`
    default: return typeof action === 'string' && action ? action : '电脑操作'
  }
}

/**
 * Replay-safe presentation metadata persisted with each tool result.
 * The Web tool row reads it instead of re-parsing the model-facing text.
 */
export function presentationMeta(args, value) {
  const action = typeof args?.action === 'string' ? args.action : ''
  const meta = { action, title: actionLabel(action, args), ok: value?.ok === true }
  const add = (key, item) => { if (item !== undefined && item !== null) meta[key] = item }
  add('code', typeof value?.code === 'string' ? value.code : undefined)
  add('via', typeof value?.via === 'string' ? value.via : undefined)
  add('changed', typeof value?.changed === 'boolean' ? value.changed : undefined)
  add('dispatched', typeof value?.dispatched === 'boolean' ? value.dispatched : undefined)
  add('stateId', Number.isInteger(value?.state_id) ? value.state_id : undefined)
  add('window', Number.isInteger(value?.window) ? value.window : undefined)
  add('count', Number.isInteger(value?.count) ? value.count : undefined)
  if (value?.image && typeof value.image === 'object' && typeof value.image.attachmentId === 'string') {
    const { attachmentId, mediaType, bytes, width, height } = value.image
    meta.image = { attachmentId, mediaType, bytes, width, height }
  }
  return meta
}

/** Provider-neutral pending-card intent for non-Web UIs; the Web client uses its keyed tool view. */
export function presentCall(args) {
  const action = typeof args?.action === 'string' ? args.action : ''
  const read = ['observe', 'windows', 'screenshot', 'zoom', 'diagnose'].includes(action)
  return { card: 'generic', title: actionLabel(action, args), kind: read ? 'read' : 'other' }
}

/** Provider-neutral completed-card intent; content stays the rendered result blocks. */
export function presentResult(args, result) {
  return { card: 'generic', title: actionLabel(args?.action, args), content: result?.content }
}

/**
 * The registry-facing definition. DSH's `defineTool` helper is not importable
 * from a linked local bundle, so this is the same shape built directly; argument
 * validation happens in {@link validateArgs}.
 */
export const TOOL_DEFINITION = {
  name: TOOL_NAME,
  description: TOOL_DESCRIPTION,
  parameters: PARAMETERS_SCHEMA,
  output: { schema: OUTPUT_SCHEMA, render: renderResult, presentationMeta },
  presentCall,
  presentResult,
  timeoutMs: 120_000,
}

const INT_KEYS = ['window', 'state_id', 'element', 'count', 'amount', 'max_nodes', 'max_depth', 'grid_size', 'duration_ms']
const NUMBER_KEYS = ['x', 'y', 'to_x', 'to_y', 'scale']
const STRING_KEYS = ['text', 'app', 'element_id']
const BOOLEAN_KEYS = ['include_offscreen', 'grid']
const ENUM_KEYS = {
  button: ['left', 'right', 'middle'],
  direction: ['up', 'down', 'left', 'right'],
  expect: ['no_change', 'any'],
  pattern: ['invoke', 'toggle', 'select', 'expand', 'collapse', 'value', 'scroll'],
}

/**
 * Validate the model arguments before the service touches the desktop.
 * The registry does not validate a directly-built definition, so this mirrors
 * the JSON schema above and returns the first human-readable violation.
 * @param {unknown} args
 * @returns {string} empty when valid
 */
export function validateArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '参数必须是一个对象。'
  const value = /** @type {Record<string, unknown>} */ (args)
  if (typeof value.action !== 'string' || !ACTIONS.includes(value.action)) {
    return `action 必须是 ${ACTIONS.join(' | ')} 之一。`
  }
  for (const key of INT_KEYS) {
    if (value[key] !== undefined && !Number.isInteger(value[key])) return `${key} 必须是整数。`
  }
  for (const key of NUMBER_KEYS) {
    if (value[key] !== undefined && (typeof value[key] !== 'number' || !Number.isFinite(value[key]))) return `${key} 必须是数字。`
  }
  for (const key of STRING_KEYS) {
    if (value[key] !== undefined && typeof value[key] !== 'string') return `${key} 必须是字符串。`
  }
  for (const key of BOOLEAN_KEYS) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') return `${key} 必须是布尔值。`
  }
  for (const [key, allowed] of Object.entries(ENUM_KEYS)) {
    if (value[key] !== undefined && !allowed.includes(value[key])) return `${key} 必须是 ${allowed.join(' | ')} 之一。`
  }
  if (value.keys !== undefined) {
    if (!Array.isArray(value.keys) || value.keys.length === 0 || value.keys.some(item => typeof item !== 'string')) {
      return 'keys 必须是非空字符串数组。'
    }
  }
  if (value.region !== undefined) {
    if (!Array.isArray(value.region) || value.region.length !== 4 || value.region.some(item => typeof item !== 'number' || !Number.isFinite(item))) {
      return 'region 必须是 4 个数字 [x, y, width, height]。'
    }
  }
  if (value.action === 'launch') {
    if (typeof value.app !== 'string' || value.app.trim().length === 0) return 'launch 需要非空 app。'
    if (value.args !== undefined && (!Array.isArray(value.args) || value.args.some(item => typeof item !== 'string'))) {
      return 'args 必须是字符串数组。'
    }
  }
  if (value.action === 'perform_action') {
    if (!Number.isInteger(value.element)) return 'perform_action 需要 element。'
    if (typeof value.pattern !== 'string') return 'perform_action 需要 pattern。'
    if (value.pattern === 'value' && (typeof value.text !== 'string' || value.text.length === 0)) return 'perform_action pattern=value 需要非空 text。'
    if (value.pattern === 'scroll' && !['up', 'down', 'left', 'right'].includes(value.direction)) return 'perform_action pattern=scroll 需要 direction。'
  }
  if (value.action === 'type' && (typeof value.text !== 'string' || value.text.length === 0)) return 'type 需要非空 text。'
  if (value.action === 'key' && value.keys === undefined) return 'key 需要 keys。'
  if (value.action === 'set_value' && (value.element === undefined || typeof value.text !== 'string')) return 'set_value 需要 element 和 text。'
  if (value.action === 'wait' && (!Number.isInteger(value.duration_ms) || value.duration_ms < 0 || value.duration_ms > 30000)) return 'wait 需要 duration_ms，范围是 0 到 30000。'
  if (value.action === 'drag' && (!Number.isFinite(value.to_x) || !Number.isFinite(value.to_y))) return 'drag 需要 to_x 和 to_y。'
  if (value.action === 'zoom' && value.region === undefined) return 'zoom 需要 region。'
  if (STATEFUL_ACTIONS.has(value.action) && (!Number.isSafeInteger(value.state_id) || value.state_id < 1)) return `${value.action} 需要正整数 state_id。`
  return ''
}
