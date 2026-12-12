// magpie-model-fingerprint — 带路页。
//
// magpie 把插件页放进一个沙箱 iframe（`connect-src 'none'`，脚本只能来自本目录），
// 所以这一页只做一件事：问 magpie 要主题、语言、端口，然后把窗口带到插件自己的
// 本地服务上——真正的界面在 `app.html`，它由那个服务提供，接口同源。

;(function () {
  'use strict'

  const BOOT_MS = 6000
  const PROBE_MS = 1200
  const PROBE_SPAN = 12
  const DEFAULT_PORT = 3488

  const bridge = window.magpie
  const params = new URLSearchParams(location.search)
  const statusEl = document.getElementById('mf-status')
  const hintEl = document.getElementById('mf-hint')
  const retryEl = document.getElementById('mf-retry')
  const bootEl = document.getElementById('mf-boot')

  function say(text) {
    if (statusEl) statusEl.textContent = text
  }

  function note(text) {
    if (!hintEl) return
    hintEl.textContent = text || ''
  }

  function stopBoot() {
    const bar = bootEl && bootEl.querySelector('.bar')
    if (bar) bar.style.display = 'none'
  }

  function fail(message, detail) {
    stopBoot()
    if (bootEl) bootEl.dataset.state = 'error'
    say(message)
    note(detail)
    if (retryEl) {
      retryEl.hidden = false
      retryEl.onclick = () => {
        retryEl.hidden = true
        stopBoot()
        bootEl.dataset.state = ''
        run()
      }
    }
  }

  function encodeTokens(tokens) {
    if (!tokens || typeof tokens !== 'object') return ''
    try {
      const json = JSON.stringify(tokens)
      return btoa(unescape(encodeURIComponent(json)))
    } catch {
      return ''
    }
  }

  function withTimeout(promise, ms, fallback) {
    return new Promise(resolve => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve(fallback)
      }, ms)
      promise.then(
        value => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(value)
        },
        () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(fallback)
        },
      )
    })
  }

  function themeFromBridge(context) {
    const source = context && typeof context === 'object' ? context : {}
    const tokens = source.tokens && typeof source.tokens === 'object' ? source.tokens : {}
    const dark =
      typeof source.dark === 'boolean'
        ? source.dark
        : window.matchMedia
          ? window.matchMedia('(prefers-color-scheme: dark)').matches
          : true
    const lang = typeof source.lang === 'string' && source.lang ? source.lang : 'zh'
    return { dark, lang, tokens }
  }

  async function readPort() {
    if (bridge && bridge.options && typeof bridge.options.get === 'function') {
      const options = await withTimeout(bridge.options.get(), PROBE_MS, null)
      const port = options && Number(options.port)
      if (Number.isFinite(port) && port > 0) return port
    }
    const fromQuery = Number(params.get('port'))
    if (Number.isFinite(fromQuery) && fromQuery > 0) return fromQuery
    return DEFAULT_PORT
  }

  /** 这个地址是不是插件自己的服务（它认 `/dsh-model-fingerprint/state`）。 */
  async function servesPlugin(base) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = setTimeout(() => controller && controller.abort(), PROBE_MS)
    try {
      const response = await fetch(`${base.replace(/\/+$/, '')}/dsh-model-fingerprint/state`, {
        method: 'GET',
        cache: 'no-store',
        signal: controller ? controller.signal : undefined,
      })
      return response.ok
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  async function findBase(port) {
    const candidates = []
    if (bridge && typeof bridge.service === 'string' && /^https?:\/\//i.test(bridge.service)) {
      candidates.push(bridge.service)
    }
    for (let step = 0; step < PROBE_SPAN; step += 1) {
      candidates.push(`http://127.0.0.1:${port + step}`)
    }
    for (const base of candidates) {
      if (await servesPlugin(base)) return base
    }
    return ''
  }

  function go(base, theme) {
    const url = new URL('/app.html', base)
    url.searchParams.set('theme', theme.dark ? 'dark' : 'light')
    url.searchParams.set('lang', theme.lang)
    const tokens = encodeTokens(theme.tokens)
    if (tokens) url.searchParams.set('tokens', tokens)
    say('界面已就绪，正在切换…')
    location.replace(url.toString())
  }

  async function run() {
    say('正在打开界面…')
    note('')

    const ready = bridge && bridge.ready ? withTimeout(bridge.ready, BOOT_MS, null) : null
    const context = ready ? await ready : null
    const theme = themeFromBridge(context)

    const port = await readPort()
    const base = await findBase(port)
    if (!base) {
      fail(
        '本地服务没有应答。',
        `已尝试 127.0.0.1:${port}–${port + PROBE_SPAN - 1}${bridge && bridge.service ? ' 与 magpie 代理地址' : ''}。` +
          '若端口被别的程序占着，可在插件设置里改 port。',
      )
      return
    }

    go(base, theme)
  }

  if (retryEl) retryEl.addEventListener('click', () => location.reload())

  run().catch(error => {
    console.error('[model-fingerprint] 带路失败', error)
    fail('界面没能打开。', error && error.message ? error.message : String(error))
  })
})()
