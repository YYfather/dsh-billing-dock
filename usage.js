/** Local v4 journal reader. The frame decoder is adapted from dsh-fairy-zzz (MIT). */
import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import zlib from 'node:zlib'
import { summarize, teamIds } from './billing.js'

const ROOT = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')
const MAGIC = 0xfd2fb528
const DAY = 86_400_000

// A file can end in the middle of a frame while DSH is appending to it.
// Do not search compressed payloads for magic bytes or advance past a short frame.
function zstdFrameLength(buf, start) {
  const size = buf.length
  if (start + 5 > size || buf.readUInt32LE(start) !== MAGIC) return -1
  const descriptor = buf[start + 4]
  const single = (descriptor >> 5) & 1
  let p = start + 5 + (single ? 0 : 1) + [0, 1, 2, 4][descriptor & 3]
  p += [single, 2, 4, 8][descriptor >> 6]
  for (;;) {
    if (p + 3 > size) return -1
    const header = buf.readUIntLE(p, 3)
    const type = (header >> 1) & 3
    if (type === 3) return -1
    p += 3 + (type === 1 ? 1 : header >> 3)
    if (p > size) return -1
    if (header & 1) break
  }
  if (descriptor & 4) p += 4
  return p > size ? -1 : p - start
}

const tokens = n => Number.isSafeInteger(n) && n > 0 ? n : 0
const text = v => typeof v === 'string' ? v.slice(0, 160) : ''

function emptyRecord(id, project) {
  return {
    id, project, projectId: project, events: new Map(), children: new Map(), context: null,
    parsed: 0, seeded: false, partial: false, invalid: false, turn: null,
  }
}

// Retain billing facts only. Neither message bodies nor tool arguments are cached.
function accept(r, e) {
  const d = e.data || {}
  if (e.type === 'session') {
    r.id = text(e.id) || r.id
    r.seeded = e.isSeeded === true
    r.parent = e.origin === 'subagent' ? text(e.parentSession) : ''
    const name = text(e.cwd).split(/[\\/]/).filter(Boolean).pop()
    if (name) r.project = name
    return
  }
  if (e.type === 'session/end-seed') {
    // In nested forks several tagged markers can be present. Only the tail
    // after the last inherited marker is new work. Plain resume markers do not reset usage.
    if (d.inherited === true) {
      r.events.clear()
      r.children.clear()
      r.turn = null
      r.seeded = false
      r.started = null
    }
    return
  }
  if (e.type === 'request/context') {
    r.context = { provider: text(d.provider), model: text(d.model) }
    return
  }
  if (r.seeded) return
  if (e.type === 'subagent/catalog' && d.childId) {
    r.children.set(text(d.childId), text(d.name))
    return
  }
  if (e.type === 'turn/start') {
    r.turn = d.turn
    r.started = null
    return
  }
  if (e.type === 'step/start') {
    r.started = { time: e.time, turn: d.turn, step: d.step }
    return
  }
  const final = e.type === 'assistant/message'
  const usage = final ? d.usage : e.type === 'assistant/chunk' && d.chunk?.type === 'usage' ? d.chunk.usage : null
  if (!usage) return
  const source = d.message?.source
  const turn = d.turn ?? r.turn
  const key = turn != null && d.step != null ? `${turn}/${d.step}` : `seq/${e.seq}`
  const previous = r.events.get(key)
  if (previous?.final && !final) return
  const started = r.started?.turn === turn && r.started?.step === d.step ? r.started?.time : null
  const time = started ?? previous?.time ?? e.time
  if (!Number.isFinite(time)) { r.invalid = true; return }
  r.turn = turn
  r.events.set(key, {
    time, turn, final,
    provider: text(source?.provider) || r.context?.provider || previous?.provider || '',
    model: text(source?.model) || r.context?.model || previous?.model || '',
    hit: tokens(usage.cacheReadTokens), miss: tokens(usage.inputTokens) + tokens(usage.cacheWriteTokens),
    out: tokens(usage.outputTokens),
  })
  if (final) r.started = null
}

function readFrames(record, file, size, headerOnly) {
  const fd = openSync(file, 'r')
  const offset = record.parsed
  const length = Math.min(size - offset, headerOnly ? 64 * 1024 : Infinity)
  let buf
  try {
    buf = Buffer.allocUnsafe(length)
    const n = readSync(fd, buf, 0, length, offset)
    buf = buf.subarray(0, n)
  } finally { closeSync(fd) }
  for (let i = 0; i < buf.length;) {
    const length = zstdFrameLength(buf, i)
    if (length < 0) break
    const frame = zlib.zstdDecompressSync(buf.subarray(i, i + length), { maxOutputLength: 64 * 1024 * 1024 })
    for (const line of frame.toString('utf8').split('\n')) {
      if (!line) continue
      try { accept(record, JSON.parse(line)) } catch { record.invalid = true }
    }
    i += length
    record.parsed = offset + i
    if (headerOnly) break
  }
  record.partial = record.invalid || record.parsed !== size || record.seeded
}

export function createReader(root = ROOT) {
  const cache = new Map()
  let files = [], scanned = -Infinity, failures = 0, ms = 0
  function scan(now) {
    const found = []
    const live = new Set()
    failures = 0
    for (const project of readdirSync(root, { withFileTypes: true })) {
      if (!project.isDirectory()) continue
      const dir = join(root, project.name)
      let sessions
      try { sessions = readdirSync(dir, { withFileTypes: true }) } catch { failures++; continue }
      for (const item of sessions) {
        if (!item.isDirectory()) continue
        const file = join(dir, item.name, 'session.v4.jsonl.zstd')
        try {
          const st = statSync(file)
          if (!st.isFile() || !st.size) continue
          let r = cache.get(file)
          if (!r || st.ino !== r.ino || st.size < r.size || (st.size === r.size && st.mtimeMs !== r.mtime)) {
            r = emptyRecord(item.name, project.name)
            readFrames(r, file, st.size, true)
            cache.set(file, r)
          }
          r.ino = st.ino
          r.size = st.size
          r.mtime = st.mtimeMs
          found.push({ file, r })
          live.add(file)
        } catch (err) { if (err.code !== 'ENOENT') failures++ }
      }
    }
    for (const file of cache.keys()) if (!live.has(file)) cache.delete(file)
    files = found
    scanned = now
  }
  return {
    snapshot(options = {}, now = Date.now()) {
      if (!zlib.zstdDecompressSync) throw new Error('zstd unavailable')
      const started = Date.now()
      if (now - scanned >= 2500 || now < scanned) scan(now)
      const team = teamIds(files.map(f => f.r), options.session)
      const records = []
      for (const { file, r } of files) {
        if (r.mtime < now - 31 * DAY && !team.has(r.id)) continue
        if (r.parsed < r.size) {
          try { readFrames(r, file, r.size, false) } catch { r.partial = true }
        }
        records.push(r)
      }
      const report = summarize(records, options, now)
      if (failures) { report.partial = true; report.dailyWalletCost = null }
      ms = Date.now() - started
      return report
    },
    diagnostics() {
      return { zstd: !!zlib.zstdDecompressSync, files: files.length, cached: cache.size, failures, ms, at: scanned }
    },
  }
}
