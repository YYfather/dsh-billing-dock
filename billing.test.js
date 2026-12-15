import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { zstdCompressSync } from 'node:zlib'
import { summarize, validateOptions } from './billing.js'
import { createReader } from './usage.js'
import { apply } from './index.js'

const during = (hhmm, date = '2026-08-11') => Date.parse(`${date}T${hhmm}:00+08:00`)
const now = during('21:00')
const DAY = 86400000
const direct = { provider: 'deepseek-account', model: 'deepseek-flash' }
const codex = { provider: 'magpie-responses', model: 'codex/gpt-6.3-astra' }
const event = (extra = {}) => ({ ...direct, turn: 1, time: during('20:00'), miss: 1e6, hit: 0, out: 0, ...extra })
const session = (id, items, extra = {}) => ({ id, turn: items.at(-1)?.turn, project: 'A',
  events: new Map(items.map((e, i) => [i, e])), ...extra })
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`)

test('mixed plans, unsupported models and same-name providers never fall back to Flash', () => {
  const r = summarize([session('fg', [event(), event(codex), event({ model: 'unlisted' }),
    event({ provider: 'other', turn: 2 }), event({ ...codex, turn: 2 })])], { session: 'fg' }, now)
  assert.deepEqual([r.today.calls, r.today.metered, r.today.plan, r.today.unknown], [5, 1, 2, 2])
  near(r.today.cost, 1)
  assert.deepEqual([r.turn.calls, r.turn.plan, r.turn.unknown, r.turn.cost], [2, 1, 1, 0])
  assert.equal(r.sessionModels.length, 4)
  assert.equal(r.turns.length, 2)
  assert.equal(r.session.miss, 5e6)
})

test('only missing wallet prices inside the forecast window suspend runway', () => {
  const known = event({ time: now - DAY })
  const unpriced = event({ time: now - DAY, model: 'not-listed' })
  const estimate = item => summarize([session('s', [known, item])], {}, now).dailyWalletCost
  assert.equal(estimate(unpriced), null)
  near(estimate({ ...unpriced, time: now }), 1 / 7)
  near(estimate({ ...unpriced, provider: 'third-party' }), 1 / 7)
  near(estimate({ ...unpriced, time: now - 8 * DAY }), 1 / 7)
})

test('price and plan overrides are scoped to one provider/model and request', () => {
  const rows = [session('fg', [event(), event({ provider: 'other' }), event({ provider: 'mimo', model: 'mimo-v2.5' })])]
  const custom = { kind: 'metered', rate: { currency: 'USD', valley: [1.5, 0, 0], peak: [3, 0, 0] } }
  const overrides = { '["deepseek-account","deepseek-flash"]': { kind: 'plan' }, '["other","deepseek-flash"]': custom }
  const r = summarize(rows, { overrides, session: 'fg', usdRate: 7 }, now)
  near(r.today.cost, 11.2)
  near(r.today.walletCost, 0)
  near(summarize(rows, {}, now).today.cost, 1.72)
  assert.equal(r.comparisons.some(m => m.name.includes('other') && m.cost === 31.5), true)
  assert.throws(() => validateOptions({ usdRate: 0 }))
  assert.throws(() => validateOptions({ overrides: { x: { kind: 'metered', rate: { ...custom.rate, peak: [-1, 0, 1] } } } }))
  assert.throws(() => validateOptions({ overrides: { x: { kind: 'other' } } }))
})

test('cache savings, tiny amounts and equal-token simulations preserve time and precision', () => {
  const items = [event({ time: during('09:00'), hit: 1e6, out: 1e6 }), event({ time: during('12:00'), hit: 1e6 }),
    event({ time: during('14:00'), miss: 1 }), event({ time: during('18:00'), miss: 1 })]
  const r = summarize([session('s', items)], { session: 's', since: during('13:00') }, now)
  near(r.today.saved, 2.94)
  near(r.today.cost, 11.060003)
  near(r.active.cost, 0.000003)
  near(r.comparisons.find(m => m.name === 'deepseek-flash').cost, r.session.cost)
  near(r.comparisons.find(m => m.name === 'deepseek-v4-pro').cost, 40.9500135)
  assert.equal(summarize([], {}, during('11:00')).peak.nextAt, during('12:00'))
  assert.equal(summarize([], {}, during('10:00', '2026-10-01')).peak.offPeak, true)
  assert.equal(summarize([], {}, during('10:00', '2026-08-09')).peak.offPeak, true)
})

test('foreground, active, team, other session and global project totals stay distinct', () => {
  const rows = [session('grand', [event()], { parent: 'worker' }), session('worker', [event(), event(codex)], { parent: 'fg' }),
    session('fg', [event(), event({ turn: 2 })], { children: new Map([['worker', 'review']]) }),
    session('other', [event({ time: now - 10, turn: 7, miss: 50e6 })], { project: 'B' })]
  const r = summarize(rows, { session: 'fg' }, now)
  assert.deepEqual([r.turn.turn, r.turn.calls, r.session.cost, r.team.cost, r.previous.cost], [2, 1, 2, 4, 50])
  assert.equal(r.agents[0].own, true)
  assert.equal(r.agents.find(a => a.name === 'review').calls, 2)
  assert.equal(r.month.projects[0].name, 'B')
  assert.equal(r.today.calls, 6)
  assert.equal(r.team.calls, 5)
  const noTab = summarize(rows, {}, now)
  assert.equal(noTab.turn, null)
  assert.equal(noTab.session, null)
  assert.equal(noTab.agents.length, 0)
})

test('session spans midnight and 30-day cutoff, runway uses only 7 completed wallet days', () => {
  const rows = [session('fg', [0, 1, 6, 7, 8, 29, 30, 40].map(n => event({ time: now - DAY * n }))
    .concat(event({ provider: 'deepseek-official', time: now - DAY }), event({ ...codex, time: now - DAY }),
      event({ time: during('00:00') - 1 }), event({ time: during('00:00') })))]
  const r = summarize(rows, { session: 'fg' }, now)
  assert.equal(r.days.length, 30)
  assert.equal(r.session.calls, 12)
  assert.equal(r.turn.calls, 12)
  assert.equal(r.today.calls, 2)
  assert.equal(r.month.total.calls, 10)
  assert.equal(r.week.total.calls, 7)
  near(r.dailyWalletCost, 4 / 7)
  near(r.month.total.cost, r.days.reduce((sum, d) => sum + d.cost, 0))
  assert.equal(summarize([], {}, now).dailyWalletCost, 0)
})

function fixture(t) {
  const base = resolve(tmpdir())
  const home = mkdtempSync(join(base, 'billing-dock-test-'))
  t.after(() => {
    assert.equal(dirname(resolve(home)), base)
    assert.match(basename(home), /^billing-dock-test-[\w-]+$/)
    rmSync(home, { recursive: true, force: true })
  })
  const root = join(home, 'sessions')
  const file = (id, header = {}) => {
    const dir = join(root, 'demo', id)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(path, frame({ type: 'session', version: 4, id, cwd: 'D:\\projects\\example', ...header }))
    return path
  }
  return { root, home, file }
}
const frame = (...rows) => zstdCompressSync(Buffer.from(rows.map(r => JSON.stringify(r) + '\n').join('')))
const log = (type, data, time = now - 2000) => ({ type, data, time })
const message = (turn, step, input, time) => log('assistant/message', {
  turn, step, message: { source: direct, text: 'do-not-return' }, usage: { inputTokens: input, cacheWriteTokens: 2, cacheReadTokens: 50, outputTokens: 3 },
}, time)

test('nested fork boundaries reset copied data, untagged resume markers preserve new work', t => {
  const { root, file } = fixture(t)
  const f = file('a', { isSeeded: true })
  const inherited = log('session/end-seed', { inherited: true })
  appendFileSync(f, frame(message(1, 1, 90), inherited, message(2, 1, 60), inherited,
    log('subagent/catalog', { name: 'agent1', childId: 'child' }), message(3, 1, 1), log('session/end-seed', {}), message(4, 1, 2)))
  appendFileSync(file('child', { parentSession: 'a', origin: 'subagent' }), frame(message(1, 1, 5)))
  appendFileSync(file('side', { parentSession: 'a', origin: 'side' }), frame(message(1, 1, 9)))
  const r = createReader(root).snapshot({ session: 'a' }, now)
  assert.deepEqual([r.partial, r.session.calls, r.session.miss, r.team.calls, r.today.calls], [false, 2, 7, 3, 4])
  assert.equal(r.agents[1].name, 'agent1')
  assert.equal(JSON.stringify(r).includes('do-not-return'), false)
  assert.equal(r.month.projects[0].name, 'example')
  assert.equal(JSON.stringify(r).includes('D:'), false)
})

test('a partial tail is retried, usage chunks are replaced by final totals, step start sets tier', t => {
  const { root, file } = fixture(t)
  const f = file('s')
  const reader = createReader(root)
  const get = elapsed => reader.snapshot({ session: 's' }, now + elapsed)
  appendFileSync(f, frame(log('request/context', direct), log('step/start', { turn: 1, step: 1 }, during('08:59')),
    log('assistant/chunk', { turn: 1, step: 1, chunk: { type: 'usage', usage: { inputTokens: 10 } } })))
  const full = frame(message(1, 1, 999998, during('09:01')))
  appendFileSync(f, full.subarray(0, 7))
  const early = get(0)
  assert.equal(early.partial, true)
  assert.equal(early.dailyWalletCost, null)
  assert.equal(early.session.miss, 10)
  appendFileSync(f, full.subarray(7))
  const result = get(3000)
  assert.equal(result.partial, false)
  assert.deepEqual([result.turn.calls, result.turn.hit, result.turn.miss, result.turn.out], [1, 50, 1e6, 3])
  near(result.turn.cost, 1.000013)
  assert.deepEqual(get(4000).session, result.session)
  appendFileSync(f, frame(log('turn/start', { turn: 2 })))
  assert.equal(get(6500).turn.calls, 0)
  assert.equal(get(6500).session.calls, 1)
})

test('real worker handles parallel views with isolated overrides, rejects malformed settings and disposes routes', async t => {
  const { home, file } = fixture(t)
  appendFileSync(file('a'), frame(message(1, 1, 1e6, Date.now() - 60000)))
  appendFileSync(file('b'), frame(message(2, 1, 10, Date.now() - 60000)))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const routes = new Map(), dispose = []
  try {
    apply({ webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } }, effect(fn) { dispose.push(fn()) } })
    async function request(options) {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(options))]), {
        method: 'POST', url: '/billing/usage', headers: { 'content-type': 'application/json' },
      })
      const res = { setHeader() {}, end(data) { this.payload = JSON.parse(data) } }
      await routes.get(req.url).handler(req, res)
      return res
    }
    const [a, b, custom, invalid] = await Promise.all([request({ session: 'a' }), request({ session: 'b' }),
      request({ session: 'a', overrides: { '["deepseek-account","deepseek-flash"]': { kind: 'plan' } } }), request({ usdRate: -2 })])
    assert.deepEqual([a.statusCode, b.statusCode, custom.statusCode, invalid.statusCode], [200, 200, 200, 400])
    assert.equal(a.payload.turn.turn, 1)
    assert.equal(b.payload.turn.turn, 2)
    assert.equal(a.payload.session.metered, 1)
    assert.equal(custom.payload.session.plan, 1)
    assert.equal(routes.has('/billing/dock.css'), true)
  } finally {
    dispose.reverse().forEach(fn => fn())
    if (old == null) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
  }
  assert.equal(routes.size, 0)
})
