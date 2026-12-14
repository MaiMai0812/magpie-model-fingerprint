// magpie-model-fingerprint — 插件入口。
//
// magpie 加载插件时把这里当模块求值，并在准备好之后调一次 `server()`。本地服务
// 在模块求值时就开始起（页面随时可能被点开），`server()` 只做两件事：确认服务在，
// 以及把设置里改过的端口接过来。

import { startServer } from './server.mjs'

const DEFAULT_PORT = 3487
const RETRY_MS = 3000

let current = null
let queue = Promise.resolve()
let stopped = false
let retryTimer = null
let wantedPort = Number(process.env.MAGPIE_MODEL_FINGERPRINT_PORT) || DEFAULT_PORT

/** 串行化启停，避免同时两次 ensure 抢同一个端口。 */
function withLock(task) {
  const next = queue.then(task, task)
  queue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

/**
 * 让服务跑在指定端口上。
 * @param port 想要的端口。
 * @param waitMs 端口被占时最多等多久。
 * @returns `{ port, url, close }`。
 */
function ensure(port, waitMs) {
  return withLock(async () => {
    if (current && current.port === port) return current
    if (current) {
      try {
        await current.close()
      } catch {
        /* 已经关了 */
      }
      current = null
    }
    current = await startServer({ port, waitMs })
    console.log(`[model-fingerprint] listening on ${current.url}`)
    return current
  })
}

/** 端口还被占着时，过几秒再试，直到起来或者插件被卸载。 */
function scheduleRetry() {
  if (stopped || retryTimer) return
  retryTimer = setTimeout(async () => {
    retryTimer = null
    if (stopped) return
    const info = await ensure(wantedPort, 1000).catch(() => null)
    if (!info) scheduleRetry()
  }, RETRY_MS)
  retryTimer.unref?.()
}

const booted = ensure(wantedPort, 1500).catch(error => {
  console.error('[model-fingerprint] 本地服务没能起来：', error?.message || error)
  scheduleRetry()
  return null
})

export default {
  id: 'magpie-model-fingerprint',

  /**
   * magpie 的插件生命周期。`options` 就是 `plugins.json` 里那份设置。
   * @param input magpie 给的运行环境（这里用不到）。
   * @param options 插件的设置，`port` 是页面服务的端口。
   */
  async server(input, options = {}) {
    await booted
    const wanted = Number(options?.port)
    const port = Number.isFinite(wanted) && wanted > 0 ? wanted : DEFAULT_PORT
    wantedPort = port
    const info = await ensure(port, 8000).catch(error => {
      console.error('[model-fingerprint] 服务没能按设置的端口起来：', error?.message || error)
      return null
    })
    if (!info) scheduleRetry()
    return info ? { port: info.port, url: info.url } : {}
  },

  /** 卸载时收摊。 */
  async stop() {
    stopped = true
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    if (!current) return
    const server = current
    current = null
    try {
      await server.close()
    } catch {
      /* 已经关了 */
    }
  },
}
