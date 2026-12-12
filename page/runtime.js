// magpie-model-fingerprint — 页面宿主层。
//
// 插件原本的界面（page/client.js）是给 DSH 的 Web 客户端写的：它以
// `window.__ModuleLoader__.load({ id, factory })` 注册一个模块，只 `require('react')`，
// 然后用 `ctx.get('locale')` / `ctx.get('slots')` / `ctx.effect` 拿词典和挂载点。
//
// 这个文件把那三样补上：模块加载器、词典、插槽。界面代码因此一行都不用改。

;(function () {
  'use strict'

  const modules = new Map()

  window.__ModuleLoader__ = {
    modules,
    load(entry) {
      if (!entry || typeof entry.id !== 'string' || typeof entry.factory !== 'function') return
      modules.set(entry.id, entry)
    },
    require(name) {
      if (name === 'react') return window.React
      if (name === 'react-dom') return window.ReactDOM
      throw new Error('页面里没有模块：' + name)
    },
  }

  function detectLang() {
    const fromQuery = new URLSearchParams(location.search).get('lang')
    if (fromQuery) return /^zh/i.test(fromQuery) ? 'zh' : 'en'
    const fromNav = String(navigator.language || 'zh').toLowerCase()
    return fromNav.startsWith('zh') ? 'zh' : 'en'
  }

  /**
   * 造一个够用的插件上下文。
   * @returns `{ ctx, slots, locale, lang }`。
   */
  window.createMagpieHost = function createMagpieHost() {
    const lang = detectLang()
    const dicts = new Map()
    const disposers = []

    const locale = {
      lang,
      register(namespace, dict) {
        if (typeof namespace !== 'string' || !dict || typeof dict !== 'object') return
        dicts.set(namespace, dict)
      },
      // 插件在 register 之前就先 bind 了一份 t，所以词典要等到调用时再查。
      bind(namespace) {
        return function t(key) {
          const dict = dicts.get(namespace) || {}
          const table = dict[lang] || dict.en || dict.zh || {}
          if (typeof table[key] === 'string') return table[key]
          const fallback = dict.zh || dict.en || {}
          if (typeof fallback[key] === 'string') return fallback[key]
          return key
        }
      },
    }

    // 插槽：`main` 是主界面，其余（侧边栏入口）在这里没有位置，注册了也不显示。
    const slots = new Map()
    const slotApi = {
      inject(name, factory) {
        try {
          return factory()
        } catch (error) {
          console.error('[model-fingerprint] 插槽注入失败', name, error)
          return undefined
        }
      },
      register(spec, component) {
        if (!spec || typeof spec.name !== 'string') return () => {}
        const key = String(spec.key ?? spec.id ?? '')
        const id = `${spec.name}:${key}`
        let props = {}
        try {
          props = typeof spec.inject === 'function' ? spec.inject() || {} : {}
        } catch {
          props = {}
        }
        slots.set(id, { spec, component, props })
        return () => slots.delete(id)
      },
      /** 取某个插槽注册的组件（页面只用 `main`）。 */
      take(name) {
        for (const [id, value] of slots) {
          if (value.spec.name === name) return value
        }
        return null
      },
    }

    const ctx = {
      locale,
      slots: slotApi,
      get(name) {
        if (name === 'locale') return locale
        if (name === 'slots') return slotApi
        return undefined
      },
      effect(fn) {
        try {
          const dispose = fn()
          if (typeof dispose === 'function') disposers.push(dispose)
        } catch (error) {
          console.error('[model-fingerprint] effect 失败', error)
        }
        return () => {}
      },
      dispose() {
        while (disposers.length) {
          const dispose = disposers.pop()
          try {
            dispose()
          } catch {
            /* 已经释放 */
          }
        }
      },
    }

    return { ctx, slots: slotApi, locale, lang }
  }
})()
