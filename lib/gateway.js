// magpie-model-fingerprint — magpie 网关客户端。
//
// 这个插件不保管任何凭据：模型来自 magpie 网关的 `/v1/models`，取样就是对
// 网关发一次普通的 chat 调用（`/v1/chat/completions`），和你在这台 magpie
// 里聊天走的是同一条链路。地址与调用方密钥都按 magpie 自己的约定去找。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** magpie 网关的默认监听地址（桌面版 tray 模式）。 */
const DEFAULT_ADDR = '127.0.0.1:3425'
/** 探活超时：网关在本机上，2.5 秒还没回就是没起。 */
const PROBE_TIMEOUT_MS = 2500
/** 探活结果缓存，避免每次取样都重新试一遍。 */
const PROBE_TTL_MS = 60_000

/** magpie 的配置目录候选（Windows 上它也用 ~/.config/magpie）。 */
export function configDirs() {
  const dirs = []
  const explicit = process.env.MAGPIE_CONFIG_DIR
  if (explicit) dirs.push(explicit)
  const xdg = process.env.XDG_CONFIG_HOME
  if (xdg) dirs.push(path.join(xdg, 'magpie'))
  dirs.push(path.join(os.homedir(), '.config', 'magpie'))
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    dirs.push(path.join(appData, 'magpie'))
  }
  if (process.platform === 'darwin') {
    dirs.push(path.join(os.homedir(), 'Library', 'Application Support', 'magpie'))
  }
  return Array.from(new Set(dirs.filter(Boolean)))
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 把 `host:port` / `:port` / 完整 URL 统一成 base URL。 */
function normalizeBase(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  if (/^https?:\/\//i.test(raw)) return raw.replace(/\/+$/, '')
  const addr = raw.replace(/^\/+/, '')
  return `http://${addr}`.replace(/\/+$/, '')
}

/** 按 magpie 自己的顺序找网关地址候选。 */
function candidateBases() {
  const list = []
  const push = (value) => {
    const base = normalizeBase(value)
    if (base && !list.includes(base)) list.push(base)
  }

  push(process.env.MAGPIE_GATEWAY)
  push(process.env.MAGPIE_ADDR)

  for (const dir of configDirs()) {
    const gateway = readJson(path.join(dir, 'gateway.json'))
    if (gateway && typeof gateway === 'object') push(gateway.addr || gateway.url)
    const settings = readJson(path.join(dir, 'settings.json'))
    if (settings && typeof settings === 'object') {
      for (const key of ['gatewayPort', 'port', 'listen']) {
        const value = settings[key]
        if (value === undefined || value === null || value === '') continue
        push(typeof value === 'number' || /^\d+$/.test(String(value)) ? `127.0.0.1:${value}` : value)
      }
    }
  }

  push(DEFAULT_ADDR)
  return list
}

/** 调用方密钥：环境变量优先，其次 magpie 的 caller-keys.json 第一条。 */
export function authHeaders() {
  const headers = {}
  const direct = process.env.MAGPIE_API_KEY || process.env.MAGPIE_GATEWAY_KEY
  if (direct) {
    headers.authorization = `Bearer ${direct}`
    return headers
  }
  for (const dir of configDirs()) {
    const keys = readJson(path.join(dir, 'caller-keys.json'))
    if (Array.isArray(keys)) {
      const first = keys.find((entry) => entry && typeof entry.secret === 'string' && entry.secret)
      if (first) {
        headers.authorization = `Bearer ${first.secret}`
        return headers
      }
    }
  }
  return headers
}

let cached = { base: '', at: 0 }

async function probe(base) {
  try {
    const res = await fetch(`${base}/v1/models`, {
      headers: { accept: 'application/json', ...authHeaders() },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    if (!res.ok) return false
    const body = await res.json()
    return Array.isArray(body?.data)
  } catch {
    return false
  }
}

/**
 * 当前可用的网关 base URL。
 * @param options.refresh 跳过 60 秒缓存，重新探活。
 * @returns base URL；一个都不通时返回最后一个候选（让随后的请求报出真实错误）。
 */
export async function gatewayBase(options = {}) {
  const now = Date.now()
  if (!options.refresh && cached.base && now - cached.at < PROBE_TTL_MS) return cached.base
  const bases = candidateBases()
  for (const base of bases) {
    if (await probe(base)) {
      cached = { base, at: now }
      return base
    }
  }
  cached = { base: '', at: 0 }
  return bases[bases.length - 1] || normalizeBase(DEFAULT_ADDR)
}

async function requestJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', ...authHeaders(), ...(init.headers || {}) },
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`magpie ${res.status} · ${text.slice(0, 600) || '(空响应)'}`)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`magpie 返回了无法解析的 JSON：${text.slice(0, 200)}`)
  }
}

/**
 * 网关里的全部模型（原始行）。
 * @returns `/v1/models` 的 `data` 数组。
 */
export async function listModelRows(options = {}) {
  const base = await gatewayBase(options)
  const body = await requestJson(`${base}/v1/models`)
  return Array.isArray(body?.data) ? body.data : []
}

/** 把网关的模型行折成 UI 要的形状（provider 分组在 llm.js 里做）。 */
export function normalizeModelRow(row) {
  const id = String(row?.id ?? '')
  const owner = String(row?.owned_by ?? '')
  return {
    id,
    ownedBy: owner,
    name: String(row?.display_name ?? row?.magpie_label ?? id),
    label: String(row?.magpie_label ?? row?.display_name ?? id),
    contextWindow: Number(row?.context_window ?? row?.context_length ?? row?.max_input_tokens ?? 0) || 0,
    maxOutputTokens: Number(row?.max_output_tokens ?? 0) || 0,
    reasoning: Boolean(row?.reasoning),
    efforts: Array.isArray(row?.reasoning_levels)
      ? row.reasoning_levels.map((level) => String(level)).filter(Boolean)
      : Array.isArray(row?.supported_reasoning_levels)
        ? row.supported_reasoning_levels.map((level) => String(level?.effort ?? '')).filter(Boolean)
        : [],
    modalities: Array.isArray(row?.modalities?.input) ? row.modalities.input.map((mode) => String(mode)) : [],
    type: String(row?.type ?? 'model'),
  }
}

/**
 * 发一条 chat 请求，边收边吐块。
 *
 * 块的形状与宿主 llm 服务的流一致，方便上层（lib/llm.js）原样消费：
 *   `{ type: 'text-delta', text }`
 *   `{ type: 'reasoning-delta', text }`
 *   `{ type: 'usage', usage: { inputTokens, outputTokens } }`
 *   `{ type: 'finish', reason: { kind, failure? } }`
 *
 * @param request `{ model, messages, maxTokens, temperature, effort, signal }`。
 */
export async function* chatStream(request) {
  const { model, messages, maxTokens, temperature, effort, signal } = request
  if (!model) throw new Error('请先选择模型。')
  const base = await gatewayBase()

  const payload = { model, messages, stream: true }
  if (Number.isFinite(maxTokens) && maxTokens > 0) payload.max_tokens = maxTokens
  if (Number.isFinite(temperature)) payload.temperature = temperature
  if (effort && effort !== 'default') payload.reasoning_effort = effort

  let res
  try {
    res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        ...authHeaders(),
      },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (cause) {
    if (signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: '已停止', code: 'ABORTED' } } }
      return
    }
    throw new Error(`连不上 magpie 网关 ${base}：${cause?.message || cause}`)
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`magpie ${res.status} · ${text.slice(0, 600) || '(空响应)'}`)
  }
  if (!res.body) throw new Error('magpie 没有返回响应体。')

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finished = false
  let usage = null

  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      // SSE 以空行分隔事件；这里按行处理，`data:` 后面才是载荷。
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data) continue
        if (data === '[DONE]') {
          finished = true
          break
        }
        let chunk
        try {
          chunk = JSON.parse(data)
        } catch {
          continue
        }
        if (chunk?.error) {
          throw new Error(String(chunk.error.message || 'magpie 返回了错误'))
        }
        if (chunk?.usage && typeof chunk.usage === 'object') {
          usage = {
            inputTokens: Number(chunk.usage.prompt_tokens ?? chunk.usage.input_tokens ?? 0) || 0,
            outputTokens: Number(chunk.usage.completion_tokens ?? chunk.usage.output_tokens ?? 0) || 0,
          }
          yield { type: 'usage', usage }
        }
        const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : null
        const delta = choice?.delta
        if (delta && typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          yield { type: 'reasoning-delta', text: delta.reasoning_content }
        }
        if (delta && typeof delta.content === 'string' && delta.content) {
          yield { type: 'text-delta', text: delta.content }
        }
        if (choice && choice.finish_reason) {
          finished = true
          yield {
            type: 'finish',
            reason: { kind: choice.finish_reason === 'stop' ? 'complete' : String(choice.finish_reason) },
          }
          break
        }
      }
      if (finished) break
    }
  } catch (cause) {
    if (signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: '已停止', code: 'ABORTED' } } }
      return
    }
    throw cause
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* 已经结束 */
    }
  }

  if (!finished) {
    yield { type: 'finish', reason: { kind: 'complete' } }
  }
}
