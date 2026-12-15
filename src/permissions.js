/**
 * Per-application permissions managed from the Plugins page.
 *
 * `ask` keeps the action-level approval rules, `allow` skips those approvals,
 * and `deny` blocks observation and input for that process. Only non-default
 * choices are written, under DSH_HOME/storages/computer-use-windows/.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const VALID = new Set(['ask', 'allow', 'deny'])
const DEFAULT_FILE = join(
  process.env.DSH_HOME ?? join(homedir(), '.dsh'),
  'storages',
  'computer-use-windows',
  'app-permissions.json',
)

/** Normalized permission key for one window's process, or '' when unknown. */
export function appKeyOf(window) {
  const name = window?.processName
  if (typeof name !== 'string') return ''
  const trimmed = name.trim()
  return trimmed.length > 0 ? trimmed.toLowerCase() : ''
}

export class AppPermissions {
  /** @param {string} [file] */
  constructor(file = DEFAULT_FILE) {
    this.file = file
    /** @type {Map<string, string>} */
    this.values = new Map()
    this.#load()
  }

  #load() {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
      for (const [key, value] of Object.entries(raw)) {
        if (typeof key === 'string' && key.length > 0 && VALID.has(value) && value !== 'ask') {
          this.values.set(key, value)
        }
      }
    } catch {
      // Missing or malformed file: keep the default `ask` for every app.
    }
  }

  #save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const data = {}
      for (const [key, value] of this.values) if (value !== 'ask') data[key] = value
      writeFileSync(this.file, JSON.stringify(data, null, 2), 'utf8')
      return true
    } catch {
      return false
    }
  }

  /** @param {string} key */
  get(key) {
    if (!key) return 'ask'
    return this.values.get(key) ?? 'ask'
  }

  /**
   * @param {string} key
   * @param {string} permission
   */
  set(key, permission) {
    if (!key || key.length > 200 || !VALID.has(permission)) {
      return { ok: false, error: '无效的应用或权限值。' }
    }
    if (permission === 'ask') this.values.delete(key)
    else this.values.set(key, permission)
    const saved = this.#save()
    return saved ? { ok: true, permission } : { ok: false, error: '无法写入权限文件。' }
  }

  entries() {
    return [...this.values.entries()]
  }

  /** Path used for persistence, exposed for diagnostics. */
  get path() {
    return this.file
  }
}
