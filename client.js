/**
 * Web client half: a compact business row for the `computer` tool.
 *
 * Registered into the Tool-owned keyed slot `tool.call.toolview` for the wire
 * tool name `computer`. The row reads the replay-safe `result.meta` produced
 * by the Host `output.presentationMeta` projection and renders the model-facing
 * text plus any durable screenshots attached to the result.
 */
window.__ModuleLoader__.load({
  id: 'dsh-computer-use-windows',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    const ACCENT = '#5b8cff'
    const OK = '#2e9e63'
    const ERROR = '#d64a4a'
    const WARN = '#c98a12'

    const VIA_LABEL = {
      uia_invoke: 'UIA',
      uia_toggle: 'UIA',
      uia_select: 'UIA',
      uia_expand: 'UIA',
      uia_value: 'UIA',
      msaa: 'MSAA',
      pointer: '指针',
      sendinput: 'SendInput',
    }

    const ACTION_LABEL = {
      observe: '观察窗口',
      windows: '列出窗口',
      activate: '激活窗口',
      screenshot: '截图',
      zoom: '放大查看',
      diagnose: '诊断环境',
      wait: '等待',
    }

    function clip(value, max) {
      const flat = String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
      return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
    }

    function number(value) {
      const parsed = Number(value)
      return Number.isFinite(parsed) ? Math.round(parsed) : '?'
    }

    /** Mirror of the Host actionLabel for pending and legacy rows without meta. */
    function actionLabel(args) {
      const action = args && typeof args === 'object' ? String(args.action || '') : ''
      const value = args && typeof args === 'object' ? args : {}
      if (action === 'screenshot') {
        return Number.isInteger(value.element) ? '截图 · 元素 #' + value.element : '截图'
      }
      if (action === 'wait') return '等待 ' + number(value.duration_ms) + ' ms'
      if (action === 'launch') return '启动 ' + (clip(value.app, 36) || '应用程序')
      if (action === 'click') return Number.isInteger(value.element) ? '点击元素 #' + value.element : '点击 (' + number(value.x) + ', ' + number(value.y) + ')'
      if (action === 'double_click') return Number.isInteger(value.element) ? '双击元素 #' + value.element : '双击 (' + number(value.x) + ', ' + number(value.y) + ')'
      if (action === 'right_click') return Number.isInteger(value.element) ? '右键元素 #' + value.element : '右键 (' + number(value.x) + ', ' + number(value.y) + ')'
      if (action === 'move') return Number.isInteger(value.element) ? '移动鼠标到元素 #' + value.element : '移动鼠标 (' + number(value.x) + ', ' + number(value.y) + ')'
      if (action === 'drag') return Number.isInteger(value.element) ? '拖动元素 #' + value.element : '拖动 (' + number(value.x) + ', ' + number(value.y) + ')'
      if (action === 'type') return '输入「' + clip(value.text, 22) + '」'
      if (action === 'key') return '按键 ' + (Array.isArray(value.keys) ? value.keys.join('+') : '')
      if (action === 'set_value') return Number.isInteger(value.element) ? '填写元素 #' + value.element : '填写输入框'
      if (action === 'scroll') {
        const direction = { up: '向上', down: '向下', left: '向左', right: '向右' }[value.direction] || ''
        return '滚动' + direction
      }
      if (action === 'perform_action') return '执行 ' + String(value.pattern || '操作') + (Number.isInteger(value.element) ? ' · 元素 #' + value.element : '')
      return ACTION_LABEL[action] || (action || '电脑操作')
    }

    function parseArgs(block) {
      const raw = block && (typeof block.argsRaw === 'string'
        ? block.argsRaw
        : block.call && typeof block.call.argsRaw === 'string' ? block.call.argsRaw : '')
      if (!raw) return null
      try {
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
      } catch {
        return null
      }
    }

    function resultMeta(block) {
      const meta = block && block.meta
      return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : null
    }

    function contentParts(block) {
      const parts = []
      const content = block && Array.isArray(block.content) ? block.content : []
      for (const item of content) {
        if (!item || typeof item !== 'object') continue
        if (item.type === 'text' && typeof item.text === 'string') {
          parts.push({ kind: 'text', text: item.text })
        } else if (item.type === 'image' && item.attachment && typeof item.attachment.attachmentId === 'string') {
          parts.push({ kind: 'image', attachment: item.attachment })
        }
      }
      return parts
    }

    function firstLine(text) {
      const value = String(text || '')
      const index = value.indexOf('\n')
      return index === -1 ? value : value.slice(0, index)
    }

    function Shot(props) {
      const { attachment, loadImage, compact } = props
      const [url, setUrl] = useState(null)
      const [failed, setFailed] = useState(false)
      useEffect(() => {
        let alive = true
        setFailed(false)
        if (typeof loadImage !== 'function') {
          setFailed(true)
          return undefined
        }
        Promise.resolve().then(() => loadImage(attachment)).then(
          (resolved) => { if (alive) setUrl(resolved) },
          () => { if (alive) setFailed(true) },
        )
        return () => { alive = false }
      }, [attachment, loadImage])
      if (failed) {
        return h('div', { style: { fontSize: 11, opacity: 0.6, padding: '4px 0' } }, '截图不可用')
      }
      if (!url) {
        return h('div', { style: { width: compact ? 120 : 180, height: compact ? 72 : 108, borderRadius: 8, background: 'rgba(127,127,127,0.12)' } })
      }
      return h('img', {
        src: url,
        alt: '电脑操作截图',
        style: {
          display: 'block',
          maxWidth: compact ? 240 : '100%',
          maxHeight: compact ? 140 : 420,
          borderRadius: 8,
          border: '1px solid rgba(127,127,127,0.25)',
          objectFit: 'contain',
          background: 'rgba(127,127,127,0.08)',
        },
      })
    }

    function Chevron(props) {
      const open = props.open
      return h('svg', {
        width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': true,
        style: { flex: '0 0 auto', opacity: 0.55, transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 120ms ease' },
      }, h('path', { d: 'M4 2.5L8 6l-4 3.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function CursorIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 24 24', 'aria-hidden': true,
        style: { flex: '0 0 auto', color: ACCENT },
      }, h('path', {
        d: 'M5 3l14 7.2-6.3 1.9L10.8 18 5 3z',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round',
      }))
    }

    function Chip(props) {
      return h('span', {
        style: {
          fontSize: 11, lineHeight: '16px', padding: '0 6px', borderRadius: 999,
          border: '1px solid rgba(127,127,127,0.28)', opacity: 0.75, whiteSpace: 'nowrap',
        },
      }, props.children)
    }

    function ComputerToolRow(props) {
      const fallback = useState(false)
      const disclosure = typeof props.useDisclosure === 'function' ? props.useDisclosure() : null
      const expanded = disclosure ? disclosure.expanded : fallback[0]
      const toggle = () => {
        if (disclosure) disclosure.toggle()
        else fallback[1]((value) => !value)
      }
      const phase = props.phase
      const block = props.block || {}
      const settled = phase === 'result' || ('kind' in block && phase !== 'start')
      const args = parseArgs(block) || null
      const meta = settled ? resultMeta(block) : null
      const parts = settled ? contentParts(block) : []
      const images = parts.filter((part) => part.kind === 'image')
      const texts = parts.filter((part) => part.kind === 'text').map((part) => part.text).join('\n\n')
      const errorCode = block.error && typeof block.error.code === 'string' ? block.error.code : ''
      const stopped = errorCode === 'interrupted' || (meta && meta.code === 'ABORTED')
      const isError = phase === 'result' && (block.isError === true || (meta && meta.ok === false))
      const state = !settled ? (phase === 'preparing' ? 'preparing' : 'running') : stopped ? 'stopped' : isError ? 'error' : 'ok'

      const title = (meta && meta.title) || actionLabel(args) || '电脑操作'
      let summary = ''
      if (state === 'result' || state === 'ok') summary = ''
      if (state === 'running') summary = '执行中'
      if (state === 'preparing') summary = '准备中'
      if (state === 'stopped') summary = '已停止'
      if (state === 'error') summary = (meta && meta.code) || errorCode || '失败'
      if (state === 'ok') {
        if (meta && meta.changed === true) summary = '已生效'
        else if (meta && meta.changed === false) summary = '未检测到变化'
        else summary = '完成'
      }
      if (state === 'error' && typeof block.isError === 'boolean' && texts) {
        summary = summary || firstLine(texts)
      }

      const chips = []
      if (meta && meta.via) chips.push(VIA_LABEL[meta.via] || String(meta.via))
      if (meta && Number.isInteger(meta.stateId)) chips.push('state #' + meta.stateId)
      if (meta && Number.isInteger(meta.count)) chips.push(meta.count + ' 项')
      if (meta && meta.changed === true) chips.push('已变化')

      const expandable = settled && (texts.length > 0 || images.length > 0)
      const statusColor = state === 'ok' ? OK : state === 'error' ? ERROR : state === 'stopped' ? WARN : ACCENT

      const header = h('div', {
        role: expandable ? 'button' : undefined,
        tabIndex: expandable ? 0 : undefined,
        'aria-expanded': expandable ? expanded : undefined,
        onClick: expandable ? toggle : undefined,
        onKeyDown: expandable
          ? (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle() } }
          : undefined,
        style: {
          display: 'flex', alignItems: 'center', gap: 8, minHeight: 26, padding: '3px 2px',
          cursor: expandable ? 'pointer' : 'default', color: 'inherit', fontSize: 13,
          userSelect: 'none', outlineOffset: 2,
        },
      },
      expandable ? h(Chevron, { open: expanded }) : h('span', { style: { width: 12, flex: '0 0 auto' } }),
      h(CursorIcon),
      h('span', { style: { fontWeight: 500, whiteSpace: 'nowrap' } }, title),
      summary ? h('span', { style: { opacity: 0.62, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, '· ' + summary) : null,
      chips.map((chip) => h(Chip, { key: chip }, chip)),
      h('span', { style: { marginLeft: 'auto', flex: '0 0 auto', display: 'inline-flex', alignItems: 'center', gap: 6 } },
        h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: statusColor } }),
      ))

      const inlineImages = !expanded && images.length > 0 && state !== 'running'
        ? h('div', {
          onClick: expandable ? toggle : undefined,
          style: { display: 'flex', flexWrap: 'wrap', gap: 8, margin: '4px 0 4px 20px', cursor: expandable ? 'pointer' : 'default' },
        }, images.slice(0, 2).map((part, index) => h(Shot, { key: index, attachment: part.attachment, loadImage: props.loadImage, compact: true })))
        : null

      let body = null
      if (expanded && expandable) {
        body = h('div', { style: { padding: '6px 4px 8px 20px' } },
          images.length > 0
            ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: texts ? 8 : 0 } },
              images.map((part, index) => h(Shot, { key: index, attachment: part.attachment, loadImage: props.loadImage })))
            : null,
          texts
            ? h('pre', {
              style: {
                margin: 0, padding: '8px 10px', borderRadius: 8, background: 'rgba(127,127,127,0.08)',
                fontSize: 11.5, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                maxHeight: 360, overflow: 'auto', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
              },
            }, texts)
            : null,
          typeof props.inspect === 'function'
            ? h('button', {
              type: 'button',
              onClick: (event) => { event.stopPropagation(); props.inspect() },
              style: {
                marginTop: texts ? 6 : 0, padding: '3px 8px', fontSize: 11, borderRadius: 6, cursor: 'pointer',
                border: '1px solid rgba(127,127,127,0.3)', background: 'transparent', color: 'inherit', opacity: 0.8,
              },
            }, '在轨迹中查看')
            : null,
        )
      }

      return h('div', { 'data-tool': 'computer', 'data-state': state, style: { margin: '2px 0', color: 'inherit' } },
        header,
        inlineImages,
        body,
      )
    }

    const ACTION_SHORT = {
      observe: '观察窗口', windows: '列出窗口', activate: '激活窗口', screenshot: '截图', zoom: '放大查看',
      diagnose: '诊断环境', wait: '等待', launch: '启动', click: '点击', double_click: '双击',
      right_click: '右键', type: '输入', key: '按键', set_value: '填写', scroll: '滚动',
      move: '移动鼠标', drag: '拖动', perform_action: '执行操作',
    }

    function ComputerPreviewSection(props) {
      const sessionId = props.sessionId
      const [source, setSource] = useState(null)
      const [info, setInfo] = useState(null)
      useEffect(() => {
        let alive = true
        let timer = null
        let lastUrl = null
        const encoded = encodeURIComponent(String(sessionId))
        async function tick() {
          let nextInfo = null
          try {
            const statusResponse = await fetch('/dsh-computer-use/status/' + encoded + '?t=' + Date.now(), {
              cache: 'no-store',
              credentials: 'same-origin',
            })
            if (!alive) return
            if (statusResponse.ok) nextInfo = await statusResponse.json()
            if (!alive) return
          } catch {
            nextInfo = null
          }
          setInfo(nextInfo)
          try {
            const imageResponse = await fetch('/dsh-computer-use/preview/' + encoded + '?t=' + Date.now(), {
              cache: 'no-store',
              credentials: 'same-origin',
            })
            if (!alive) return
            if (imageResponse.ok) {
              const blob = await imageResponse.blob()
              if (!alive) return
              const url = URL.createObjectURL(blob)
              const previous = lastUrl
              lastUrl = url
              setSource(url)
              if (previous) URL.revokeObjectURL(previous)
            } else {
              setSource(null)
            }
          } catch {
            if (alive) setSource(null)
          }
          if (alive) timer = setTimeout(tick, 1500)
        }
        tick()
        return () => {
          alive = false
          if (timer) clearTimeout(timer)
          if (lastUrl) URL.revokeObjectURL(lastUrl)
        }
      }, [sessionId])
      if (!info && !source) return null
      const title = info && typeof info.title === 'string' && info.title ? info.title : '电脑操作'
      const action = info && typeof info.action === 'string' ? (ACTION_SHORT[info.action] || info.action) : ''
      return h('div', { 'data-computer-preview': 'true', style: { padding: '4px 0 8px' } },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 6, marginBottom: 4, minWidth: 0 } },
          h('span', { style: { fontSize: 12, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, title),
          action ? h('span', { style: { fontSize: 11, opacity: 0.55, whiteSpace: 'nowrap' } }, '· ' + action) : null,
        ),
        source
          ? h('img', {
            src: source,
            alt: '电脑操作实时预览',
            style: {
              display: 'block', width: '100%', borderRadius: 8,
              border: '1px solid rgba(127,127,127,0.25)', background: 'rgba(127,127,127,0.08)',
            },
          })
          : h('div', { style: { width: '100%', aspectRatio: '16 / 9', borderRadius: 8, background: 'rgba(127,127,127,0.08)' } }),
        h('div', { style: { fontSize: 11, opacity: 0.55, marginTop: 4 } }, '约 1.5 秒刷新 · 仅打开会话面板时截图'),
      )
    }

    const activitySnapshots = new Map()

    function computerActivity(sessionId) {
      const key = String(sessionId)
      const existing = activitySnapshots.get(key)
      if (existing) return existing
      const listeners = new Set()
      let items = []
      let timer = null
      let busy = false
      const poll = async () => {
        if (busy) return
        busy = true
        try {
          const response = await fetch('/dsh-computer-use/status/' + encodeURIComponent(key), {
            cache: 'no-store',
            credentials: 'same-origin',
          })
          let nextItems = []
          if (response.ok) {
            const info = await response.json()
            if (info && typeof info === 'object') {
              const active = Date.now() - Number(info.at || 0) < 20_000
              const label = info.action ? (ACTION_SHORT[info.action] || info.action) : '操作'
              nextItems = [{
                id: 'window-' + String(info.window == null ? 'unknown' : info.window),
                status: active ? 'running' : 'done',
                text: (typeof info.title === 'string' && info.title ? info.title : '电脑操作') + ' · ' + label,
                time: active ? '执行中' : Number(info.at || 0),
                details: { statusText: active ? '执行中' : '空闲' },
              }]
            }
          }
          if (JSON.stringify(nextItems) !== JSON.stringify(items)) {
            items = nextItems
            for (const listener of [...listeners]) {
              try { listener() } catch { /* listener failure must not stop polling */ }
            }
          }
        } catch { /* keep the last snapshot while the host is unreachable */ }
        busy = false
      }
      const entry = {
        getSnapshot: () => items,
        subscribe: (listener) => {
          listeners.add(listener)
          if (listeners.size === 1) {
            void poll()
            timer = setInterval(poll, 2000)
          }
          return () => {
            listeners.delete(listener)
            if (listeners.size === 0 && timer) {
              clearInterval(timer)
              timer = null
            }
          }
        },
      }
      activitySnapshots.set(key, entry)
      return entry
    }

    function ComputerLivePreview() {
      const [view, setView] = useState({ info: null, source: null })
      useEffect(() => {
        let alive = true
        let timer = null
        let lastUrl = null
        async function tick() {
          let info = null
          try {
            const response = await fetch('/dsh-computer-use/live', { cache: 'no-store', credentials: 'same-origin' })
            if (!alive) return
            if (response.ok) info = await response.json()
          } catch {
            info = null
          }
          if (!alive) return
          let source = null
          if (info && typeof info === 'object' && Date.now() - Number(info.at || 0) < 60_000) {
            try {
              const image = await fetch('/dsh-computer-use/live/preview?t=' + Date.now(), {
                cache: 'no-store',
                credentials: 'same-origin',
              })
              if (!alive) return
              if (image.ok) {
                const blob = await image.blob()
                if (!alive) return
                const url = URL.createObjectURL(blob)
                const previous = lastUrl
                lastUrl = url
                if (previous) URL.revokeObjectURL(previous)
                source = url
              }
            } catch { /* keep hidden this tick */ }
          }
          if (!alive) return
          if (!source && lastUrl) {
            URL.revokeObjectURL(lastUrl)
            lastUrl = null
          }
          setView({ info: source ? info : null, source })
          if (alive) timer = setTimeout(tick, 1500)
        }
        void tick()
        return () => {
          alive = false
          if (timer) clearTimeout(timer)
          if (lastUrl) URL.revokeObjectURL(lastUrl)
        }
      }, [])
      if (!view.info || !view.source) return null
      const info = view.info
      const title = typeof info.title === 'string' && info.title ? info.title : '电脑操作'
      const action = typeof info.action === 'string' && info.action ? (ACTION_SHORT[info.action] || info.action) : ''
      return h('div', {
        'data-computer-live': 'true',
        style: {
          position: 'fixed', right: 18, bottom: 18, width: 280, zIndex: 10, pointerEvents: 'auto',
          borderRadius: 12, overflow: 'hidden', background: 'rgba(20,26,40,0.92)', color: '#e8eefc',
          border: '1px solid rgba(91,140,255,0.45)', boxShadow: '0 10px 30px rgba(0,0,0,0.35)',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 6, padding: '6px 10px', fontSize: 12 } },
        h('span', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, title),
        action ? h('span', { style: { fontSize: 11, opacity: 0.65, whiteSpace: 'nowrap' } }, '· ' + action) : null),
      h('img', { src: view.source, alt: '电脑操作实时预览', style: { display: 'block', width: '100%' } }))
    }

    const CONFIG_FIELDS = [
      { key: 'inlineScreenshots', label: '内联截图', kind: 'boolean', hint: 'screenshot 结果以图片显示；关闭后只给 PNG 路径' },
      { key: 'animations', label: '桌面动画', kind: 'boolean', hint: '虚拟指针、点击涟漪与脉动；关闭后静态高亮' },
      { key: 'restoreForeground', label: '恢复前台', kind: 'boolean', hint: 'type 后尝试恢复原前台窗口' },
      { key: 'receiptSeconds', label: '回执秒数', kind: 'number', hint: '完成回执保留 0–120 秒', min: 0, max: 120 },
      { key: 'taskbarBadge', label: '任务栏徽标', kind: 'boolean', hint: '执行时在任务栏显示徽标' },
      { key: 'trayFallback', label: '托盘回执', kind: 'boolean', hint: '卡片隐藏时保留托盘回执' },
    ]

    function ComputerConfigPage(props) {
      const form = props.form
      const state = form && form.state
      const value = state && state.value && typeof state.value === 'object' ? state.value : {}
      const [draft, setDraft] = useState({})
      const [saving, setSaving] = useState(false)
      const [message, setMessage] = useState('')
      const [apps, setApps] = useState([])
      const [appMessage, setAppMessage] = useState('')
      useEffect(() => {
        if (props.view !== 'page') return
        let alive = true
        fetch('/dsh-computer-use/apps', { cache: 'no-store', credentials: 'same-origin' })
          .then((response) => response.ok ? response.json() : null)
          .then((list) => { if (alive && Array.isArray(list)) setApps(list) })
          .catch(() => {})
        return () => { alive = false }
      }, [props.view])
      const setPermission = async (app, permission) => {
        try {
          const response = await fetch('/dsh-computer-use/apps/permission', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: app.key, permission }),
          })
          const result = await response.json().catch(() => null)
          if (result && Array.isArray(result.apps)) setApps(result.apps)
          setAppMessage(result && result.ok ? '已保存' : (result && result.error) || '保存失败')
        } catch {
          setAppMessage('保存失败')
        }
      }
      if (props.view === 'summary') return h('span', null, '内联截图、桌面动画、前台恢复与回执设置')
      if (!form || !state) return h('div', { style: { fontSize: 12, opacity: 0.6 } }, '配置不可用')
      const writable = state.writable !== false
      const current = (field) => Object.prototype.hasOwnProperty.call(draft, field) ? draft[field] : value[field]
      const setField = (field, next) => {
        setDraft((previous) => ({ ...previous, [field]: next }))
        setMessage('')
      }
      const save = async () => {
        const ops = []
        for (const field of CONFIG_FIELDS) {
          if (!Object.prototype.hasOwnProperty.call(draft, field.key)) continue
          const next = draft[field.key]
          if (next === value[field.key]) continue
          ops.push({ op: 'set', path: [field.key], value: next })
        }
        if (ops.length === 0) { setMessage('没有修改'); return }
        setSaving(true)
        try {
          const accepted = await form.mutate(ops, state.revision)
          if (accepted) { setDraft({}); setMessage('已保存') }
          else setMessage('保存被拒绝（配置可能已被修改，请重试）')
        } catch {
          setMessage('保存失败')
        }
        setSaving(false)
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13 } },
        CONFIG_FIELDS.map((field) => h('label', { key: field.key, style: { display: 'flex', alignItems: 'flex-start', gap: 10 } },
          field.kind === 'boolean'
            ? h('input', {
              type: 'checkbox',
              checked: current(field.key) !== false,
              disabled: !writable || saving,
              onChange: (event) => setField(field.key, event.target.checked),
            })
            : h('input', {
              type: 'number',
              min: field.min,
              max: field.max,
              value: Number.isFinite(Number(current(field.key))) ? Number(current(field.key)) : '',
              disabled: !writable || saving,
              onChange: (event) => {
                const next = Number(event.target.value)
                if (Number.isFinite(next)) setField(field.key, Math.max(field.min, Math.min(field.max, Math.trunc(next))))
              },
              style: { width: 80 },
            }),
          h('span', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
            h('span', { style: { fontWeight: 500 } }, field.label),
            h('span', { style: { fontSize: 11, opacity: 0.6 } }, field.hint),
          ),
        )),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h('button', {
            type: 'button',
            disabled: !writable || saving,
            onClick: save,
            style: {
              padding: '4px 12px', borderRadius: 6, border: '1px solid rgba(127,127,127,0.35)',
              background: 'transparent', color: 'inherit', cursor: writable && !saving ? 'pointer' : 'default',
            },
          }, saving ? '保存中…' : '保存'),
          message ? h('span', { style: { fontSize: 12, opacity: 0.7 } }, message) : null,
        ),
        h('div', { style: { borderTop: '1px solid rgba(127,127,127,0.2)', paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 8 } },
          h('div', { style: { fontWeight: 600 } }, '应用权限'),
          h('div', { style: { fontSize: 11, opacity: 0.6 } }, '询问：沿用动作级审批；允许：该应用跳过动作审批；拒绝：阻止观察和操作'),
          apps.length === 0
            ? h('div', { style: { fontSize: 12, opacity: 0.6 } }, '还没有记录到应用。先用 computer 工具观察一个窗口。')
            : apps.map((app) => h('div', { key: app.key, style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h('span', {
                style: {
                  flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap', fontSize: 12,
                },
              }, app.key + (app.title ? ' · ' + app.title : '')),
              h('select', {
                value: app.permission || 'ask',
                onChange: (event) => { void setPermission(app, event.target.value) },
                style: {
                  fontSize: 12, background: 'transparent', color: 'inherit',
                  border: '1px solid rgba(127,127,127,0.3)', borderRadius: 6, padding: '2px 6px',
                },
              },
              h('option', { value: 'ask' }, '询问'),
              h('option', { value: 'allow' }, '允许'),
              h('option', { value: 'deny' }, '拒绝')),
            )),
          appMessage ? h('div', { style: { fontSize: 11, opacity: 0.7 } }, appMessage) : null,
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
          name: 'tool.call.toolview',
          key: 'computer',
        }, ComputerToolRow))
        ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
          name: 'conversation.session.panel.section',
          id: 'computer-use-preview',
          order: 410,
          label: '电脑操作预览',
        }, ComputerPreviewSection))
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-computer-use-windows#computer-use-windows',
        }, ComputerConfigPage))
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'computer-use-live',
          order: 6,
        }, ComputerLivePreview))
        if (typeof ctx.inject === 'function') {
          ctx.inject(['sessionPanelActivities'], (scope) => {
            scope.effect(() => scope.sessionPanelActivities.register({
              id: 'computer-use-windows',
              order: 420,
              title: () => '电脑操作',
              observe: (sessionId) => computerActivity(sessionId),
            }))
          })
        }
      },
    }
  },
})
