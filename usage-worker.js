import { parentPort } from 'node:worker_threads'
import { createReader } from './usage.js'

// Keep decompression and journal traversal off the Host event loop.
const reader = createReader()
parentPort.on('message', ({ id, options, diagnostic }) => {
  try {
    const report = reader.snapshot(options)
    const payload = diagnostic ? { ok: true, peak: report.peak, diag: reader.diagnostics() } : report
    parentPort.postMessage({ id, payload })
  } catch {
    parentPort.postMessage({ id, payload: { ok: false, error: 'usage_unavailable' } })
  }
})
