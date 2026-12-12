// magpie-model-fingerprint — 界面入口。
//
// 这一页由插件自己的本地服务提供（不是 magpie 的沙箱页），所以能直接 fetch
// 自己的 `/dsh-model-fingerprint/*` 接口。流程：读主题与语言 → 装上插件模块 →
// 把它注册的 `main` 插槽渲染到 #root。

;(function () {
  'use strict'

  const params = new URLSearchParams(location.search)

  // ---------------------------------------------------------------- 主题

  const theme = String(params.get('theme') || '').toLowerCase()
  if (theme === 'dark' || theme === 'light') {
    document.documentElement.dataset.theme = theme
  } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    document.documentElement.dataset.theme = 'dark'
  }

  // magpie 把主题色以 `{ bg, fg, muted, accent, … }` 交给带路页，这里照它的
  // 命名装成 `--magpie-*`，theme.css 再映射到界面用的 `--dsw-alias-*`。
  const tokens = params.get('tokens')
  if (tokens) {
    try {
      const decoded = JSON.parse(decodeURIComponent(escape(atob(tokens))))
      if (decoded && typeof decoded === 'object') {
        for (const [key, value] of Object.entries(decoded)) {
          if (typeof value === 'string' && value) {
            document.documentElement.style.setProperty(`--magpie-${key}`, value)
          }
        }
      }
    } catch (error) {
      console.warn('[model-fingerprint] 主题色读取失败', error)
    }
  }

  // ---------------------------------------------------------------- 装载

  const root = document.getElementById('root')

  function fail(message, detail) {
    if (!root) return
    root.innerHTML = ''
    const box = document.createElement('div')
    box.className = 'mf_boot_error'
    const title = document.createElement('h1')
    title.textContent = '模型指纹没能启动'
    const text = document.createElement('p')
    text.textContent = message
    box.append(title, text)
    if (detail) {
      const pre = document.createElement('pre')
      pre.textContent = String(detail)
      box.append(pre)
    }
    root.append(box)
  }

  try {
    const loader = window.__ModuleLoader__
    const entry = loader && loader.modules ? loader.modules.get('dsh-model-fingerprint') : null
    if (!entry) throw new Error('插件模块没有注册（client.js 没加载到）。')
    if (!window.React || !window.ReactDOM) throw new Error('React 没有加载到。')

    const host = window.createMagpieHost()
    const exported = entry.factory(loader.require)
    if (typeof exported?.apply !== 'function') throw new Error('插件模块没有导出 apply()。')
    exported.apply(host.ctx)

    const slot = host.slots.take('main')
    if (!slot || typeof slot.component !== 'function') throw new Error('插件没有注册主界面插槽。')

    window.__magpieModelFingerprint = { host, exported }

    const container = window.ReactDOM.createRoot(root)
    container.render(window.React.createElement(slot.component, slot.props))
  } catch (error) {
    console.error('[model-fingerprint]', error)
    fail(error?.message || String(error), error?.stack)
  }
})()
