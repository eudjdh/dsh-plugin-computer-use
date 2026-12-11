/** Model-facing tool schema and argument validation (no DSH imports). */

/** Stable model-facing tool name. */
export const TOOL_NAME = 'computer'

/** All accepted actions. */
export const ACTIONS = [
  'observe', 'windows', 'activate', 'click', 'double_click', 'right_click',
  'type', 'key', 'set_value', 'scroll', 'move', 'screenshot', 'diagnose', 'launch', 'perform_action',
]

/** Tool description: the critical discipline appears before the action list. */
export const TOOL_DESCRIPTION = [
  'Operate the Windows desktop through the foreground UI.',
  'Call observe first: it returns a numbered accessibility tree and a state_id.',
  'Then pass that state_id with click/type/key/set_value/scroll. Every action re-validates the tree and the window set; if the UI changed, the action is NOT injected and the result returns STALE_STATE or NEW_WINDOW with a fresh tree.',
  'Prefer element (the number in brackets) over x/y. Never pass both. Do one state-changing action at a time, read the returned tree, then decide the next step.',
  'Element clicks use UIA/MSAA default actions when available (no pointer movement); otherwise they fall back to a real pointer click and say so in via.',
  'Use launch with app (and optional args) to start an application, document, or URI, then observe the window it opens.',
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
      description: 'observe | windows | activate | click | double_click | right_click | type | key | set_value | scroll | move | screenshot | diagnose | launch | perform_action',
    },
    window: { type: 'integer', description: 'Window hwnd from windows/observe. Omit to use the last observed window, else the foreground window.' },
    state_id: { type: 'integer', description: 'The state_id of the observation this decision is based on. Omit only when the latest observation is intended.' },
    element: { type: 'integer', description: 'Element number from the latest observation (1-based). Mutually exclusive with x/y.' },
    x: { type: 'number', description: 'Window-relative X in physical pixels. Mutually exclusive with element.' },
    y: { type: 'number', description: 'Window-relative Y in physical pixels. Mutually exclusive with element.' },
    text: { type: 'string', description: 'Literal text for type/set_value. Newlines are sent as LF Unicode characters; use key ["enter"] to submit. Chinese and emoji are supported.' },
    keys: { type: 'array', items: { type: 'string' }, description: 'Key chord for key, e.g. ["ctrl","shift","t"] or ["enter"].' },
    button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button for double_click/right_click: left (default), right, middle.' },
    count: { type: 'integer', description: 'Click count for double_click (default 2).' },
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
    via: { type: 'string' },
    count: { type: 'integer' },
  },
  required: ['ok', 'text'],
}

/** Render the canonical value once; the model only sees `text`. */
export function renderResult(_args, value) {
  return [{ type: 'text', text: String(value?.text ?? '') }]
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
  output: { schema: OUTPUT_SCHEMA, render: renderResult },
  timeoutMs: 120_000,
}

const INT_KEYS = ['window', 'state_id', 'element', 'count', 'amount', 'max_nodes', 'max_depth', 'grid_size']
const NUMBER_KEYS = ['x', 'y', 'scale']
const STRING_KEYS = ['text', 'app']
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
  return ''
}
