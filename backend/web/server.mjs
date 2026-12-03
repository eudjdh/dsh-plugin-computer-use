#!/usr/bin/env node
/**
 * Web DOM backend for the Windows computer-use plugin (D19).
 *
 * Separate from the PowerShell UIA backend: this one talks Chrome DevTools
 * Protocol over a JSON line protocol, so web pages get real DOM structure,
 * selectors and synthetic input instead of a flattened accessibility tree.
 *
 * Start Chrome/Edge with a debugging port first:
 *   chrome.exe --remote-debugging-port=9222 --user-data-dir=%TEMP%\dsh-cdp
 * Then:
 *   node backend/web/server.mjs
 * Requests (one JSON object per line):
 *   {"id":1,"method":"pages"}
 *   {"id":2,"method":"dom","params":{"selector":"body","depth":4}}
 *   {"id":3,"method":"click","params":{"selector":"#submit"}}
 *   {"id":4,"method":"type","params":{"selector":"input[name=q]","text":"hello"}}
 *   {"id":5,"method":"eval","params":{"expression":"document.title"}}
 *   {"id":6,"method":"shutdown"}
 */
import { createInterface } from 'node:readline'

const BASE = process.env.DSH_WEB_CDP ?? 'http://127.0.0.1:9222'
let pageSocket = null
let targetId = null
let seq = 0
const pending = new Map()

function send(value) { process.stdout.write(`${JSON.stringify(value)}\n`) }
function fail(id, code, message) { send({ id: id ?? null, ok: false, code, message }) }

async function fetchJson(path) {
  const response = await fetch(`${BASE}${path}`)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}

async function rawPages() {
  const list = await fetchJson('/json/list')
  return list.filter(page => page.type === 'page' && page.webSocketDebuggerUrl)
}

async function pages() {
  return (await rawPages()).map(page => ({ id: page.id, title: page.title, url: page.url }))
}

function cdp(method, params = {}) {
  if (!pageSocket || pageSocket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP_NOT_CONNECTED'))
  const id = ++seq
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    pageSocket.send(JSON.stringify({ id, method, params }))
    const timer = setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`CDP_TIMEOUT ${method}`))
    }, 10000)
    timer.unref?.()
  })
}

async function connect(target) {
  if (pageSocket && targetId === target.id) return
  if (pageSocket) {
    try { pageSocket.close() } catch { /* ignore */ }
    pageSocket = null
  }
  targetId = target.id
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  pageSocket = socket
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('CDP_CONNECT_FAILED')), { once: true })
  })
  socket.addEventListener('message', event => {
    let message
    try { message = JSON.parse(event.data) } catch { return }
    const item = pending.get(message.id)
    if (!item) return
    pending.delete(message.id)
    if (message.error) item.reject(new Error(message.error.message || 'CDP_ERROR'))
    else item.resolve(message.result)
  })
}

async function targetFor(params) {
  const list = await rawPages()
  const target = params?.pageId ? list.find(page => page.id === params.pageId) : list[0]
  if (!target) throw new Error('NO_PAGE')
  await connect(target)
  return target
}

function locationExpression(selector) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, reason: 'SELECTOR_NOT_FOUND' };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    return { ok: true, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  })()`
}

function domExpression(selector, depth) {
  return `(() => {
    const root = document.querySelector(${JSON.stringify(selector)});
    if (!root) return null;
    const walk = (el, level) => {
      const rect = el.getBoundingClientRect();
      const text = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
      return {
        tag: el.tagName.toLowerCase(),
        id: el.id || undefined,
        cls: typeof el.className === 'string' && el.className ? el.className.slice(0, 60) : undefined,
        role: el.getAttribute('role') || undefined,
        name: text || undefined,
        x: Math.round(rect.left), y: Math.round(rect.top),
        w: Math.round(rect.width), h: Math.round(rect.height),
        children: level > 0 ? [...el.children].slice(0, 40).map(child => walk(child, level - 1)) : [],
      };
    };
    return walk(root, ${Math.max(0, Math.min(8, depth))});
  })()`
}

async function handle(request) {
  const id = request.id ?? null
  const params = request.params ?? {}
  if (request.method === 'pages') {
    send({ id, ok: true, result: { pages: await pages() } })
    return
  }
  if (request.method === 'dom') {
    const target = await targetFor(params)
    const selector = String(params.selector ?? 'body')
    const depth = Number.isInteger(params.depth) ? params.depth : 4
    const response = await cdp('Runtime.evaluate', { expression: domExpression(selector, depth), returnByValue: true, awaitPromise: true })
    const value = response?.result?.value
    if (!value) throw new Error('SELECTOR_NOT_FOUND')
    send({ id, ok: true, result: { page: target.id, selector, dom: value } })
    return
  }
  if (request.method === 'click') {
    const target = await targetFor(params)
    const selector = String(params.selector ?? '')
    const response = await cdp('Runtime.evaluate', { expression: locationExpression(selector), returnByValue: true })
    const point = response?.result?.value
    if (!point?.ok) throw new Error(point?.reason || 'SELECTOR_NOT_FOUND')
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
    send({ id, ok: true, result: { page: target.id, clicked: selector, x: point.x, y: point.y } })
    return
  }
  if (request.method === 'type') {
    const target = await targetFor(params)
    const selector = String(params.selector ?? '')
    const text = String(params.text ?? '')
    const expression = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.focus();
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, ${JSON.stringify(text)}); else el.value = ${JSON.stringify(text)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`
    const response = await cdp('Runtime.evaluate', { expression, returnByValue: true })
    if (!response?.result?.value) throw new Error('SELECTOR_NOT_FOUND')
    send({ id, ok: true, result: { page: target.id, typed: selector, chars: text.length } })
    return
  }
  if (request.method === 'eval') {
    const target = await targetFor(params)
    const response = await cdp('Runtime.evaluate', { expression: String(params.expression ?? 'undefined'), returnByValue: true, awaitPromise: true })
    send({ id, ok: true, result: { page: target.id, value: response?.result?.value ?? null } })
    return
  }
  fail(id, 'UNKNOWN_METHOD', `unknown method: ${String(request.method)}`)
}

async function main() {
  send({ type: 'ready', backend: 'web-dom', cdp: BASE })
  const rl = createInterface({ input: process.stdin })
  for await (const line of rl) {
    const text = line.trim()
    if (!text) continue
    let request
    try { request = JSON.parse(text) } catch { fail(null, 'BAD_JSON', 'invalid JSON line'); continue }
    if (request.method === 'shutdown') {
      send({ id: request.id ?? null, ok: true, result: { bye: true } })
      break
    }
    try { await handle(request) } catch (error) {
      fail(request.id, 'WEB_ERROR', error instanceof Error ? error.message : String(error))
    }
  }
  if (pageSocket) { try { pageSocket.close() } catch { /* ignore */ } }
  process.exit(0)
}

main().catch(error => {
  fail(null, 'FATAL', error instanceof Error ? error.message : String(error))
  process.exit(1)
})
