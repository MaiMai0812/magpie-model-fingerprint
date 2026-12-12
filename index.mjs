// magpie-model-fingerprint — 插件入口。
//
// magpie 加载插件时把这里当模块求值，并在准备好之后调一次 `server()`。本地服务
// 在模块求值时就开始起（页面随时可能被点开），`server()` 只做两件事：确认服务在，
// 以及把设置里改过的端口接过来。

import { startServer } from './server.mjs'

const DEFAULT_PORT = 3488

let current = null
let queue = Promise.resolve()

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
 * @returns `{ port, url, close }`。
 */
function ensure(port) {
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
    current = await startServer({ port })
    if (current.port !== port) {
      console.warn(
        `[model-fingerprint] 端口 ${port} 被占用，服务改在 ${current.port}；把插件设置里的 port 改成 ${current.port} 才能从页面打开。`,
      )
    }
    console.log(`[model-fingerprint] listening on ${current.url}`)
    return current
  })
}

const initialPort = Number(process.env.MAGPIE_MODEL_FINGERPRINT_PORT) || DEFAULT_PORT

const booted = ensure(initialPort).catch(error => {
  console.error('[model-fingerprint] 本地服务没能起来：', error?.message || error)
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
    const info = await ensure(port).catch(error => {
      console.error('[model-fingerprint] 服务没能按设置的端口起来：', error?.message || error)
      return null
    })
    return info ? { port: info.port, url: info.url } : {}
  },

  /** 卸载时收摊。 */
  async stop() {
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
