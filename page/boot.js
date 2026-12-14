// magpie-model-fingerprint — 带路页。
//
// magpie 把插件页放进一个沙箱 iframe：`connect-src 'none'`，脚本只能来自本目录，
// 也不能联网。所以这一页只做一件事：问 magpie 要主题、语言、端口，然后把框架
// 导航到插件自己的本地服务上——真正的界面在 `app.html`，由那个服务提供。
//
// 注意：不能先 fetch 探活（沙箱里连不上任何地址），只能直接导航。端口取自插件
// 设置，magpie 起服务时用的就是这个端口；在 `magpie web` 里它还会给一个代理地址
// （`magpie.service`），有的话优先走它。

;(function () {
  'use strict'

  const BOOT_MS = 6000
  const DEFAULT_PORT = 3487
  const STILL_HERE_MS = 8000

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
    if (hintEl) hintEl.textContent = text || ''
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
    if (retryEl) retryEl.hidden = false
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

  function encodeTokens(tokens) {
    if (!tokens || typeof tokens !== 'object') return ''
    try {
      return btoa(unescape(encodeURIComponent(JSON.stringify(tokens))))
    } catch {
      return ''
    }
  }

  function themeOf(context) {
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
      const options = await withTimeout(bridge.options.get(), 1500, null)
      const port = options && Number(options.port)
      if (Number.isFinite(port) && port > 0) return port
    }
    const fromQuery = Number(params.get('port'))
    if (Number.isFinite(fromQuery) && fromQuery > 0) return fromQuery
    return DEFAULT_PORT
  }

  async function run() {
    say('正在打开界面…')

    // magpie web 会把自己的代理地址交过来；桌面窗口没有，直接去本机端口。
    const proxied =
      bridge && typeof bridge.service === 'string' && /^https?:\/\//i.test(bridge.service)
        ? bridge.service
        : ''

    const ready = bridge && bridge.ready ? withTimeout(bridge.ready, BOOT_MS, null) : null
    const context = ready ? await ready : null
    const theme = themeOf(context)

    const base = proxied || `http://127.0.0.1:${await readPort()}`
    const url = new URL('/app.html', base.replace(/\/+$/, '') + '/')
    url.searchParams.set('theme', theme.dark ? 'dark' : 'light')
    url.searchParams.set('lang', theme.lang)
    const tokens = encodeTokens(theme.tokens)
    if (tokens) url.searchParams.set('tokens', tokens)

    note(url.origin)
    say('界面已就绪，正在切换…')

    // 导航失败时页面会留在原地（框架被沙箱拦住），留个后手。
    setTimeout(() => {
      fail('界面没能打开。', `目标地址：${url.toString()}`)
    }, STILL_HERE_MS)

    location.replace(url.toString())
  }

  if (retryEl) retryEl.addEventListener('click', () => location.reload())

  run().catch(error => {
    console.error('[model-fingerprint] 带路失败', error)
    fail('界面没能打开。', error && error.message ? error.message : String(error))
  })
})()
