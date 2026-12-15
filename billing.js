// Rates are estimates in currency units per million tokens. The order within
// each tier is uncached input, cache read, output. Keep full precision here.
export const rates = {
  'deepseek-flash': { currency: 'CNY', valley: [1, 0.02, 4], peak: [2, 0.04, 8] },
  'deepseek-v4-pro': { currency: 'CNY', valley: [4.5, 0.15, 13.5], peak: [9, 0.3, 27] },
  'deepseek-v4-flash': { currency: 'CNY', valley: [1.5, 0.05, 4.5], peak: [3, 0.1, 9] },
  'deepseek-v4-flash-vision-exp': { currency: 'CNY', valley: [1.5, 0.05, 4.5], peak: [3, 0.1, 9] },
  'mimo-v2.5': { currency: 'USD', valley: [0.10, 0.02, 0.40], peak: [0.10, 0.02, 0.40] },
  'mimo-v2.5-pro': { currency: 'USD', valley: [1, 0.2, 3], peak: [1, 0.2, 3] },
  'mimo-v2.5-pro-ultraspeed': { currency: 'USD', valley: [1, 0.2, 3], peak: [1, 0.2, 3] },
}

const DAY = 86_400_000
const BJ = 8 * 3600_000
const midnight = time => Math.floor((time + BJ) / DAY) * DAY - BJ
const dayKey = time => new Date(time + BJ).toISOString().slice(0, 10)
const holidays = [
  ['2026-01-01', '2026-01-03'], ['2026-02-15', '2026-02-23'],
  ['2026-04-04', '2026-04-06'], ['2026-05-01', '2026-05-05'],
  ['2026-06-19', '2026-06-21'], ['2026-09-25', '2026-09-27'], ['2026-10-01', '2026-10-07'],
]

function workday(time) {
  const weekday = new Date(time + BJ).getUTCDay()
  const date = dayKey(time)
  return weekday !== 0 && weekday !== 6 && !holidays.some(([a, b]) => date >= a && date <= b)
}

function isPeak(time) {
  const hour = (time - midnight(time)) / 3600_000
  return ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)) && workday(time)
}

function peakState(now) {
  const offPeak = !isPeak(now)
  let day = midnight(now)
  while (true) {
    if (workday(day)) {
      for (const hour of [9, 12, 14, 18]) {
        const nextAt = day + hour * 3600_000
        if (nextAt <= now) continue
        const remainMs = nextAt - now
        const nextClock = String(hour).padStart(2, '0') + ':00'
        return {
          offPeak, nextAt, remainMs, nextClock,
          label: offPeak ? '五倍电费' : '十倍电费',
          window: '工作日 09–12、14–18 十倍电费，其余时段五倍电费',
          next: `${dayKey(day)} ${nextClock} 转${offPeak ? '峰时' : '谷时'}`,
        }
      }
    }
    day += DAY
  }
}

const bounded = n => Number.isFinite(n) && n >= 0 && n <= 1e6
const tier = a => Array.isArray(a) && a.length === 3 && a.every(bounded)

export function validRate(rate) {
  return rate && ['USD', 'CNY'].includes(rate.currency) && tier(rate.peak) && tier(rate.valley)
}

export function validateOptions(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('options')
  const { session = '', since = 0, usdRate = 7.2, overrides = {} } = input
  if (typeof session !== 'string' || session.length > 200 || !bounded(usdRate) || !usdRate ||
      !Number.isSafeInteger(since) || since < 0 || !overrides || typeof overrides !== 'object' ||
      Array.isArray(overrides) || Object.keys(overrides).length > 128) throw new Error('options')
  for (const [key, rule] of Object.entries(overrides)) {
    if (key.length > 512 || !rule || !['plan', 'unknown', 'metered'].includes(rule.kind) ||
        (rule.kind === 'metered' && !validRate(rule.rate))) throw new Error('price')
  }
  return { session, since, usdRate, overrides }
}

// Never infer an API price from an unrelated provider's model alias.
function defaultRule(provider, model) {
  if (provider === 'magpie-responses' && model.startsWith('codex/')) return { kind: 'plan' }
  if (/^(mimo|xiaomi)[-_/]?(token[-_]?plan|subscription)$/i.test(provider)) return { kind: 'plan' }
  const deepseek = ['deepseek-account', 'deepseek-official', 'deepseek'].includes(provider) && model.startsWith('deepseek-')
  const mimo = ['mimo', 'xiaomi-mimo', 'mimo-api'].includes(provider) && model.startsWith('mimo-')
  if ((deepseek || mimo) && Object.hasOwn(rates, model)) return { kind: 'metered', rate: rates[model] }
  return { kind: 'unknown' }
}

function bucket(extra) {
  return { calls: 0, hit: 0, miss: 0, out: 0, cost: 0, saved: 0, metered: 0, plan: 0, unknown: 0, ...extra }
}

function charge(ev, price, usdRate) {
  const [input, cached, output] = price[ev.peak ? 'peak' : 'valley']
  const factor = (price.currency === 'USD' ? usdRate : 1) / 1e6
  return {
    cost: (ev.hit * cached + ev.miss * input + ev.out * output) * factor,
    saved: ev.hit * Math.max(0, input - cached) * factor,
  }
}

function add(b, ev) {
  b.calls++
  b[ev.kind]++
  b.hit += ev.hit
  b.miss += ev.miss
  b.out += ev.out
  b.cost += ev.cost
  b.saved += ev.saved
}

function group(map, key, extra) {
  if (!map.has(key)) map.set(key, bucket(extra))
  return map.get(key)
}

function period() {
  return { total: bucket(), models: new Map(), projects: new Map() }
}

function sorted(groups) {
  return [...groups.values()].sort((a, b) => b.cost - a.cost || b.calls - a.calls)
}

function finishPeriod(p) {
  return { total: p.total, models: sorted(p.models), projects: sorted(p.projects) }
}

export function teamIds(records, selected) {
  const ids = new Set()
  if (!selected) return ids
  ids.add(selected)
  for (const id of ids) {
    for (const record of records) {
      if (record.parent === id) ids.add(record.id)
    }
  }
  return ids
}

// A request participates once in each relevant scope. Session and turn always
// belong to the foreground tab. Only the team view includes its descendants.
export function summarize(records, options = {}, now = Date.now()) {
  const { session: selected, since, usdRate, overrides } = validateOptions(options)
  const start = midnight(now)
  const days = Array.from({ length: 30 }, (_, i) => bucket({ date: dayKey(start - (29 - i) * DAY), walletCost: 0 }))
  const week = period(), month = period(), catalog = new Map()
  const selectedRecord = records.find(r => r.id === selected)
  const session = selectedRecord ? bucket() : null
  const turn = selectedRecord?.turn != null ? bucket({ turn: selectedRecord.turn }) : null
  const active = selectedRecord ? bucket() : null
  const team = bucket(), agents = [], teamSet = teamIds(records, selected)
  const byId = new Map(records.map(r => [r.id, r]))
  const turns = new Map(), sessionModels = new Map()
  const equalUsage = { valley: bucket(), peak: bucket() }
  let last = null, previous = null, walletIncomplete = false
  for (const record of records) {
    const own = record === selectedRecord
    const parent = byId.get(record.parent)
    const label = parent?.children?.get(record.id) || record.label || record.id.slice(-8)
    const agent = teamSet.has(record.id) ? bucket({ own, name: own ? '' : label }) : null
    if (agent) agents.push(agent)
    const other = !own && !record.parent && selectedRecord ? bucket({ time: 0 }) : null
    for (const event of record.events.values()) {
      const { time, provider, model } = event
      if (time > now) continue
      const dayIndex = 29 - (start - midnight(time)) / DAY
      if (dayIndex < 0 && !agent && !other) continue
      const key = JSON.stringify([provider, model])
      if (!catalog.has(key)) {
        const base = defaultRule(provider, model)
        const rule = Object.hasOwn(overrides, key) ? overrides[key] : base
        catalog.set(key, { key, provider, model, base, kind: rule.kind, rate: rule.rate })
      }
      const { kind, rate } = catalog.get(key)
      const ev = { ...event, peak: isPeak(time), kind, cost: 0, saved: 0 }
      if (kind === 'metered') Object.assign(ev, charge(ev, rate, usdRate))
      if (dayIndex >= 0) {
        const day = days[dayIndex]
        add(day, ev)
        if (provider === 'deepseek-account') {
          day.walletCost += ev.cost
          if (kind === 'unknown' && dayIndex >= 22 && dayIndex < 29) walletIncomplete = true
        }
        for (const p of dayIndex >= 23 ? [week, month] : [month]) {
          add(p.total, ev)
          add(group(p.models, key, { key, provider, model, kind }), ev)
          add(group(p.projects, record.projectId || record.project, { name: record.project }), ev)
        }
        if (other) other.time = Math.max(other.time, time)
      }
      if (other) add(other, ev)
      if (agent) { add(agent, ev); add(team, ev) }
      if (!own) continue
      add(session, ev)
      if (time >= since) add(active, ev)
      if (turn && turn.turn === event.turn) add(turn, ev)
      if (!last || time >= last.time) {
        last = bucket({ time, model })
        add(last, ev)
      }
      if (event.turn != null) {
        const row = group(turns, event.turn, { turn: event.turn, time: 0 })
        row.time = Math.max(row.time, time)
        add(row, ev)
      }
      add(group(sessionModels, key, { key, provider, model, kind }), ev)
      add(equalUsage[ev.peak ? 'peak' : 'valley'], ev)
    }
    if (other && other.time > (previous?.time || 0)) previous = other
  }
  const comparisons = []
  if (session?.calls) {
    const compare = (name, price) => {
      const cost = charge({ ...equalUsage.peak, peak: true }, price, usdRate).cost + charge(equalUsage.valley, price, usdRate).cost
      comparisons.push({ name, cost })
    }
    for (const [name, price] of Object.entries(rates)) compare(name, price)
    for (const row of catalog.values()) {
      if (row.kind === 'metered' && Object.hasOwn(overrides, row.key)) compare(`${row.provider} / ${row.model}`, row.rate)
    }
    comparisons.sort((a, b) => a.cost - b.cost)
  }
  const partial = records.some(r => r.partial)
  const dailyWalletCost = days.slice(-8, -1).reduce((sum, d) => sum + d.walletCost, 0) / 7
  return {
    ok: true, version: 2, now, partial, peak: peakState(now), today: days[29], days,
    week: finishPeriod(week), month: finishPeriod(month), dailyWalletCost: partial || walletIncomplete ? null : dailyWalletCost,
    session, active, turn, last, previous, sessionModels: sorted(sessionModels),
    turns: [...turns.values()].sort((a, b) => b.time - a.time).slice(0, 30),
    team, agents: agents.sort((a, b) => Number(b.own) - Number(a.own) || b.cost - a.cost),
    catalog: [...catalog.values()], comparisons, rates,
  }
}
