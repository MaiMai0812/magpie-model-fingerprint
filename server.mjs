// magpie-model-fingerprint — 本地服务。
//
// magpie 的插件页面跑在 `sandbox="allow-scripts"` 的框架里：没有网络权限、
// 不能内嵌框架、不能用存储，唯一能做的联网动作是把自身导航到别处。所以
// `page/index.html` 只是一张「带路页」，真正的界面与 API 由这里的服务提供：
// 页面导航到 http://127.0.0.1:<port>/ 之后与 magpie 网关同源直连。
//
// 界面沿用插件原本的 client.js（React），API 路径前缀仍是 `/dsh-model-fingerprint`
// ——那是 client.js 里写死的前缀，保持不动，页面代码就不必改一行。

import http from 'node:http'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_CONFIG,
  activeJob,
  activeJobs,
  cancelJob,
  clearHistory,
  detectorInfo,
  generateChallenges,
  lastJob,
  pruneHistory,
  readCatalog,
  readJob,
  readState,
  saveConfig,
  startJob,
  writeCatalog,
} from './lib/engine.js'
import { gatewayService, defaultSelection, listCatalog, modelDetail } from './lib/llm.js'
import { gatewayBase } from './lib/gateway.js'

const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url))
const PAGE_DIR = path.join(PACKAGE_ROOT, 'page')
const ROUTE_PREFIX = '/dsh-model-fingerprint'
const MAX_BODY_BYTES = 2 * 1024 * 1024
const DEFAULT_PORT = 3487

/** 插件给引擎的宿主上下文：llm 服务由网关实现，其余服务没有。 */
const CTX = {
  get(name) {
    if (name === 'llm') return gatewayService
    return undefined
  },
}

// ---------------------------------------------------------------- HTTP 工具

// magpie 把页面放进 `sandbox="allow-scripts"` 的框架里，那是个**不透明来源**（`Origin: null`）：
// 页面 fetch 自己的本地服务已经算跨来源。两件事得配合，
// 否则浏览器只会丢一句 `Failed to fetch`，页面就报「连不上对方」：
//   1）接口响应带 CORS 头，页面才读得到；
//   2）请求带一个只有这页网页拿得到的凭证（服务在发 app.html 时把凭证写进去）。
//
// 凭证写进配置目录（跨进程重启不变），否则 magpie 重灌插件宿主之后，
// keepAlive 的老页面还拿着上一张令牌，一请求就 403。
const TOKEN_FILE = (() => {
  const home = process.platform === 'win32'
    ? (process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
    : (process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'))
  return path.join(home, 'magpie', 'model-fingerprint', 'page-token')
})()

function readOrCreatePageToken() {
  try {
    const saved = fs.readFileSync(TOKEN_FILE, 'utf8').trim()
    if (/^[0-9a-f-]{36}$/.test(saved)) return saved
  } catch {
    /* 头一次没有 */
  }
  const fresh = randomUUID()
  try {
    fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true })
    fs.writeFileSync(TOKEN_FILE, fresh, { mode: 0o600 })
  } catch {
    /* 写不下就只活这一程 */
  }
  return fresh
}

const pageToken = readOrCreatePageToken()

function corsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-MF-Token')
  res.setHeader('Access-Control-Max-Age', '86400')
}
function sendJson(res, status, payload) {
  corsHeaders(res)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(payload))
}

function sameOrigin(req) {
  const origin = req.headers.origin
  // 框架里的页面是不透明来源，浏览器给的就是字面量 `null`；凭证另外校验。
  if (!origin || origin === 'null') return true
  const host = req.headers.host
  if (!host) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      const error = new Error('请求体过大。')
      error.statusCode = 413
      throw error
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
}

function sendFile(res, file) {
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return false
  }
  if (!stat.isFile()) return false
  res.statusCode = 200
  res.setHeader('Content-Type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream')
  res.setHeader('Content-Length', String(stat.size))
  res.setHeader('Cache-Control', 'no-store')
  fs.createReadStream(file).pipe(res)
  return true
}

/** 页面自己的 CSP：只允许本服务的脚本，禁止外连（和 magpie 的插件页同口径）。 */
function pageHeaders(res) {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' http://127.0.0.1:* http://localhost:*; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'",
  )
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Content-Type-Options', 'nosniff')
}

/** 页面的模板，发出去的时候才把这一轮的服务凭证填进去。 */
const APP_TEMPLATE = fs.readFileSync(path.join(PAGE_DIR, 'app.html'), 'utf8')

function sendAppPage(res) {
  corsHeaders(res)
  pageHeaders(res)
  res.statusCode = 200
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(APP_TEMPLATE.replaceAll('__MF_TOKEN__', pageToken))
}

/** 静态文件：只允许 page/ 下的文件，且不接受 `..`。 */
function serveStatic(res, pathname) {
  const clean = decodeURIComponent(pathname).replace(/^\/+/, '')
  if (!clean) { sendAppPage(res); return true }
  if (clean.includes('..') || clean.includes('\0')) {
    sendJson(res, 400, { ok: false, message: '非法路径。' })
    return true
  }
  const file = path.join(PAGE_DIR, clean)
  if (!file.startsWith(PAGE_DIR)) {
    sendJson(res, 403, { ok: false, message: '越界路径。' })
    return true
  }
  // app.html 要走模板：里面的凭证得按这一轮换掉。
  if (clean === 'app.html') { sendAppPage(res); return true }
  if (sendFile(res, file)) return true
  // 单页应用：不认识的路径交回 app.html
  if (!path.extname(clean)) { sendAppPage(res); return true }
  sendJson(res, 404, { ok: false, message: '文件不存在。' })
  return true
}

// ---------------------------------------------------------------- 路由

function routesFor() {
  const state = { info: null, loading: null }

  const loadInfo = async (options = {}) => {
    if (!options.refresh && state.info) return state.info
    if (!options.refresh && state.loading) return state.loading
    const task = detectorInfo(PACKAGE_ROOT, options)
      .then((info) => {
        state.info = info
        return info
      })
      .finally(() => {
        state.loading = null
      })
    state.loading = task
    return task
  }

  const describeDetector = (info) => ({
    ready: info.supported,
    source: info.source,
    built_at: info.builtAt,
    models: info.models.length,
    bytes: info.bytes,
  })

  // 预热：页面打开时检测器通常已经就绪
  loadInfo().catch(() => {})

  const table = new Map()

  const route = (method, routePath, handler) => {
    table.set(`${method} ${routePath}`, handler)
  }
  const guard = (handler) => async (req, res) => {
    if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, message: '已拒绝跨站请求。' })
    // 跨来源读得到响应（CORS *），所以真要防的是别人乱发请求：凭证只写进发给本页的 HTML。
    if (req.headers['x-mf-token'] !== pageToken) {
      return sendJson(res, 403, {
        ok: false,
        code: 'token',
        message: '页面凭证过期，正在换一张新的。',
      })
    }
    try {
      return await handler(req, res)
    } catch (error) {
      const status = error?.statusCode || 500
      return sendJson(res, status, { ok: false, message: error?.message || String(error) })
    }
  }
  const post = (handler) => guard(async (req, res) => handler(req, res))

  // 页面自己来换凭证：只认「没有来源」或「同站」的请求，别的网站带着自己的 Origin 来一律拒绝
  // —— 于是 `Access-Control-Allow-Origin: *` 不至于把凭证白送给任意网页。
  route('GET', '/token', async (req, res) => {
    if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, message: '已拒绝跨站请求。' })
    return sendJson(res, 200, { ok: true, token: pageToken })
  })

  route('GET', '/state', guard(async (req, res) => {
    const stored = readState()
    let info = state.info
    if (!info) {
      try {
        info = await loadInfo()
      } catch (error) {
        return sendJson(res, 200, {
          ok: true,
          config: stored.config,
          defaults: DEFAULT_CONFIG,
          history: stored.history,
          detector: { ready: false, error: error?.message || String(error) },
          selection: defaultSelection(CTX),
          active: activeJob(),
        })
      }
    }
    sendJson(res, 200, {
      ok: true,
      config: stored.config,
      defaults: DEFAULT_CONFIG,
      history: stored.history,
      detector: describeDetector(info),
      selection: defaultSelection(CTX),
      active: activeJob(),
    })
  }))

  // 页面重新打开时用：把还在后台跑的作业接回来；顺便把上一次跑完的结果也给它，
  // 面板切走再切回时用它还原样本卡片和排名。
  route('GET', '/active', guard(async (req, res) => {
    sendJson(res, 200, { ok: true, job: activeJob(), jobs: activeJobs(), last: lastJob() })
  }))

  // 网关里的 provider 与模型。两条路径：
  //   GET  —— 只回上一次扫到的那份（面板打开时用，几毫秒）；
  //   POST —— 真的重新扫一遍（问一遍网关），落盘后回新的那份。
  route('GET', '/catalog', guard(async (req, res) => {
    sendJson(res, 200, {
      ok: true,
      ...readCatalog(),
      cached: true,
      history: readState().history,
    })
  }))

  route('POST', '/catalog', post(async (req, res) => {
    const catalog = await listCatalog(CTX, { refresh: true })
    const pruned = await pruneHistory(catalog.providers)
    const saved = await writeCatalog(catalog)
    sendJson(res, 200, {
      ok: true,
      ...saved,
      pruned,
      cached: false,
      history: readState().history,
    })
  }))

  // 单个模型的推理强度等元信息
  route('GET', '/model-info', guard(async (req, res) => {
    const url = new URL(req.url || '', 'http://localhost')
    const provider = url.searchParams.get('provider') || ''
    const model = url.searchParams.get('model') || ''
    if (!model) return sendJson(res, 400, { ok: false, message: '需要 model。' })
    sendJson(res, 200, { ok: true, ...(await modelDetail(CTX, provider, model)) })
  }))

  route('POST', '/model-info', post(async (req, res) => {
    const body = await readBody(req)
    const provider = String(body?.provider ?? '')
    const model = String(body?.model ?? '')
    if (!model) return sendJson(res, 400, { ok: false, message: '需要 model。' })
    sendJson(res, 200, { ok: true, ...(await modelDetail(CTX, provider, model)) })
  }))

  route('POST', '/config', post(async (req, res) => {
    const body = await readBody(req)
    if (!body || typeof body !== 'object') return sendJson(res, 400, { ok: false, message: '请求体必须是 JSON。' })
    const saved = await saveConfig(body.config ?? body)
    sendJson(res, 200, { ok: true, config: saved })
  }))

  route('POST', '/history', post(async (req, res) => {
    const body = await readBody(req)
    if (body && body.action === 'clear') {
      await clearHistory()
      return sendJson(res, 200, { ok: true, history: [] })
    }
    sendJson(res, 200, { ok: true, history: readState().history })
  }))

  route('POST', '/challenges', post(async (req, res) => {
    const body = await readBody(req)
    const count = Number(body?.count) > 0 ? Math.min(3, Number(body.count)) : 3
    const usedLengths = Array.isArray(body?.usedLengths) ? body.usedLengths.map(Number).filter(Number.isFinite) : []
    sendJson(res, 200, { ok: true, challenges: generateChallenges(count, usedLengths) })
  }))

  route('POST', '/refresh', post(async (req, res) => {
    const info = await loadInfo({ refresh: true })
    sendJson(res, 200, { ok: true, detector: describeDetector(info) })
  }))

  route('POST', '/detect', post(async (req, res) => {
    const body = await readBody(req)
    if (!body || typeof body !== 'object') return sendJson(res, 400, { ok: false, message: '请求体必须是 JSON。' })
    const id = startJob(PACKAGE_ROOT, body, { ctx: CTX })
    sendJson(res, 200, { ok: true, jobId: id })
  }))

  // 单独重跑一条样本，再拿其余样本一起重新算分
  route('POST', '/retry', post(async (req, res) => {
    const body = await readBody(req)
    if (!body || typeof body !== 'object') return sendJson(res, 400, { ok: false, message: '请求体必须是 JSON。' })
    if (!body.challenge || typeof body.challenge.prompt !== 'string') {
      return sendJson(res, 400, { ok: false, message: '缺少要重跑的样本。' })
    }
    const id = startJob(PACKAGE_ROOT, { ...body, mode: 'retry' }, { ctx: CTX })
    sendJson(res, 200, { ok: true, jobId: id })
  }))

  route('GET', '/job', guard(async (req, res) => {
    const url = new URL(req.url || '', 'http://localhost')
    const id = url.searchParams.get('id') || ''
    const job = readJob(id)
    if (!job) return sendJson(res, 404, { ok: false, message: '作业不存在或已过期。' })
    sendJson(res, 200, { ok: true, job })
  }))

  route('POST', '/cancel', post(async (req, res) => {
    const body = await readBody(req)
    const id = String(body?.id ?? '')
    sendJson(res, 200, { ok: true, cancelled: cancelJob(id) })
  }))

  // 参考库里的全部模型（检测器数据，不是网关里的模型）
  route('GET', '/library', guard(async (req, res) => {
    const info = await loadInfo()
    sendJson(res, 200, { ok: true, built_at: info.builtAt, models: info.models })
  }))

  // 网关自己的状态：页面底部那一行「连的是哪个 magpie」
  route('GET', '/gateway', guard(async (req, res) => {
    const base = await gatewayBase()
    let models = 0
    let error = ''
    try {
      models = (await listCatalog(CTX, { refresh: true })).providers
        .reduce((sum, provider) => sum + provider.models.length, 0)
    } catch (cause) {
      error = cause?.message || String(cause)
    }
    sendJson(res, 200, { ok: true, base, models, error })
  }))

  return { table, loadInfo }
}

// ---------------------------------------------------------------- 服务

/**
 * 起本地服务。
 *
 * 只肯待在配置的端口上：页面（page/boot.js）和 magpie 的 web 代理都只认设置里的
 * 端口，换端口等于让它们指到别的程序去（比如同样默认 3488 的其它插件），所以端口
 * 被占时原地退避重试，等不到就报错，绝不顺延到别的端口。
 *
 * @param options.port 监听端口（默认 3487）。
 * @param options.host 监听地址，默认 127.0.0.1。
 * @param options.waitMs 端口被占时最多等多久（毫秒），默认 8000。
 * @returns `{ port, url, close }`。
 */
export async function startServer(options = {}) {
  const { table } = routesFor()
  const wanted = Number(options.port ?? process.env.MAGPIE_MODEL_FINGERPRINT_PORT ?? DEFAULT_PORT)
  const host = options.host || '127.0.0.1'
  const waitMs = Math.max(0, Number(options.waitMs ?? 8000))

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const pathname = url.pathname

    // 框架里页面发的 POST 带 JSON 头，浏览器先要来问一句 OPTIONS。
    if (req.method === 'OPTIONS') {
      corsHeaders(res)
      res.statusCode = 204
      res.end()
      return
    }

    if (pathname.startsWith(`${ROUTE_PREFIX}/`)) {
      const key = `${req.method} ${pathname.slice(ROUTE_PREFIX.length)}`
      const handler = table.get(key)
      if (!handler) return sendJson(res, 404, { ok: false, message: '没有这个接口。' })
      return handler(req, res)
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { ok: false, message: 'GET only' })
    }

    if (pathname === '/' || pathname === '') {
      return sendAppPage(res)
    }
    serveStatic(res, pathname)
  })

  const tryListen = (port) => new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve(port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })

  // 先等一等：magpie 重载插件时，上一个宿主进程往往还压着同一个端口几百毫秒，
  // 这时换端口会让页面（它只知道设置里的端口）指错地方，不如原地等它松手。
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const deadline = Date.now() + waitMs
  let delay = 250
  let bound = 0
  for (;;) {
    try {
      bound = await tryListen(wanted)
      break
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error
      if (Date.now() + delay > deadline) {
        throw new Error(
          `端口 ${wanted} 被别的程序占着（等了 ${Math.round(waitMs / 1000)} 秒仍没空出来）。` +
            `把插件设置里的 port 换成空闲端口后再打开页面。`,
        )
      }
      await sleep(delay)
      delay = Math.min(delay * 2, 2000)
    }
  }

  const actual = server.address()?.port ?? bound
  return {
    port: actual,
    url: `http://${host}:${actual}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
