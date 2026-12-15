window.__ModuleLoader__.load({
  id: '@maimu/dsh-billing-dock',
  factory(require) {
    const React = require('react')
    const { createElement: h, useState, useEffect, useRef, useContext, useLayoutEffect } = React
    const Text = React.createContext(null)
    const defaults = { low: 10, activeLimit: 1, dailyLimit: 0, usdRate: 7.2, overrides: {} }
    const NS = 'billing-dock:'
    const count = n => Number(n).toLocaleString('en-US')
    const tokens = b => b.hit + b.miss + b.out
    const stamp = time => new Date(time + 28800000).toISOString().slice(5, 16).replace('T', ' ')
    const amount = n => !Number.isFinite(n) ? '—' : n > 0 && n < 0.0001 ? '<¥0.0001' :
      '¥' + n.toFixed(n > 0 && n < 0.01 ? 4 : 2)
    const cost = b => !b ? '—' : !b.calls ? '¥0.00' : b.metered ? amount(b.cost) : '—'
    const hitRate = b => b && b.hit + b.miss ? (100 * b.hit / (b.hit + b.miss)).toFixed(1) + '%' : '—'
    function clock(ms) {
      const s = Math.max(0, Math.ceil(ms / 1000))
      return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':')
    }
    function load(key, fallback) {
      try { return JSON.parse(localStorage.getItem(NS + key)) ?? fallback } catch { return fallback }
    }
    function save(key, value) {
      try { localStorage.setItem(NS + key, JSON.stringify(value)); return true } catch { return false }
    }
    function button(label, action, props = {}) {
      return h('button', { type: 'button', onClick: action, ...props }, label)
    }
    function row(label, value, props = {}) {
      return h('div', { className: 'bd-row', ...props }, h('span', null, label), h('strong', null, value))
    }
    function facts(...values) {
      return h('div', { className: 'bd-detail-line' }, ...values.map((v, i) => h('span', { key: i }, v)))
    }
    function savingHint(t) {
      return t('把缓存读取按普通输入单价重算后，与当前估算的差额。仅计算按量请求。',
        'Difference if cache reads were charged as ordinary input. Metered requests only.')
    }
    function labelCost(b, t) {
      if (b?.calls && !b.metered) {
        if (b.plan === b.calls) return t('订阅', 'Plan')
        if (b.unknown === b.calls) return t('未计价', 'Unpriced')
        return t('订阅及未计价', 'Plan / unpriced')
      }
      return cost(b) + (b?.plan || b?.unknown ? ' *' : '')
    }
    function kindLabel(kind, t) {
      return kind === 'plan' ? t('订阅', 'Plan') : kind === 'unknown' ? t('未计价', 'Unpriced') : t('按量', 'Metered')
    }
    function walletValue(reply) {
      const raw = reply?.ok ? reply.value : null
      const wallets = Array.isArray(raw) ? raw : raw?.value ?? raw?.wallets
      if (!Array.isArray(wallets)) return null
      const sum = list => {
        const values = list.filter(w => w?.currency === 'CNY' && w.balance != null && w.balance !== '' && Number.isFinite(Number(w.balance)))
        return values.length ? values.reduce((a, w) => a + Number(w.balance), 0) : null
      }
      // Recharge and promotional wallets have different restrictions. Forecast from recharge only.
      const balance = sum(wallets)
      return balance === null ? null : { balance, bonus: Array.isArray(raw.bonusWallets) ? sum(raw.bonusWallets) : null }
    }
    function useWallet(ctx, refresh) {
      const [wallet, setWallet] = useState(null)
      useEffect(() => {
        let alive = true, timer, busy = false
        async function poll() {
          if (!alive || busy || document.hidden) return
          clearTimeout(timer)
          busy = true
          let value = null
          try {
            const reply = await ctx.remote.account.getBalance({
              version: '0.3.0-rc.2', locale: ctx.locale.getLocale().active,
              timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
            })
            value = walletValue(reply)
          } catch {}
          busy = false
          if (!alive) return
          setWallet(value || { failed: true })
          timer = setTimeout(poll, 20000)
        }
        poll()
        document.addEventListener('visibilitychange', poll)
        return () => { alive = false; clearTimeout(timer); document.removeEventListener('visibilitychange', poll) }
      }, [ctx, refresh])
      return wallet
    }

    function useReport(session, running, settings, since, refresh) {
      const [state, setState] = useState({})
      const { overrides, usdRate } = settings
      useEffect(() => {
        let timer, controller, alive = true, busy = false
        async function poll() {
          if (!alive || busy || document.hidden) return
          clearTimeout(timer)
          busy = true
          controller = new AbortController()
          const timeout = setTimeout(() => controller.abort(), 50000)
          let report
          try {
            const resp = await fetch('/billing/usage', {
              method: 'POST', cache: 'no-store', signal: controller.signal,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ session, since, overrides, usdRate }),
            })
            if (!resp.ok) throw new Error('unavailable')
            const data = await resp.json()
            if (data?.version !== 2 || !data.ok) throw new Error('incompatible')
            report = data
          } catch {} finally { clearTimeout(timeout); busy = false }
          if (!alive) return
          setState(last => ({ session, overrides, usdRate, failed: !report,
            report: report || (last.session === session && last.overrides === overrides && last.usdRate === usdRate ? last.report : null) }))
          const now = Date.now()
          const midnight = 86400000 - (now + 28800000) % 86400000
          const boundary = (report?.peak.nextAt || Infinity) - now
          timer = setTimeout(poll, Math.max(1000, Math.min(running ? 8000 : 20000, midnight + 200, boundary + 200)))
        }
        poll()
        document.addEventListener('visibilitychange', poll)
        return () => { alive = false; clearTimeout(timer); controller?.abort(); document.removeEventListener('visibilitychange', poll) }
      }, [session, running, overrides, usdRate, since, refresh])
      return state.session === session && state.overrides === overrides && state.usdRate === usdRate ? state : {}
    }

    function usePosition(dock, mode) {
      const [pos, setPos] = useState(() => {
        const p = load('pos', null)
        return Number.isFinite(p?.left) && Number.isFinite(p?.bottom) ? p : null
      })
      const [collapsed, setCollapsed] = useState(false)
      const drag = useRef(null)
      const moved = useRef(false)
      useLayoutEffect(() => {
        const el = dock.current
        // Keep the original sidebar anchor, but never hide the dock permanently if the host layout changes.
        const foot = document.querySelector('[class*="_footArea"]')
        const fit = () => {
          const rect = foot?.getBoundingClientRect()
          setCollapsed(!!rect && (!rect.height || rect.width < 200))
          if (rect?.height) el.style.setProperty('--bd-bottom', Math.max(6, window.innerHeight - rect.top + 6) + 'px')
          const maxLeft = Math.max(0, window.innerWidth - el.offsetWidth)
          const maxBottom = Math.max(0, window.innerHeight - el.offsetHeight - 40)
          el.style.setProperty('--bd-max-bottom', maxBottom + 'px')
          setPos(p => {
            if (!p) return p
            const left = Math.min(Math.max(p.left, 0), maxLeft), bottom = Math.min(Math.max(p.bottom, 0), maxBottom)
            return p.left === left && p.bottom === bottom ? p : { left, bottom }
          })
        }
        const observer = new ResizeObserver(fit)
        observer.observe(el)
        if (foot) observer.observe(foot)
        window.addEventListener('resize', fit)
        fit()
        return () => { observer.disconnect(); window.removeEventListener('resize', fit) }
      }, [mode])
      const handlers = {
        onPointerDown(e) {
          moved.current = false
          if (e.button !== 0 || !e.isPrimary || e.target.closest('[data-action]')) return
          const r = e.currentTarget.getBoundingClientRect()
          drag.current = { x: e.clientX, y: e.clientY, left: r.left, bottom: window.innerHeight - r.bottom }
          const handle = e.target.closest('button') || e.currentTarget
          handle.setPointerCapture(e.pointerId)
        },
        onPointerMove(e) {
          const d = drag.current
          if (!d || !e.isPrimary) return
          const dx = e.clientX - d.x, dy = e.clientY - d.y
          if (!moved.current && Math.abs(dx) + Math.abs(dy) < 4) return
          moved.current = true
          const el = dock.current
          const left = Math.max(0, Math.min(d.left + dx, window.innerWidth - el.offsetWidth))
          const bottom = Math.max(0, Math.min(d.bottom - dy, window.innerHeight - el.offsetHeight - 40))
          d.pos = { left: Math.round(left), bottom: Math.round(bottom) }
          setPos(d.pos)
        },
        onLostPointerCapture() {
          if (drag.current?.pos) save('pos', drag.current.pos)
          drag.current = null
        },
        onClickCapture(e) {
          if (moved.current && e.detail) { e.preventDefault(); e.stopPropagation(); moved.current = false }
        },
      }
      return { pos, collapsed, handlers }
    }

    function SwitchClock({ peak }) {
      const t = useContext(Text)
      const [now, setNow] = useState(Date.now)
      useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [])
      if (!peak) return null
      return row(peak.offPeak ? t('距峰时', 'Until peak') : t('距谷时', 'Until off-peak'),
        peak.nextAt > now ? clock(peak.nextAt - now) : t('更新中', 'Updating'), { className: 'bd-row bd-switch' })
    }

    function Table({ headings, rows, empty }) {
      const t = useContext(Text)
      if (!rows.length) return h('p', { className: 'bd-muted' }, empty || t('暂无用量记录', 'No usage recorded'))
      return h('div', { className: 'bd-scroll' }, h('table', null,
        h('thead', null, h('tr', null, ...headings.map((title, i) => h('th', { key: i, scope: 'col' }, title)))),
        h('tbody', null, ...rows.map((cells, i) => h('tr', { key: i }, ...cells.map((cell, j) => h('td', { key: j }, cell)))))))
    }

    function UsageTable({ first, items, name, total }) {
      const t = useContext(Text)
      return h(Table, {
        headings: [first, t('请求', 'Calls'), 'Tokens', t('命中率', 'Hit rate'), t('估算费用', 'Est. cost')],
        rows: items.map(b => [name(b), count(b.calls), count(tokens(b)), hitRate(b),
          h('span', null, labelCost(b, t), total > 0 && b.metered > 0 ? h('small', null, (b.cost * 100 / total).toFixed(1) + '%') : null)]),
      })
    }

    function modelName(b, t) {
      return h('span', null, b.model || t('未知模型', 'Unknown model'),
        h('small', null, (b.provider || t('未知来源', 'Unknown provider')) + ' · ' + kindLabel(b.kind, t)))
    }

    function Summary({ bucket: b }) {
      const t = useContext(Text)
      if (!b) return h('p', null, t('当前未选择已记录用量的会话', 'No recorded session selected'))
      return h('div', { className: 'bd-metrics' },
        row(t('按量估算', 'Est. cost'), labelCost(b, t)),
        row(t('请求次数', 'Requests'), count(b.calls)),
        row(t('缓存命中率', 'Cache hit rate'), hitRate(b)),
        row(t('缓存预计节省', 'Cache savings'), b.metered ? amount(b.saved) : '—', { title: savingHint(t) }))
    }

    function Trend({ data }) {
      const t = useContext(Text)
      const [length, setLength] = useState(7)
      const [metric, setMetric] = useState('cost')
      const [date, setDate] = useState('')
      const days = data.days.slice(-length)
      const period = length === 7 ? data.week : data.month
      const top = Math.max(...days.map(d => d[metric]))
      const focus = days.find(d => d.date === date) || days[days.length - 1]
      const value = d => metric === 'cost' ? labelCost(d, t) : count(d.calls)
      return h(React.Fragment, null,
        h('div', { className: 'bd-between' },
          h('h3', null, t('本机所有项目', 'All local projects')),
          h('div', { className: 'bd-segment' }, ...[7, 30].map(n => button(n + t(' 天', ' days'), () => setLength(n), { key: n, 'aria-pressed': length === n })))),
        h(Summary, { bucket: period.total }),
        h('div', { className: 'bd-chart' },
          h('div', { className: 'bd-between' },
            h('b', null, focus.date, '  ·  ', value(focus)),
            h('div', { className: 'bd-segment' }, ...['cost', 'calls'].map(m => button(m === 'cost' ? t('费用', 'Cost') : t('请求', 'Calls'),
              () => setMetric(m), { key: m, 'aria-pressed': metric === m })))),
          h('div', { className: 'bd-bars' }, ...days.map(d => button(
            h('span', { style: { height: (top ? d[metric] / top * 100 : 0) + '%' } }),
            () => setDate(d.date), { key: d.date, title: d.date + ' · ' + value(d), 'aria-label': d.date + ' · ' + value(d),
              'aria-pressed': focus === d, onPointerEnter: () => setDate(d.date), onFocus: () => setDate(d.date) }))),
          h('div', { className: 'bd-between bd-muted' }, days[0].date, h('span', null, days[days.length - 1].date)),
          facts(
            t('按量 ', 'Metered ') + count(focus.metered), t('订阅 ', 'Plan ') + count(focus.plan),
            t('未计价 ', 'Unpriced ') + count(focus.unknown), 'Tokens ' + count(tokens(focus)))),
        h('h3', null, t('模型分布', 'Model mix')),
        h(UsageTable, { first: t('模型与来源', 'Model / provider'), items: period.models, name: b => modelName(b, t), total: period.total.cost }),
        h('h3', null, t('项目开销', 'Projects')),
        h(UsageTable, { first: t('项目', 'Project'), items: period.projects, name: b => b.name, total: period.total.cost }))
    }

    function SessionView({ data }) {
      const t = useContext(Text)
      const b = data.session
      if (!b) return h(Summary, { bucket: null })
      return h(React.Fragment, null,
        h('h3', null, t('本会话 · 不含子智能体', 'This session · excluding subagents')),
        h(Summary, { bucket: b }),
        facts(
          t('缓存读取 ', 'Cached ') + count(b.hit), t('其他输入 ', 'Other input ') + count(b.miss), t('输出 ', 'Output ') + count(b.out)),
        h('div', { className: 'bd-facts' },
          row(t('本轮全部请求', 'Current turn'), labelCost(data.turn, t)),
          row(t('最近一次请求', 'Last request'), labelCost(data.last, t)),
          row(t('本次活跃', 'Since opening'), labelCost(data.active, t)),
          row(t('最近其他会话', 'Last other session'), labelCost(data.previous, t))),
        h('p', { className: 'bd-muted' }, savingHint(t)),
        h('h3', null, t('按模型计费', 'Session models')),
        h(UsageTable, { first: t('模型与来源', 'Model / provider'), items: data.sessionModels, name: m => modelName(m, t) }),
        h('h3', null, t('最近 30 轮', 'Last 30 turns')),
        h(UsageTable, { first: t('轮次 · 北京时间', 'Turn · UTC+8'), items: data.turns, name: d => '#' + d.turn + ' · ' + stamp(d.time) }))
    }

    function TeamView({ data }) {
      const t = useContext(Text)
      if (!data.session) return h(Summary, { bucket: null })
      return h(React.Fragment, null,
        h('h3', null, t('本会话及全部子智能体', 'Session and all subagents')),
        h(Summary, { bucket: data.team }),
        h('p', { className: 'bd-muted' }, t('按子会话归属统计。各行仅含该智能体自己的用量，已排除分叉继承的历史。', 'Each row counts only that agent’s own usage. Inherited events from forks are excluded.')),
        h(UsageTable, { first: t('智能体', 'Agent'), items: data.agents, total: data.team.cost,
          name: b => b.own ? t('当前主智能体', 'Selected agent') : b.name }),
        data.agents.length === 1 && h('p', { className: 'bd-muted' }, t('本会话尚无子智能体记录', 'No subagents recorded for this session.')))
    }

    function Compare({ data }) {
      const t = useContext(Text)
      return h(React.Fragment, null,
        h('h3', null, t('相同用量下的模型成本', 'Model costs at equal usage')),
        h('p', { className: 'bd-muted' }, t('沿用本会话每笔请求的峰谷时段、缓存读取、其他输入与输出量。包括订阅请求的用量，仅作模拟，实际生成量可能不同。',
          'Applies each rate to the same session traffic, including plan usage, preserving time of day, cache reads, other input and output. Actual generation may vary.')),
        h(Table, { headings: [t('参考价目', 'Reference rate'), t('同量估算', 'Est. equivalent')],
          rows: data.comparisons.map(r => [r.name, amount(r.cost)]) }))
    }

    function Preferences({ data, settings, onSave, wallet, forecast }) {
      const t = useContext(Text)
      const [draft, setDraft] = useState(settings)
      const [selected, setSelected] = useState('')
      const [status, setStatus] = useState('')
      const catalog = data?.catalog || []
      const route = catalog.find(r => r.key === selected) || catalog[0]
      const override = draft.overrides[route?.key]
      const price = override?.rate || route?.base.rate
      function change(patch) { setStatus(''); setDraft({ ...draft, ...patch }) }
      function updateRule(rule) {
        const overrides = { ...draft.overrides }
        if (rule) overrides[route.key] = rule
        else delete overrides[route.key]
        change({ overrides })
      }
      function numeric(label, val, update, props = {}) {
        return h('label', { className: 'bd-field' }, label,
          h('input', { type: 'number', required: true, min: 0, max: 1e6, step: 'any', value: val,
            onChange: e => update(e.target.value === '' ? '' : Number(e.target.value)), ...props }))
      }
      function saveDraft(event) {
        event.preventDefault()
        for (const [key, rule] of Object.entries(draft.overrides)) {
          if (rule.kind === 'metered' && [...rule.rate.valley, ...rule.rate.peak].some(n => !Number.isFinite(n) || n < 0 || n > 1e6)) {
            setSelected(key); setStatus(t('请补全这个模型的价格', 'Complete the rates for this model')); return
          }
        }
        if (Object.keys(draft.overrides).length > 128 || new TextEncoder().encode(JSON.stringify(draft.overrides)).length > 56000) {
          setStatus(t('自定义价目过多，请先恢复部分默认值', 'Reset some rates before adding more')); return
        }
        if (!save('options', draft)) { setStatus(t('本机保存失败', 'Unable to save locally')); return }
        onSave(draft)
        setStatus(t('已保存，按新设置重算', 'Saved and recalculating'))
      }
      const fields = (period, label) => h('div', { className: 'bd-price-line', key: period },
        h('b', null, label), ...[t('输入', 'Input'), t('缓存读', 'Cached'), t('输出', 'Output')].map((field, i) =>
          numeric(field, price[period][i], value => {
            const tier = [...price[period]]
            tier[i] = value
            updateRule({ kind: 'metered', rate: { ...price, [period]: tier } })
          }, { key: field, readOnly: !override, 'aria-label': label + ' ' + field })))
      return h('form', { onSubmit: saveDraft },
        h('h3', null, t('余额与提醒', 'Balance and alerts')),
        h('div', { className: 'bd-facts' },
          row(t('DeepSeek 充值余额', 'DeepSeek recharge'), amount(wallet?.balance)),
          row(t('赠送余额', 'Bonus'), amount(wallet?.bonus)),
          row(t('前 7 日账户日均', '7-day account average'), amount(data?.dailyWalletCost)),
          row(t('预计可用', 'Runway'), forecast)),
        h('p', { className: 'bd-muted' }, t('续航按本机过去 7 个完整自然日的 DeepSeek 账户估算，排除 API Key、订阅和赠送余额。提醒线填 0 即关闭。',
          'Runway uses 7 complete days of local DeepSeek account usage, excluding API keys, plans and bonus credit. Set any threshold to 0 to disable it.')),
        h('div', { className: 'bd-inputs' },
          numeric(t('低余额 ¥', 'Low balance ¥'), draft.low, low => change({ low })),
          numeric(t('今日估算 ¥', 'Daily limit ¥'), draft.dailyLimit, dailyLimit => change({ dailyLimit })),
          numeric(t('本次活跃 ¥', 'Active limit ¥'), draft.activeLimit, activeLimit => change({ activeLimit })),
          numeric(t('美元汇率', 'CNY per USD'), draft.usdRate, usdRate => change({ usdRate }), { min: 0.0001 })),
        h('h3', null, t('计费方式与价目', 'Billing and rates')),
        h('p', { className: 'bd-muted' }, t('仅在当前浏览器保存。修改后会按新价格重算历史估算。本次活跃从电费坞加载时算起。',
          'Stored in this browser only. Changes reprice historical estimates. The active window starts when the dock loads.')),
        route && h(React.Fragment, null,
          h('label', { className: 'bd-field' }, t('服务商 / 模型', 'Provider / model'),
            h('select', { value: route.key, onChange: e => setSelected(e.target.value) }, ...catalog.map(r =>
              h('option', { key: r.key, value: r.key }, (r.provider || '—') + ' / ' + (r.model || '—'))))),
          h('div', { className: 'bd-between' },
            h('label', { className: 'bd-field' }, t('计费方式', 'Billing mode'),
              h('select', { value: override?.kind || 'auto', onChange: e => {
                const kind = e.target.value
                updateRule(kind === 'auto' ? null : kind === 'metered' ? { kind, rate: price || {
                  currency: 'CNY', peak: ['', '', ''], valley: ['', '', ''],
                } } : { kind })
              } }, h('option', { value: 'auto' }, t('默认 · ', 'Default · ') + kindLabel(route.base.kind, t)),
              h('option', { value: 'plan' }, t('订阅', 'Plan')),
              h('option', { value: 'unknown' }, t('未计价', 'Unpriced')),
              h('option', { value: 'metered' }, t('自定义单价', 'Custom rates')))),
            override?.kind === 'metered' && h('label', { className: 'bd-field' }, t('套用价目', 'Load rates'),
              h('select', { value: '', onChange: e => updateRule({ kind: 'metered', rate: data.rates[e.target.value] }) },
                h('option', { value: '', disabled: true }, t('选择参考模型', 'Reference model')),
                ...Object.keys(data.rates).map(name => h('option', { key: name, value: name }, name))))),
          price && (!override || override.kind === 'metered') && h('fieldset', null,
            h('legend', null, t('每百万 Tokens', 'Per million tokens')),
            h('select', { 'aria-label': t('币种', 'Currency'), value: price.currency, disabled: !override,
              onChange: e => updateRule({ kind: 'metered', rate: { ...price, currency: e.target.value } }) },
            h('option', null, 'CNY'), h('option', null, 'USD')),
            fields('valley', t('谷时', 'Off-peak')), fields('peak', t('峰时', 'Peak')))),
        h('div', { className: 'bd-between bd-save' }, h('span', { role: 'status' }, status),
          h('button', { className: 'bd-primary', type: 'submit' }, t('保存设置', 'Save changes'))))
    }

    function Details(props) {
      const t = useContext(Text)
      const { data, refresh, onClose, failed } = props
      const dialog = useRef(null)
      const [tab, setTab] = useState(0)
      const tabs = [t('消费趋势', 'Trends'), t('本会话', 'Session'), t('智能体', 'Agents'), t('模型对比', 'Compare'), t('设置', 'Settings')]
      useLayoutEffect(() => {
        const el = dialog.current
        el.showModal()
        return () => el.close()
      }, [])
      const Page = [Trend, SessionView, TeamView, Compare, Preferences][tab]
      return h('dialog', { ref: dialog, className: 'bd-dialog', 'aria-label': t('电费详情', 'Billing details'),
        onCancel: e => { e.preventDefault(); onClose() }, onClick: e => {
          if (e.target !== dialog.current) return
          const r = e.target.getBoundingClientRect()
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) onClose()
        } },
        h('div', { className: 'bd-between bd-top' }, h('h2', null, t('电费详情', 'Billing details')),
          h('div', null, button(t('刷新', 'Refresh'), refresh), button('×', onClose, { 'aria-label': t('关闭', 'Close'), className: 'bd-close' }))),
        h('nav', { 'aria-label': t('查看统计', 'Billing views') }, ...tabs.map((label, i) =>
          button(label, () => setTab(i), { key: i, 'aria-pressed': tab === i }))),
        h('div', { className: 'bd-content', key: tab },
          failed && h('p', { className: 'bd-warn', role: 'status' }, t('统计更新失败，请刷新重试。', 'Unable to update usage. Try refreshing.')),
          data?.partial && h('p', { className: 'bd-warn' }, t('部分日志尚未读完，金额可能偏低。', 'Some logs are incomplete. Estimates may be low.')),
          (data || tab === 4) ? h(Page, props) : !failed && h('progress', { 'aria-label': t('正在汇总', 'Loading usage') })),
        h('footer', null, h('span', null, t('* 本机估算 · 订阅及未计价仅统计用量', '* Local estimates · plans and unpriced calls excluded from cost')),
          data && h('time', null, stamp(data.now), ' UTC+8')))
    }

    function Dock({ ctx, useSessions, useSessionStatus }) {
      const lang = React.useSyncExternalStore(fn => ctx.locale.subscribe(fn), () => ctx.locale.getLocale().active)
      const t = React.useMemo(() => (zh, en) => lang.startsWith('zh') ? zh : en, [lang])
      const session = useSessions(s => Object.values(s.byId).find(item => item.retainedBy.mainView > 0)?.id || '')
      const running = useSessionStatus(s => !!s.get(session)?.running)
      const [since] = useState(Date.now)
      const [mode, setMode] = useState(() => {
        try { return localStorage.getItem(NS + 'mode') === 'edge' ? 'edge' : 'full' } catch { return 'full' }
      })
      const [settings, setSettings] = useState(() => ({ ...defaults, ...load('options', {}) }))
      const [open, setOpen] = useState(false)
      const [refresh, setRefresh] = useState(0)
      const dock = useRef(null)
      const { pos, collapsed, handlers } = usePosition(dock, mode)
      const { report: data, failed } = useReport(session, running, settings, since, refresh)
      const wallet = useWallet(ctx, refresh)
      const balance = wallet?.balance
      const balanceText = wallet ? amount(balance) : '…'
      const peak = data?.peak
      const phase = !peak ? '—' : peak.offPeak ? t('谷时', 'Off-peak') : t('峰时', 'Peak')
      const warnings = []
      if (settings.low > 0 && balance != null && balance < settings.low) warnings.push(t('余额偏低', 'Low balance'))
      if (settings.activeLimit > 0 && data?.active?.cost >= settings.activeLimit) warnings.push(t('本次活跃超线', 'Active limit'))
      if (settings.dailyLimit > 0 && data?.today.cost >= settings.dailyLimit) warnings.push(t('今日超线', 'Daily limit'))
      if (failed) warnings.push(t('统计更新失败', 'Usage update failed'))
      if (data?.partial) warnings.push(t('日志不完整', 'Incomplete logs'))
      const alert = warnings.join(' · ')
      const days = balance != null && data?.dailyWalletCost > 0 ? Math.max(0, Math.floor(balance / data.dailyWalletCost)) : null
      const forecast = days === null ? '—' : (days === 0 && balance > 0 ? '<1' : count(days)) + t(' 天', ' days')
      function toggle() {
        const next = mode === 'full' ? 'edge' : 'full'
        setMode(next)
        try { localStorage.setItem(NS + 'mode', next) } catch {}
      }
      const strip = mode === 'edge' && (!pos || pos.left <= 48)
      const text = b => data ? labelCost(b, t) : failed ? '—' : '…'
      const note = data && (data.today.unknown + data.today.plan + (data.session?.unknown || 0) + (data.session?.plan || 0)) > 0
      const edge = button(h('span', null, alert && '⚠ ', h('b', null, balanceText), ' ', h('em', null, phase)), toggle,
        { className: 'bd-edge', title: alert || t('展开电费坞', 'Expand billing dock'), 'aria-label': t('展开电费坞', 'Expand billing dock') + ' ' + balanceText + ' ' + phase })
      const body = h(React.Fragment, null,
        h('button', { className: 'bd-head', type: 'button', onClick: toggle, title: t('点击收起，拖动调整位置', 'Click to fold or drag to move') },
          h('b', null, t('电费坞', 'Billing')), h('em', null, phase, peak && (peak.offPeak ? ' · 5×' : ' · 10×')), h('span', null, '−')),
        h('div', { className: 'bd-wallet' },
          h('span', null, t('DeepSeek 余额', 'DeepSeek balance')), h('strong', null, wallet?.failed ? t('不可用', 'Unavailable') : balanceText)),
        row(t('今日估算', 'Today · est.'), text(data?.today)),
        row(t('本会话', 'Session'), text(data?.session)),
        row(t('本轮', 'Turn') + (data?.turn ? ' · ' + count(data.turn.calls) + t(' 次', ' calls') : ''), text(data?.turn)),
        h('div', { className: 'bd-rule' }),
        row(t('今日缓存命中', 'Cache hits today'), hitRate(data?.today)),
        row(t('今日缓存节省', 'Cache savings'), data?.today.metered ? amount(data.today.saved) : '—', { title: savingHint(t) }),
        h(SwitchClock, { peak }),
        note && h('small', null, t('* 金额不含订阅及未计价请求', '* Estimates exclude plan and unpriced calls')),
        alert && h('div', { className: 'bd-warn', role: 'status' }, alert),
        h('div', { className: 'bd-foot' },
          h('span', { title: t('按近 7 个完整自然日的 DeepSeek 账户估算', 'Based on 7 complete days of DeepSeek account usage') }, t('预计可用 ', 'Runway ') + forecast),
          button(t('查看详情 ›', 'Details ›'), () => setOpen(true), { 'data-action': true, 'aria-haspopup': 'dialog' })))
      return h(Text.Provider, { value: t },
        h('div', { ref: dock, className: 'bd-dock', ...handlers, 'data-edge': mode === 'edge' ? (strip ? 'strip' : 'pill') : undefined,
          'data-tone': peak?.offPeak ? 'valley' : 'peak', 'data-alert': !!alert, hidden: collapsed,
          style: pos ? { left: pos.left, bottom: pos.bottom } : undefined }, mode === 'edge' ? edge : body),
        open && h(Details, { data, failed, settings, wallet, forecast, onClose: () => setOpen(false),
          refresh: () => setRefresh(n => n + 1), onSave: setSettings }))
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.account'],
      apply(ctx) {
        ctx.effect(() => {
          // v1.0 left an unowned inline stylesheet behind on hot reload.
          document.querySelector('style[data-plugin="billing-dock"]')?.remove()
          const style = document.createElement('link')
          style.rel = 'stylesheet'
          let retry, attempt = 0
          const loadStyle = () => { style.href = '/billing/dock.css?v=2.0.0-' + ++attempt }
          // During a local recompose the Client may arrive before the Host route.
          style.onerror = () => { retry = setTimeout(loadStyle, Math.min(20000, 1000 * attempt)) }
          loadStyle()
          document.head.appendChild(style)
          return () => { style.onerror = null; clearTimeout(retry); style.remove() }
        })
        ctx.slots.inject('shell.overlay', () => {
          ctx.slots.register({ name: 'shell.overlay', id: 'billing-dock', order: 30 }, props => h(Dock, { ...props, ctx }))
        })
      },
    }
  },
})
