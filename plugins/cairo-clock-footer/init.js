// Window Plugin: cairo-clock-footer v0.5.0 (contract 1.22, zero-build, update-safe)
// v0.5.0 (experimental): optional WGSL shader on the "timeline" region that recolors the
//   glyphs of Markdown inline-code pills to the theme's `markdown-code` color.
//   - Switches live in a section on Settings -> General (`inlineCodeYellowShader` and
//     `inlineCodeYellowBubbles`, both default on); turning one off re-applies or withdraws the
//     shader at once (Contribution.Withdraw), no restart.
//   - 2026-12-20 fixes: a glyph must end in RUN_PX (3) consecutive pill pixels (removes stray dots
//     on body text and the scroll-down arrow); user-bubble chips use background-bg-layer-03.
//   - Every color is read from the active theme variant at runtime and passed via u_rune.params.
//   - Dark `markdown-code` / `markdown-code-block` / `text-text-code-accent` are #facc15ff (clear
//     yellow, same as state-fg-warning; block strings keep #d7ba7dff), so an official roles.code fix
//     would work on its own; the shader then sees no gray glyphs and passes pixels through.
//   - background-bg-layer-02 moved off #2d2d30 so cards are not mistaken for pills.
// Fixes vs v0.2.0:
//   1) Removed Intl.DateTimeFormat dependency (rune embedded runtime returned null!).
//      Uses pure UTC+2/+3 Egypt DST math -> "Today, 3:54 PM" / "Dec 8, 7:37 AM".
//   2) Uses Server.EncodeUri() and passes explicit `null` body to Server.RequestAsync GET.
//   3) Logs diagnostics safely via Console service; never throws.
//   4) Full 8-digit #rrggbbaa hex tokens in both `overrides` and `v2Overrides` (matching built-in themes).
const plugin = require('@opencode/plugin')
const ui = require('@opencode/ui')

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function lastDayOfWeek(year, monthIndex, targetDow) {
  // monthIndex: 0-based; targetDow: 0=Sun..6=Sat
  const lastDate = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate()
  for (let d = lastDate; d >= 1; d -= 1) {
    if (new Date(Date.UTC(year, monthIndex, d)).getUTCDay() === targetDow) return d
  }
  return lastDate
}

function cairoOffsetHours(utcMs) {
  // Egypt DST (Law 24/2023): last Friday of April 00:00 EET (Thu 22:00Z) -> last Thursday of October 24:00 EEST (Thu 21:00Z)
  const y = new Date(utcMs).getUTCFullYear()
  const aprLastFri = lastDayOfWeek(y, 3, 5)
  const dstStart = Date.UTC(y, 3, aprLastFri - 1, 22, 0, 0)
  const octLastThu = lastDayOfWeek(y, 9, 4)
  const dstEnd = Date.UTC(y, 9, octLastThu, 21, 0, 0)
  return utcMs >= dstStart && utcMs < dstEnd ? 3 : 2
}

function formatCairo(timestamp, now = Date.now()) {
  const ts = Number(timestamp)
  if (!Number.isFinite(ts) || ts <= 0) return null
  try {
    const offMs = cairoOffsetHours(ts) * 3600000
    const d = new Date(ts + offMs)
    const nowOffMs = cairoOffsetHours(now) * 3600000
    const n = new Date(now + nowOffMs)
    if (!Number.isFinite(d.getTime())) return null

    const sameDay =
      d.getUTCFullYear() === n.getUTCFullYear() &&
      d.getUTCMonth() === n.getUTCMonth() &&
      d.getUTCDate() === n.getUTCDate()
    const dayLabel = sameDay ? 'Today' : `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`

    const h24 = d.getUTCHours()
    const suffix = h24 >= 12 ? 'PM' : 'AM'
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12
    const min = String(d.getUTCMinutes()).padStart(2, '0')
    return `${dayLabel}, ${h12}:${min} ${suffix}`
  } catch {
    return null
  }
}

const YELLOW_BLUE_THEME = {
  id: 'yellow-blue',
  name: 'Yellow Blue',
  light: {
    palette: {
      neutral: '#ffffffff',
      ink: '#24292fff',
      primary: '#005fb8ff',
      accent: '#005fb8ff',
      interactive: '#005fb8ff',
      success: '#198b43ff',
      warning: '#8e7231ff',
      error: '#a31515ff',
      info: '#005fb8ff',
    },
    overrides: {
      'markdown-code': '#a31515ff',
      'markdown-code-block': '#24292fff',
      'markdown-link': '#005fb8ff',
      'markdown-link-text': '#005fb8ff',
      'markdown-strong': '#111111ff',
      'markdown-heading': '#111111ff',
      'text-base': '#24292fff',
      'text-strong': '#111111ff',
      'text-interactive-base': '#005fb8ff',
    },
    v2Overrides: {
      'background-bg-base': '#ffffffff',
      'background-bg-code-path': '#e8f3ffff',
      'text-text-base': '#24292fff',
      'text-text-accent': '#005fb8ff',
      'text-text-accent-hover': '#00478aff',
      'text-text-code-accent': '#a31515ff',
      'text-text-code-path': '#005fb8ff',
      'icon-icon-accent': '#005fb8ff',
      'icon-icon-accent-hover': '#00478aff',
    },
  },
  dark: {
    palette: {
      neutral: '#1e1e1eff',
      ink: '#d4d4d4ff',
      primary: '#4daafcff',
      accent: '#4daafcff',
      interactive: '#4daafcff',
      success: '#6bcb77ff',
      warning: '#facc15ff',
      error: '#ef4444ff',
      info: '#4daafcff',
    },
    overrides: {
      'markdown-code': '#facc15ff',
      'markdown-code-block': '#facc15ff',
      'markdown-link': '#4daafcff',
      'markdown-link-text': '#4daafcff',
      'markdown-strong': '#eaeaeaff',
      'markdown-heading': '#eaeaeaff',
      'text-base': '#d4d4d4ff',
      'text-strong': '#eaeaeaff',
      'text-interactive-base': '#4daafcff',
      'syntax-constant': '#d7ba7dff',
      'syntax-string': '#d7ba7dff',
    },
    v2Overrides: {
      'background-bg-base': '#1e1e1eff',
      'background-bg-deep': '#181818ff',
      'background-bg-layer-01': '#252526ff',
      'background-bg-layer-02': '#25252aff',
      'background-bg-layer-03': '#37373dff',
      'background-bg-layer-04': '#45454dff',
      'background-bg-accent': '#1f6febff',
      'background-bg-code-path': '#142636ff',
      'text-text-base': '#d4d4d4ff',
      'text-text-muted': '#a6a6a6ff',
      'text-text-faint': '#808080ff',
      'text-text-accent': '#4daafcff',
      'text-text-accent-hover': '#7dcfffff',
      'text-text-code-accent': '#facc15ff',
      'text-text-code-path': '#4daafcff',
      'text-text-contrast': '#eaeaeaff',
      'icon-icon-accent': '#4daafcff',
      'icon-icon-accent-hover': '#7dcfffff',
      'border-border-focus': '#4daafcff',
      'state-fg-warning': '#facc15ff',
      'state-border-warning': '#facc15ff',
      'state-bg-warning': '#3a2e05ff',
      'state-fg-danger': '#ef4444ff',
      'state-border-danger': '#ef4444ff',
      'state-bg-danger': '#5c1010ff',
    },
  },
}

// ---- v0.5.0: experimental inline-code shader -------------------------------------------------
const THEME_KEY = 'cairo-clock-footer:' + YELLOW_BLUE_THEME.id
const SHADER_FILE = 'inline_code_yellow.wgsl'
const SHADER_SETTING = 'inlineCodeYellowShader'
// rune-kit-core markdown/style.rs @be9106a: `code_bg: k.alpha(c.text_base, 0.08)` (sRGB blend).
const PILL_ALPHA = 0.08
const PILL_TOL = 3 / 255 // pill must match within ~3/255 (8-bit rounding of the blended pill)
const LINE_TOL = 0.04 // how far off the pill->text color segment a glyph pixel may be
const SCAN_PTS = 14 // how far (points) to look for the pill edge around a glyph pixel
const MIN_COVERAGE = 0.1 // ignore pixels that are barely brighter than the pill
// v0.5.1: a glyph counts as "inside a pill" only when it ends in this many consecutive pill
// pixels; one anti-aliased edge pixel of body text can equal the pill color, three cannot.
const RUN_PX = 3
const BUBBLE_SETTING = 'inlineCodeYellowBubbles'

function hexToRgb01(hex) {
  const m = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(String(hex || '').trim())
  if (!m) return null
  const n = parseInt(m[1], 16)
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

// Colors for the shader, all taken from the theme variant itself (no duplicated literals).
function variantColors(variant) {
  const v2 = (variant && variant.v2Overrides) || {}
  const ov = (variant && variant.overrides) || {}
  const pal = (variant && variant.palette) || {}
  const bg = hexToRgb01(v2['background-bg-base'] || pal.neutral)
  const text = hexToRgb01(v2['text-text-base'] || ov['text-base'] || pal.ink)
  const gold = hexToRgb01(ov['markdown-code'] || v2['text-text-code-accent'])
  if (!bg || !text || !gold) return null
  // The pill as painted: text_base at 8% over bg_base, rounded to 8 bits like the framebuffer.
  const pill = bg.map((b, i) => Math.round((b + PILL_ALPHA * (text[i] - b)) * 255) / 255)
  // User message bubbles show the prompt as rich text, whose inline code is painted with
  // rune-kit-core `kit_rich_style`: `code_bg: k.c.layer_03` (controls/text_input/mod.rs @be9106a).
  const bubblePill = hexToRgb01(v2['background-bg-layer-03'])
  return { bg, pill, text, gold, bubblePill }
}

function toHex(rgb) {
  return '#' + rgb.map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('')
}

function setupInlineCodeShader(ctx, log) {
  const Shaders = ctx.GetService('Shaders')
  const Theme = ctx.GetService('Theme')
  if (!Shaders || typeof Shaders.SetWindowShader !== 'function') {
    log('Shaders service unavailable (needs the "shaders" capability and Enable)')
    return
  }

  // The on/off switch, saved by the host for this plugin (falls back to in-memory).
  let enabled = null
  try {
    enabled = ctx.GetService('Store').Value(SHADER_SETTING, true)
  } catch (err) {
    log('Store unavailable, switch will not persist: ' + String(err))
    const sig = ctx.CreateSignal()
    let value = true
    enabled = {
      Get: () => value,
      Set: (v) => { if (v !== value) { value = v; sig.Fire(v) } },
      Changed: sig,
    }
  }

  let bubbles = null
  try {
    bubbles = ctx.GetService('Store').Value(BUBBLE_SETTING, true)
  } catch (err) {
    const sig2 = ctx.CreateSignal()
    let v2 = true
    bubbles = { Get: () => v2, Set: (v) => { if (v !== v2) { v2 = v; sig2.Fire(v) } }, Changed: sig2 }
  }

  let shaderId = null
  let active = null
  let lastKey = ''

  function ensureShader() {
    if (shaderId) return shaderId
    shaderId = Shaders.Load(SHADER_FILE, 'fs_main')
    if (!shaderId) {
      log('Shaders.Load(' + SHADER_FILE + ') returned null')
      return null
    }
    log('shader loaded id=' + shaderId)
    const report = () => {
      try {
        const st = Shaders.Status(shaderId)
        log('shader status: ' + st)
        if (st === 'pending') task.delay(2, report)
      } catch (err) {
        log('shader status error: ' + String(err))
      }
    }
    task.delay(1, report)
    return shaderId
  }

  function withdraw(reason) {
    if (active) {
      try { active.Withdraw() } catch { /* ignore */ }
      active = null
      log('shader withdrawn: ' + reason)
    }
    lastKey = ''
  }

  function apply() {
    try {
      if (enabled.Get() === false) return withdraw('switch off')
      const info = Theme.Current()
      if (!info || info.id !== THEME_KEY) return withdraw('theme is ' + (info ? info.id : 'unknown'))
      const dark = Theme.IsDark()
      const c = variantColors(dark ? YELLOW_BLUE_THEME.dark : YELLOW_BLUE_THEME.light)
      if (!c) return withdraw('theme colors unreadable')
      const id = ensureShader()
      if (!id) return
      const bubbleOn = bubbles.Get() !== false && !!c.bubblePill
      const pill2 = c.bubblePill || c.pill
      const params = [...c.bg, ...c.pill, ...c.text, ...c.gold, PILL_TOL, LINE_TOL, SCAN_PTS, MIN_COVERAGE,
        RUN_PX, ...pill2, bubbleOn ? 1 : 0]
      const key = params.map((x) => x.toFixed(5)).join(',')
      if (active && key === lastKey) return
      withdraw('re-apply')
      active = Shaders.SetWindowShader('timeline', {
        shader: id,
        uniforms: params,
        clock: false,
        pending: 'unshaded',
        order: 10,
      })
      lastKey = key
      let resolved = ''
      try {
        resolved = ' | Theme.Resolve bg-base=' + Theme.Resolve('bg-base') + ' text-base=' + Theme.Resolve('text-base') +
          ' markdown-code=' + Theme.Resolve('markdown-code')
      } catch { /* diagnostics only */ }
      log('shader on timeline (dark=' + dark + ') bg=' + toHex(c.bg) + ' pill=' + toHex(c.pill) + ' text=' +
        toHex(c.text) + ' gold=' + toHex(c.gold) + ' bubblePill=' + (bubbleOn ? toHex(pill2) : 'off') + ' run=' + RUN_PX + resolved)
    } catch (err) {
      log('shader apply error: ' + String(err))
    }
  }

  // v0.5.1: a section on Settings > General (an AddSetting row alone is only a search entry in
  // OpenCode Desktop 2.6.6 and never drew its switch).
  let page = null
  page = ctx.AddSettingsPage({
    id: 'inline-code-yellow',
    title: 'Yellow inline code',
    page: 'general',
    entries: [
      {
        id: 'inline-code-yellow-shader',
        title: 'Yellow inline code (experimental shader)',
        description: "Recolors inline `code` pills on the timeline with the theme's markdown-code color.",
        keywords: 'inline code yellow gold shader markdown pill inlineCodeYellowShader',
      },
      {
        id: 'inline-code-yellow-bubbles',
        title: 'Yellow inline code in your messages',
        description: 'Also recolors inline code inside your own message bubbles.',
        keywords: 'inline code yellow bubble user message inlineCodeYellowBubbles',
      },
    ],
    render: () => ui.settingsList({ key: 'inline-code-yellow-list', title: 'Yellow inline code' }, [
      ui.settingsRow({
        id: 'inline-code-yellow-shader',
        title: 'Yellow inline code (experimental shader)',
        description: "Recolors inline `code` pills on the timeline with the theme's markdown-code color. " +
          'It works on pixels: turn it off if anything else changes color.',
      }, ui.switch({
        key: 'inline-code-yellow-shader-switch',
        label: 'Yellow inline code',
        checked: enabled.Get() !== false,
        onChange: (event) => enabled.Set(!!(event && event.checked === true)),
      })),
      ui.settingsRow({
        id: 'inline-code-yellow-bubbles',
        title: 'Also in your messages',
        description: 'Recolors inline code inside your own message bubbles too (needs the switch above).',
      }, ui.switch({
        key: 'inline-code-yellow-bubbles-switch',
        label: 'Yellow inline code in your messages',
        checked: bubbles.Get() !== false,
        disabled: enabled.Get() === false,
        onChange: (event) => bubbles.Set(!!(event && event.checked === true)),
      })),
    ]),
  })
  const onSwitch = () => {
    apply()
    try { if (page) page.Refresh() } catch { /* ignore */ }
  }
  enabled.Changed.Connect(onSwitch)
  bubbles.Changed.Connect(onSwitch)
  Theme.Changed.Connect(() => apply())
  apply()
}

module.exports = plugin.defineWindow((ctx) => {
  const Console = ctx.GetService ? ctx.GetService('Console') : null
  const log = (msg) => {
    try {
      if (Console && typeof Console.Log === 'function') Console.Log('[cairo-clock-footer] ' + msg)
    } catch { /* ignore */ }
  }

  try {
    if (typeof ctx.AddTheme === 'function') {
      ctx.AddTheme(YELLOW_BLUE_THEME)
      log('theme registered: cairo-clock-footer:yellow-blue')
    }
  } catch (err) {
    log('AddTheme error: ' + String(err))
  }

  try {
    setupInlineCodeShader(ctx, log)
  } catch (err) {
    log('inline-code shader setup error: ' + String(err))
  }

  const Server = ctx.GetService('Server')
  const changed = ctx.CreateSignal()
  const tsCache = {}
  const inFlight = {}

  function encodePart(val) {
    const s = String(val || '')
    try {
      if (Server && typeof Server.EncodeUri === 'function') return Server.EncodeUri(s)
    } catch { /* fallback */ }
    try {
      if (typeof encodeURIComponent === 'function') return encodeURIComponent(s)
    } catch { /* fallback */ }
    return s
  }

  function extractTimestamp(json) {
    const d = json && json.data ? json.data : json
    const t = d && d.time ? d.time : null
    if (!t) return null
    const val = Number(t.completed || t.streamed || t.created || 0)
    return Number.isFinite(val) && val > 0 ? val : null
  }

  function requestTimestamp(sid, mid) {
    const key = sid + ':' + mid
    if (Object.prototype.hasOwnProperty.call(tsCache, key) || inFlight[key]) return
    if (!Server || typeof Server.RequestAsync !== 'function') {
      tsCache[key] = null
      log('Server.RequestAsync unavailable')
      return
    }
    inFlight[key] = true
    const path = '/api/session/' + encodePart(sid) + '/message/' + encodePart(mid)
    const run = async () => {
      try {
        const res = await Server.RequestAsync('GET', path, null)
        const ts = res && res.ok ? extractTimestamp(res.json) : null
        tsCache[key] = ts
        if (!res || !res.ok) log('GET failed ' + path + ' status=' + (res ? res.status : 'none') + ' err=' + (res && res.error ? res.error : ''))
      } catch (err) {
        tsCache[key] = null
        log('GET exception ' + String(err))
      } finally {
        delete inFlight[key]
        try { changed.Fire() } catch { /* ignore */ }
      }
    }
    if (typeof task !== 'undefined' && task && typeof task.spawn === 'function') {
      task.spawn(run)
    } else {
      run()
    }
  }

  ctx.AddSlot({
    id: 'cairo-clock',
    at: 'session.message.footer',
    order: 100,
    render: (view, props) => {
      const ver = changed && typeof changed.Version === 'function' ? changed.Version() : 0
      if (!props || !props.completed || !props.messageId || !props.sessionId) return null
      const key = props.sessionId + ':' + props.messageId
      if (!Object.prototype.hasOwnProperty.call(tsCache, key)) {
        requestTimestamp(props.sessionId, props.messageId)
        return null
      }
      const label = formatCairo(tsCache[key])
      if (!label) return null
      return view.Memo('ccf-' + key, ver + ':' + label, () =>
        ui.text('· ' + label, { size: 12, color: 'text-weak' })
      )
    },
  })
})
