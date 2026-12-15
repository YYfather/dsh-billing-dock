import { Worker } from 'node:worker_threads'
import { readFileSync } from 'node:fs'
import { validateOptions } from './billing.js'

export const name = 'billing-dock'
export const inject = ['webServer']

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

async function readOptions(req, url) {
  if (req.method === 'GET') return validateOptions({ session: url.searchParams.get('session') || '' })
  if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('type')
  let size = 0
  const parts = []
  for await (const part of req) {
    size += part.length
    if (size > 65536) throw new Error('size')
    parts.push(part)
  }
  return validateOptions(JSON.parse(Buffer.concat(parts).toString('utf8')))
}

export function apply(ctx) {
  const style = readFileSync(new URL('./dock.css', import.meta.url))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/billing/dock.css',
    handler(_req, res) {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' })
      res.end(style)
    },
  }))
  ctx.effect(() => {
    let worker, serial = 0, disposed = false
    const pending = new Map()
    const unavailable = { ok: false, error: 'usage_unavailable' }
    function stop(current) {
      if (!current || current !== worker) return
      worker = null
      for (const resolve of pending.values()) resolve(unavailable)
      pending.clear()
      void current.terminate()
    }
    function snapshot(options, diagnostic) {
      if (disposed || pending.size >= 16) return unavailable
      if (!worker) {
        const current = new Worker(new URL('./usage-worker.js', import.meta.url), { execArgv: [] })
        worker = current
        current.on('message', ({ id, payload }) => {
          pending.get(id)?.(payload)
          pending.delete(id)
        })
        current.on('error', () => stop(current))
        current.on('exit', () => stop(current))
      }
      const current = worker
      const id = ++serial
      return new Promise(resolve => {
        const timer = setTimeout(() => stop(current), 45000)
        pending.set(id, payload => { clearTimeout(timer); resolve(payload) })
        current.postMessage({ id, options, diagnostic })
      })
    }
    const remove = ctx.webServer.register({
      kind: 'exact', path: '/billing/usage',
      async handler(req, res) {
        if (req.method !== 'GET' && req.method !== 'POST') return sendJson(res, 405, { ok: false })
        let options, url
        try {
          url = new URL(req.url, 'http://localhost')
          options = await readOptions(req, url)
        } catch { return sendJson(res, 400, { ok: false, error: 'invalid_settings' }) }
        try {
          const payload = await snapshot(options, url.searchParams.get('diag') === '1')
          if (!res.destroyed) sendJson(res, payload.ok ? 200 : 503, payload)
        } catch { if (!res.destroyed) sendJson(res, 503, unavailable) }
      },
    })
    return () => { disposed = true; remove(); stop(worker) }
  })
}
