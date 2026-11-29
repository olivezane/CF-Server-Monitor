import assert from 'node:assert/strict'
import test from 'node:test'

import { STORAGE } from '../src/frontend/utils/constants.js'

// http.js 直接依赖 window / document / localStorage,这里提供最小 DOM 桩。
const store = new Map()
const redirects = []

globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key)
}

globalThis.window = {
  location: {
    origin: 'https://monitor.example',
    pathname: '/',
    reload: () => redirects.push('reload'),
    assign: (url) => redirects.push(`assign:${url}`)
  }
}

globalThis.document = { querySelector: () => null, title: '' }

const { http } = await import('../src/frontend/utils/http.js')

const jsonResponse = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json' }
})

// 记录每次 fetch 的 init,并让调用方决定如何响应
const stubFetch = (impl) => {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return impl(url, init)
  }
  return calls
}

test('启用 timeoutMs 时把 AbortSignal.timeout 的 signal 交给 fetch', async () => {
  const calls = stubFetch(() => jsonResponse({ ok: true }))

  const result = await http.get('/api/probe', { timeoutMs: 5_000 })

  assert.equal(result.status, 200)
  assert.deepEqual(result.data, { ok: true })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].init.signal instanceof AbortSignal)
  assert.equal(calls[0].init.signal.aborted, false)
})

test('未启用 timeoutMs 时不附带 signal,避免误伤合法的慢接口', async () => {
  const calls = stubFetch(() => jsonResponse({ ok: true }))

  await http.get('/api/probe')

  assert.equal(calls[0].init.signal, undefined)
})

test('AbortSignal.timeout 到期后按超时返回,而不是网络错误', async () => {
  // 真实等待 signal 的 abort 事件,确保 timeout 真的由 AbortSignal.timeout 触发
  stubFetch((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason))
  }))

  const result = await http.get('/api/slow', { timeoutMs: 20 })

  assert.equal(result.timeout, true)
  assert.equal(result.error, 'timeout')
  assert.equal(result.status, 0)
})

test('外部主动 abort 抛出的 AbortError 仍归类为超时', async () => {
  stubFetch(() => {
    throw Object.assign(new Error('aborted'), { name: 'AbortError' })
  })

  const result = await http.get('/api/probe', { timeoutMs: 5_000 })

  assert.equal(result.timeout, true)
  assert.equal(result.error, 'timeout')
})

test('普通网络错误保留原始错误信息', async () => {
  stubFetch(() => {
    throw new Error('boom')
  })

  const result = await http.get('/api/probe', { timeoutMs: 5_000 })

  assert.equal(result.error, 'boom')
  assert.equal(result.status, 0)
  assert.equal(result.timeout, undefined)
})

test('401 清掉 jwt 并在 autoRedirect 为 false 时不跳转', async () => {
  redirects.length = 0
  localStorage.setItem(STORAGE.JWT_TOKEN, 'stale-token')
  stubFetch(() => jsonResponse({ error: 'nope' }, 401))

  const result = await http.get('/api/probe', { autoRedirect: false })

  assert.equal(result.status, 401)
  assert.equal(localStorage.getItem(STORAGE.JWT_TOKEN), null)
  assert.deepEqual(redirects, [])
})

test('非 JSON 响应体按空数据返回,不抛错', async () => {
  stubFetch(() => new Response('<html>oops</html>', {
    status: 200,
    headers: { 'content-type': 'text/html' }
  }))

  const result = await http.get('/api/probe', { timeoutMs: 5_000 })

  assert.equal(result.status, 200)
  assert.equal(result.data, null)
})

test('getAll 合并多站点结果,单个站点失败不拖垮其它站点', async () => {
  globalThis.window.__APP_API_BASES__ = ['https://a.example', 'https://b.example']
  stubFetch((url) => (
    url.startsWith('https://a.example')
      ? jsonResponse({ site: 'a' })
      : Promise.reject(new Error('down'))
  ))

  const results = await http.getAll('/api/probe')

  assert.equal(results.length, 2)
  assert.equal(results[0].data.site, 'a')
  assert.equal(results[0].baseUrl, 'https://a.example')
  assert.equal(results[1].error, 'down')
  assert.equal(results[1].status, 0)
  assert.equal(results[1].baseUrl, 'https://b.example')
})
