/**
 * c-drive-monitor — browser entry (loaded by DSH as a raw client module).
 * It uses only the React instance supplied by the host; no second React, UI
 * framework, remote service or CDN dependency is shipped with this plugin.
 */
window.__ModuleLoader__.load({
  id: 'c-drive-monitor',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useMemo } = React
    const PANEL_ID = 'c-drive-monitor'
    const PRODUCT_NAME = 'C盘监控'
    const GIB = 1024 ** 3
    const REFRESH_MS = 15000

    let API_ROOT = '/api/cdrive-monitor/'
    try { API_ROOT = new URL('api/cdrive-monitor/', document.baseURI).href } catch {}

    function apiUrl(path) { return API_ROOT + String(path).replace(/^\/+/, '') }

    async function apiRequest(path, options) {
      const init = { credentials: 'same-origin', cache: 'no-store', ...options }
      if (init.body !== undefined && typeof init.body !== 'string') {
        init.body = JSON.stringify(init.body)
        init.headers = { 'content-type': 'application/json', ...(init.headers || {}) }
      }
      const response = await fetch(apiUrl(path), init)
      let body = null
      try { body = await response.json() } catch {}
      if (!response.ok) {
        const detail = body && body.error ? body.error : null
        const error = new Error((detail && detail.message) || `请求失败（HTTP ${response.status}）`)
        error.code = detail && detail.code
        error.status = response.status
        throw error
      }
      if (!body) throw new Error('服务器返回了空响应')
      return body
    }

    const RANGES = [
      ['1h', '1 小时'], ['6h', '6 小时'], ['24h', '24 小时'], ['7d', '7 天'],
      ['30d', '30 天'], ['90d', '90 天'], ['all', '全部'],
    ]
    const TABS = [
      ['overview', '总览'], ['storage', '空间体检'], ['apps', '软件归属'], ['watch', '目录监控'],
      ['guide', '迁移指南'], ['sources', '写入线索'], ['history', '时间点'],
      ['alerts', '预警'], ['settings', '设置'],
    ]
    const GUIDE_LIST = [
      ['user-folders', '个人文件夹', 'medium'], ['wechat-data', '微信聊天文件', 'medium'],
      ['qq-data', 'QQ 文件', 'high'], ['steam-library', 'Steam 游戏库', 'low'],
      ['docker-desktop', 'Docker 镜像', 'high'], ['wsl-disk', 'WSL 虚拟磁盘', 'high'],
      ['browser-cache', '浏览器缓存', 'low'], ['windows-update-cleanup', 'Windows 更新清理', 'medium'],
      ['temp-files', '临时文件', 'medium'], ['windows-old', '旧 Windows 安装', 'medium'],
      ['dev-caches', '开发工具缓存', 'medium'], ['program-reinstall', '程序本体', 'high'],
      ['system-files', '系统文件', 'high'],
    ]
    const RISK_LABELS = { low: ['低风险', 'ok'], medium: ['需要确认', 'warn'], high: ['高风险', 'danger'] }
    const DISPOSITION_LABELS = {
      cleanup: '可以清理', migrate: '可以迁移', conditional: '需要确认', do_not_move: '不要直接移动', unknown: '归属不明',
    }
    const KIND_LABELS = { system: '系统', cache: '缓存', data: '数据', program: '程序' }
    const WATCH_INTERVALS = [[15, '15 分钟'], [60, '1 小时'], [360, '6 小时'], [1440, '24 小时']]
    const WATCH_STATES = {
      pending: ['待检查', 'neutral'], ok: ['正常', 'ok'], missing: ['目录不存在', 'danger'],
      unavailable: ['暂不可读', 'warn'], error: ['检查失败', 'danger'], paused: ['已暂停', 'neutral'],
    }
    const PROCESS_LABELS = {
      ok: '正常', baseline: '正在建立基线', degraded: '本轮读取失败', unavailable: '暂不可用', disabled: '未启用',
    }
    const DEFAULT_FORM = {
      intervalSec: '60', retentionDays: '30', collectProcesses: true, paused: false,
      alertsEnabled: true, lowSpaceEnabled: true, rapidEnabled: true,
      warnFreeGiB: '20', warnUsedPct: '90', critFreeGiB: '8', critUsedPct: '95',
      rapidGiB: '5', rapidWindowMin: '30',
    }
    const NUMERIC_FIELDS = [
      'intervalSec', 'retentionDays', 'warnFreeGiB', 'warnUsedPct', 'critFreeGiB',
      'critUsedPct', 'rapidGiB', 'rapidWindowMin',
    ]
    const BOOL_FIELDS = ['collectProcesses', 'paused', 'alertsEnabled', 'lowSpaceEnabled', 'rapidEnabled']

    function asNumber(value) {
      if (typeof value === 'bigint') return Number(value)
      if (typeof value === 'string') return Number(value)
      return Number(value || 0)
    }
    function formatBytes(value, digits) {
      let number = asNumber(value)
      if (!Number.isFinite(number)) return '—'
      if (number < 0) return '−' + formatBytes(-number, digits)
      if (number < 1024) return `${Math.round(number)} B`
      let index = 0
      while (number >= 1024 && index < 4) { number /= 1024; index++ }
      const places = digits === undefined ? (number >= 100 ? 1 : 2) : digits
      return `${number.toFixed(places)} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][index]}`
    }
    function signedBytes(value) {
      const n = asNumber(value)
      return `${n > 0 ? '+' : n < 0 ? '−' : ''}${formatBytes(Math.abs(n))}`
    }
    function formatPercent(value, digits = 1) {
      const n = asNumber(value)
      return Number.isFinite(n) ? `${n.toFixed(digits)}%` : '—'
    }
    function pad2(value) { return String(value).padStart(2, '0') }
    function formatDateTime(t, withYear = false) {
      if (!Number.isFinite(t)) return '—'
      const d = new Date(t)
      const date = `${withYear ? d.getFullYear() + '-' : ''}${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
      return `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    }
    function formatClock(t) {
      if (!Number.isFinite(t)) return '—'
      const d = new Date(t)
      return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    }
    function formatRelative(t, now = Date.now()) {
      if (!Number.isFinite(t)) return '—'
      const diff = Math.max(0, now - t)
      if (diff < 45000) return '刚刚'
      if (diff < 3600000) return `${Math.max(1, Math.round(diff / 60000))} 分钟前`
      if (diff < 86400000) return `${Math.round(diff / 3600000)} 小时前`
      return formatDateTime(t)
    }
    function formatAxisTime(t, spanMs) {
      const d = new Date(t)
      if (spanMs > 2 * 86400000) return `${d.getMonth() + 1}/${d.getDate()}`
      if (spanMs > 3600000) return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
      return `${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    }
    function formatEta(hours) {
      if (!Number.isFinite(hours) || hours <= 0) return '—'
      if (hours < 1 / 60) return '不足 1 分钟'
      if (hours < 1) return `约 ${Math.ceil(hours * 60)} 分钟`
      if (hours < 48) return `约 ${hours.toFixed(1)} 小时`
      if (hours > 24 * 365 * 100) return '超过 100 年'
      return `约 ${(hours / 24).toFixed(1)} 天`
    }
    function etaReasonText(reason) {
      if (reason === 'ok') return '按当前连续区间的平均净增速估算'
      if (reason === 'not_growing') return '连续区间内没有净增长'
      if (reason === 'insufficient_continuous_data') return '连续观测还不够，暂不估算'
      return '有数据后才会估算'
    }
    function rangeLabel(id) {
      const found = RANGES.find(r => r[0] === id)
      return found ? found[1] : id
    }
    function prefsToForm(prefs) {
      const form = { ...DEFAULT_FORM }
      for (const key of NUMERIC_FIELDS) form[key] = String(prefs[key])
      for (const key of BOOL_FIELDS) form[key] = Boolean(prefs[key])
      return form
    }
    function formDirty(form, saved) {
      return NUMERIC_FIELDS.concat(BOOL_FIELDS).some(key => String(form[key]) !== String(saved[key]))
    }
    function validateForm(form) {
      const p = {}
      for (const key of NUMERIC_FIELDS) {
        const raw = String(form[key]).trim()
        if (!raw || !Number.isFinite(Number(raw))) return { error: '请填写所有数值设置。' }
        p[key] = Number(raw)
      }
      for (const key of BOOL_FIELDS) p[key] = Boolean(form[key])
      if (!Number.isInteger(p.intervalSec) || p.intervalSec < 30 || p.intervalSec > 3600) return { error: '采样间隔必须是 30 到 3600 秒之间的整数。' }
      if (!Number.isInteger(p.retentionDays) || p.retentionDays < 1 || p.retentionDays > 365) return { error: '容量记录保留天数必须是 1 到 365 之间的整数。' }
      if (p.warnFreeGiB < 0.1 || p.critFreeGiB < 0.1 || p.rapidGiB < 0.1) return { error: '空间阈值不能小于 0.1 GiB。' }
      if (p.warnUsedPct < 1 || p.warnUsedPct > 100 || p.critUsedPct < 1 || p.critUsedPct > 100) return { error: '使用率阈值必须在 1% 到 100% 之间。' }
      if (p.critFreeGiB > p.warnFreeGiB) return { error: '严重可用空间阈值不能大于提醒阈值。' }
      if (p.critUsedPct < p.warnUsedPct) return { error: '严重使用率阈值不能低于提醒阈值。' }
      if (!Number.isInteger(p.rapidWindowMin) || p.rapidWindowMin < 5 || p.rapidWindowMin > 1440) return { error: '快速增长观察窗口必须是 5 到 1440 分钟之间的整数。' }
      return { value: p }
    }

    function ErrorBox({ message, onRetry }) {
      return h('div', { className: 'cdm-error-box', role: 'alert' },
        h('div', { className: 'cdm-error-mark', 'aria-hidden': 'true' }, '!'),
        h('div', { className: 'cdm-error-copy' },
          h('strong', null, '数据暂时不可用'),
          h('span', null, message || '请稍后再试。')),
        onRetry ? h('button', { type: 'button', className: 'cdm-btn cdm-btn-small', onClick: onRetry }, '重试') : null)
    }
    function Loading({ label = '正在读取数据…' }) {
      return h('div', { className: 'cdm-loading', role: 'status' },
        h('span', { className: 'cdm-spinner', 'aria-hidden': 'true' }),
        h('span', null, label))
    }
    function Empty({ title, children }) {
      return h('div', { className: 'cdm-empty' }, h('strong', null, title), children ? h('p', null, children) : null)
    }
    function Badge({ tone = 'neutral', children, dot = false }) {
      return h('span', { className: `cdm-badge cdm-badge-${tone}` },
        dot ? h('span', { className: 'cdm-dot', 'aria-hidden': 'true' }) : null, children)
    }

    function DriveIcon({ size = 20 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 32 32', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 4, y: 7, width: 24, height: 18, rx: 5, stroke: 'currentColor', strokeWidth: 2.2 }),
        h('path', { d: 'M4 15h24', stroke: 'currentColor', strokeWidth: 2.2 }),
        h('circle', { cx: 22, cy: 20, r: 2, fill: 'currentColor' }),
        h('path', { d: 'M8 11h7', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round' }))
    }
    function SmallIcon({ name }) {
      const paths = {
        alert: h('path', { d: 'M12 8v5m0 3.2v.1M10.3 3.9 2.8 16.8A2 2 0 0 0 4.5 19.8h15a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z' }),
        info: h('path', { d: 'M12 11v6m0-9.2v.1M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z' }),
        trend: h('path', { d: 'm3 17 6-6 4 4 8-9m0 0h-5m5 0v5' }),
        clock: h('path', { d: 'M12 7v5l3 2m6-2a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z' }),
        shield: h('path', { d: 'M12 3 4 6v6c0 4.5 3.2 7.8 8 9 4.8-1.2 8-4.5 8-9V6l-8-3Zm-3 9 2 2 4-4' }),
      }
      return h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, paths[name] || paths.info)
    }

    function healthInfo(health) {
      if (!health) return { label: '等待数据', tone: 'neutral' }
      if (health.state === 'error') return { label: '启动失败', tone: 'danger' }
      if (health.state === 'starting') return { label: '准备中', tone: 'info' }
      if (health.state === 'degraded') return { label: '采样降级', tone: 'warn' }
      return health.sampling ? { label: '正在采样', tone: 'info' } : { label: '运行正常', tone: 'ok' }
    }

    function RangePicker({ range, onChange }) {
      return h('div', { className: 'cdm-range', role: 'group', 'aria-label': '统计范围' },
        h('span', { className: 'cdm-range-label' }, '统计范围'),
        RANGES.map(([id, label]) => h('button', {
          key: id, type: 'button', className: `cdm-range-btn${id === range ? ' is-active' : ''}`,
          'aria-pressed': id === range, onClick: () => onChange(id),
        }, label)))
    }

    function Gauge({ used, total, severity }) {
      const pct = total > 0 ? Math.max(0, Math.min(100, used / total * 100)) : 0
      return h('div', { className: `cdm-gauge cdm-gauge-${severity}`, role: 'img', 'aria-label': `C 盘已使用 ${formatPercent(pct)}` },
        h('svg', { viewBox: '0 0 140 140', width: 160, height: 160, 'aria-hidden': 'true' },
          h('circle', { cx: 70, cy: 70, r: 54, className: 'cdm-gauge-track' }),
          h('circle', {
            cx: 70, cy: 70, r: 54, className: 'cdm-gauge-fill', pathLength: 100,
            strokeDasharray: '100', strokeDashoffset: 100 - pct, transform: 'rotate(-90 70 70)',
          })),
        h('div', { className: 'cdm-gauge-center' },
          h('strong', null, formatPercent(pct)),
          h('span', null, '已使用')))
    }

    /**
     * Multi-segment SVG trend. A gap starts a new path instead of inventing a
     * straight line across missing samples. Dense buckets expose min–max.
     */
    function TrendChart({ points }) {
      const [hover, setHover] = useState(null)
      const geometry = useMemo(() => {
        if (!points || !points.length) return null
        const W = 920, H = 280, L = 66, R = 18, T = 18, B = 36
        const iw = W - L - R, ih = H - T - B
        const t0 = points[0].t, t1 = points[points.length - 1].t
        const spanT = Math.max(1, t1 - t0)
        const values = points.flatMap(p => [p.used, Number.isFinite(p.minUsed) ? p.minUsed : p.used, Number.isFinite(p.maxUsed) ? p.maxUsed : p.used])
        const dataMin = Math.min(...values), dataMax = Math.max(...values)
        const spread = Math.max(dataMax - dataMin, GIB, Math.max(dataMax, 1) * 0.02)
        const yMin = Math.max(0, dataMin - spread * 0.12), yMax = dataMax + spread * 0.12
        const rangeY = Math.max(1, yMax - yMin)
        const x = t => t1 === t0 ? L + iw / 2 : L + iw * ((t - t0) / spanT)
        const y = bytes => T + ih * (1 - (bytes - yMin) / rangeY)
        let path = ''
        points.forEach((p, index) => {
          const command = index === 0 || p.gap ? 'M' : 'L'
          path += `${command}${x(p.t).toFixed(2)},${y(p.used).toFixed(2)} `
        })
        const yTicks = Array.from({ length: 5 }, (_, i) => yMin + (rangeY * i / 4))
        const xTicks = points.length === 1 ? [t0] : [0, 1, 2, 3, 4].map(i => t0 + spanT * i / 4)
        return { W, H, L, R, T, B, iw, ih, x, y, path: path.trim(), yTicks, xTicks, spanT, t0, t1 }
      }, [points])
      if (!geometry) return h(Empty, { title: '还没有可绘制的数据', children: '新采样写入后会在这里显示容量曲线。' })
      const info = hover !== null ? points[hover] : null
      const gapCount = points.reduce((n, p) => n + (p.gap ? 1 : 0), 0)
      const pick = event => {
        const rect = event.currentTarget.getBoundingClientRect()
        if (!rect.width) return
        const svgX = (event.clientX - rect.left) / rect.width * geometry.W
        let best = 0, distance = Infinity
        points.forEach((p, i) => {
          const d = Math.abs(geometry.x(p.t) - Math.min(geometry.W - geometry.R, Math.max(geometry.L, svgX)))
          if (d < distance) { distance = d; best = i }
        })
        setHover(best)
      }
      return h('div', { className: 'cdm-chart-wrap' },
        h('svg', {
          className: 'cdm-chart-svg', viewBox: `0 0 ${geometry.W} ${geometry.H}`, role: 'img',
          'aria-label': `C 盘已用空间趋势，共 ${points.length} 个数据点`,
          onPointerMove: pick, onPointerLeave: () => setHover(null),
        },
        geometry.yTicks.map((value, i) => h('g', { key: `y${i}` },
          h('line', { x1: geometry.L, x2: geometry.W - geometry.R, y1: geometry.y(value), y2: geometry.y(value), className: 'cdm-chart-grid' }),
          h('text', { x: geometry.L - 10, y: geometry.y(value) + 4, textAnchor: 'end', className: 'cdm-chart-tick' }, formatBytes(value, 1)))),
        geometry.xTicks.map((t, i) => h('text', {
          key: `x${i}`, x: geometry.x(t), y: geometry.H - 10,
          textAnchor: i === 0 ? 'start' : i === geometry.xTicks.length - 1 ? 'end' : 'middle', className: 'cdm-chart-tick',
        }, formatAxisTime(t, geometry.spanT))),
        points.map((p, i) => Number.isFinite(p.minUsed) && Number.isFinite(p.maxUsed) && p.maxUsed > p.minUsed
          ? h('line', {
            key: `v${i}`, x1: geometry.x(p.t), x2: geometry.x(p.t), y1: geometry.y(p.minUsed), y2: geometry.y(p.maxUsed),
            className: 'cdm-chart-range',
          }) : null),
        h('path', { d: geometry.path, className: 'cdm-chart-line' }),
        points.map((p, i) => p.gap || points.length <= 30 || i === points.length - 1
          ? h('circle', {
            key: `p${i}`, cx: geometry.x(p.t), cy: geometry.y(p.used), r: p.gap ? 3.3 : 2.1,
            className: p.gap ? 'cdm-chart-gap' : 'cdm-chart-dot',
          }) : null),
        info ? h('g', { pointerEvents: 'none' },
          h('line', { x1: geometry.x(info.t), x2: geometry.x(info.t), y1: geometry.T, y2: geometry.H - geometry.B, className: 'cdm-chart-cursor' }),
          h('circle', { cx: geometry.x(info.t), cy: geometry.y(info.used), r: 5, className: 'cdm-chart-hoverdot' })) : null,
        h('rect', {
          x: geometry.L, y: geometry.T, width: geometry.iw, height: geometry.ih, fill: 'transparent',
          style: { cursor: 'crosshair' },
        })),
        info ? h('div', { className: 'cdm-chart-tip', role: 'status' },
          h('strong', null, formatDateTime(info.t, true)),
          h('div', null, h('span', null, '已用'), h('b', null, formatBytes(info.used))),
          h('div', null, h('span', null, '可用'), h('b', null, formatBytes(info.available))),
          info.count > 1 ? h('small', null, `聚合 ${info.count} 个采样 · ${formatBytes(info.minUsed)} – ${formatBytes(info.maxUsed)}`) : null) : null,
        h('div', { className: 'cdm-chart-legend' },
          h('span', null, h('i', { className: 'cdm-legend-line' }), '已用空间趋势'),
          gapCount ? h('span', null, h('i', { className: 'cdm-legend-gap' }), '断点不连线') : null,
          h('span', { className: 'cdm-chart-hint' }, '将指针移到图上查看具体时间点')))
    }

    function StatsGrid({ stats }) {
      const has = stats.count > 0
      const rate = stats.avgNetBytesPerHour
      const eta = stats.etaReason === 'ok' ? formatEta(stats.etaHours) : '暂不可估算'
      return h('div', { className: 'cdm-stat-grid' },
        h('div', { className: 'cdm-stat' },
          h('span', { className: 'cdm-stat-label' }, '区间净变化'),
          h('strong', { className: `cdm-stat-value${has && stats.delta > 0 ? ' is-up' : ''}` }, has ? signedBytes(stats.delta) : '—'),
          h('small', null, has ? `${stats.count} 个采样 · ${stats.gapCount} 个断点` : '尚无数据')),
        h('div', { className: 'cdm-stat' },
          h('span', { className: 'cdm-stat-label' }, '平均净增速'),
          h('strong', { className: 'cdm-stat-value' }, rate === null ? '—' : `${rate > 0 ? '+' : rate < 0 ? '−' : ''}${formatBytes(Math.abs(rate), 2)}/小时`),
          h('small', null, rate === null ? '连续观测不足' : '只统计无断点的连续区间')),
        h('div', { className: 'cdm-stat' },
          h('span', { className: 'cdm-stat-label' }, '预计填满剩余空间'),
          h('strong', { className: 'cdm-stat-value' }, eta),
          h('small', null, etaReasonText(stats.etaReason))),
        h('div', { className: 'cdm-stat' },
          h('span', { className: 'cdm-stat-label' }, '区间内已用峰值'),
          h('strong', { className: 'cdm-stat-value' }, has ? formatBytes(stats.maxUsed) : '—'),
          h('small', null, has && Number.isFinite(stats.maxSingleIncrease) ? `相邻采样最大单次增量 ${formatBytes(stats.maxSingleIncrease)}` : '仅容量读数，不含进程明细')))
    }

    function AlertSummary({ alert }) {
      return h('div', { className: `cdm-alert-summary cdm-alert-${alert.severity}` },
        h('span', { className: 'cdm-alert-icon' }, h(SmallIcon, { name: 'alert' })),
        h('div', { className: 'cdm-alert-copy' },
          h('strong', null, alertTitle(alert)),
          h('span', null, alertSummaryText(alert))),
        h('span', { className: 'cdm-alert-since' }, `${formatDateTime(alert.startedAt)} 起`))
    }
    function alertTitle(alert) {
      if (alert.kind === 'low_space') return alert.severity === 'critical' ? 'C 盘空间严重不足' : 'C 盘可用空间偏低'
      if (alert.kind === 'watch_growth') return '监控目录占用快速增长'
      return 'C 盘短时间内增长过快'
    }
    function alertSummaryText(alert) {
      if (alert.kind === 'low_space') {
        const parts = []
        if (Number.isFinite(alert.threshold?.freeGiB)) parts.push(`可用空间低于 ${alert.threshold.freeGiB} GiB`)
        if (Number.isFinite(alert.threshold?.usedPct)) parts.push(`使用率达到 ${alert.threshold.usedPct}%`)
        return parts.length ? parts.join(' 或 ') : '可用空间触及设定阈值'
      }
      if (alert.kind === 'watch_growth') {
        const window = Number.isFinite(alert.threshold?.windowMin) ? alert.threshold.windowMin : null
        const growth = asNumber(alert.growthBytes ?? alert.peakDeltaBytes ?? alert.currentDeltaBytes)
        return `${alert.watchPath || '所选目录'}：${window ? `最近 ${window} 分钟` : '短时间内'}占用增加${Number.isFinite(growth) ? ` ${formatBytes(growth)}` : '超过阈值'}`
      }
      const window = Number.isFinite(alert.threshold?.windowMin) ? alert.threshold.windowMin : null
      const amount = alert.threshold?.rapidGiB
      return `${window ? `最近 ${window} 分钟` : '短时间内'}已用空间增加${Number.isFinite(amount) ? `达到 ${amount} GiB` : '超过阈值'}`
    }

    function Overview({ data, onNavigate }) {
      const latest = data.latest
      const prefs = data.preferences
      const stats = data.stats
      const active = data.activeAlerts || []
      const capacityState = healthInfo(data.health)
      const severity = active.some(a => a.severity === 'critical') ? 'danger' : active.some(a => a.severity === 'warning') ? 'warn' : 'normal'
      const pct = latest ? latest.used / latest.total * 100 : 0
      const delta = data.latestDelta
      const deltaState = delta === null || delta === undefined ? '' : delta > 0 ? 'is-up' : delta < 0 ? 'is-down' : ''
      const today = data.todayChange
      const todayHasDelta = today?.state === 'ready'
      const todayNote = !today ? '正在读取今日变化'
        : today.state === 'ready' ? `较今日首次采样 ${formatClock(today.baselineAt)}`
          : today.state === 'baseline' ? `今日首次采样 ${formatClock(today.baselineAt)} · 等待下一条`
            : '今天还没有采样'
      const todayTitle = !today ? '正在读取今日变化'
        : todayHasDelta ? `较今日首次采样 ${formatDateTime(today.baselineAt, true)} 的已用空间净变化`
          : today.state === 'baseline' ? `今日首次采样 ${formatDateTime(today.baselineAt, true)}，等待第二条采样计算变化`
            : '今天还没有采样，不沿用昨天的变化'
      return h(React.Fragment, null,
        h('section', { className: 'cdm-card cdm-hero', 'aria-label': 'C 盘当前容量' },
          h('div', { className: 'cdm-hero-main' },
            h(Gauge, { used: latest ? latest.used : 0, total: latest ? latest.total : 0, severity }),
            h('div', { className: 'cdm-hero-copy' },
              h('span', { className: 'cdm-eyebrow' }, 'C 盘 · 当前状态'),
              latest ? h('div', { className: 'cdm-used-line' },
                h('strong', null, formatBytes(latest.used)),
                h('span', null, `已用 / 共 ${formatBytes(latest.total)}`)) : h('div', { className: 'cdm-used-line' }, h('strong', null, '等待首次采样')),
              latest ? h('div', { className: 'cdm-free-line' },
                h('span', null, h('i', { className: 'cdm-free-dot' }), `剩余 ${formatBytes(latest.available)}`),
                h('span', null, `可用 ${formatPercent(Math.max(0, 100 - pct))}`)) : h('div', { className: 'cdm-free-line' }, h('span', null, '首次采样完成后会显示容量和历史变化。')),
              latest && prefs ? h('div', { className: 'cdm-hero-chips' },
                h(Badge, { tone: prefs.paused ? 'warn' : 'neutral' }, prefs.paused ? '自动采样已暂停' : `每 ${prefs.intervalSec} 秒自动采样`),
                prefs.collectProcesses ? h(Badge, { tone: 'neutral' }, '进程写入线索已开启') : h(Badge, { tone: 'warn' }, '未开启进程线索'),
                prefs.alertsEnabled ? null : h(Badge, { tone: 'warn' }, '预警已关闭')) : null)),
          h('div', { className: 'cdm-hero-metrics' },
            h('div', { className: 'cdm-mini' },
              h('span', null, '今日变化'),
              h('strong', {
                className: todayHasDelta ? today.delta > 0 ? 'is-up' : today.delta < 0 ? 'is-down' : '' : '',
                title: todayTitle,
              }, todayHasDelta ? signedBytes(today.delta) : '—'),
              h('small', null, todayNote),
              h('small', { className: 'cdm-mini-compare' },
                '较上次采样 ',
                h('b', {
                  className: deltaState,
                  title: deltaState ? '最新采样与上一条原始采样的已用空间之差，不受当前统计范围影响' : latest ? '至少需要两个时间点' : '尚无对比数据',
                }, deltaState ? signedBytes(delta) : '—'))),
            h('div', { className: 'cdm-mini' },
              h('span', null, '最近记录'),
              h('strong', null, latest ? formatClock(latest.t) : '—'),
              h('small', null, latest ? `${formatDateTime(latest.t, true)} · ${formatRelative(latest.t)}` : '还没有时间点')),
            h('div', { className: 'cdm-mini' },
              h('span', null, '监视器状态'),
              h('strong', null, capacityState.label),
              h('small', null, data.health?.lastError?.message ? '上次采样出现异常' : latest ? '容量读数来自本机采样' : '首次读取后会显示')))),

        active.length ? h('div', { className: 'cdm-alert-stack' },
          active.slice(0, 3).map(alert => h('button', {
            key: alert.id, type: 'button', className: 'cdm-alert-action', onClick: () => onNavigate('alerts'),
            title: '查看预警详情',
          }, h(AlertSummary, { alert }))),
          active.length > 3 ? h('button', { type: 'button', className: 'cdm-link-btn', onClick: () => onNavigate('alerts') }, `还有 ${active.length - 3} 条预警`) : null) : null,

        h('section', { className: 'cdm-card cdm-section' },
          h('div', { className: 'cdm-section-head' },
            h('div', null,
              h('h2', null, '容量变化趋势'),
              h('p', null, `${rangeLabel(data.range)}内 C 盘已用空间。相邻点按真实时间排列，密集区间会自动聚合。`)),
            stats.count > 1 ? h('span', { className: 'cdm-muted' }, `${formatDateTime(stats.actualStart)} → ${formatDateTime(stats.actualEnd)}`) : null),
          h(TrendChart, { points: data.points }),
          h(StatsGrid, { stats })),
        latest ? null : h('div', { className: 'cdm-waiting-note' },
          h('span', { className: 'cdm-spinner', 'aria-hidden': 'true' }),
          h('p', null, '正在建立第一条 C 盘容量记录。首次进程写入线索需要两次读取才能算出增量，请稍候。')))
    }

    function Sources({ sources, preferences }) {
      const software = sources.software || []
      const coverage = sources.coverage || {}
      const state = sources.currentProcess?.state || 'unavailable'
      const notes = []
      if (preferences && !preferences.collectProcesses) notes.push('「记录进程写入线索」当前未开启，因此不会出现新的进程候选。可在设置中开启。')
      if (state === 'baseline') notes.push('已开启进程写入线索，正在等待建立基线；通常下一次采样后会出现候选。')
      if (state === 'degraded' || state === 'unavailable') notes.push(`本轮进程读取${PROCESS_LABELS[state] || '失败'}${sources.currentProcess?.note ? '：' + sources.currentProcess.note : ''}。容量记录不受影响。`)
      if (coverage.limited) notes.push(`进程明细只保留 ${coverage.detailDays} 天；所选范围更早的部分只有 C 盘容量记录。`)
      if (state === 'ok' && software.length === 0) notes.push('没有进程进入本轮写入量前列。这可能代表写入活动较低，也可能只是没有明显的候选。')
      return h(React.Fragment, null,
        h('section', { className: 'cdm-card cdm-callout' },
          h('span', { className: 'cdm-callout-icon' }, h(SmallIcon, { name: 'info' })),
          h('div', null,
            h('strong', null, '这里是写入线索，不是完整的软件归属账单'),
            h('p', null, '每轮只记录写入量最高的最多 12 个进程，候选值来自 Windows 进程的 IO 写入计数之差。它可能包含缓存或重复的内存映射写入，也不等于 C 盘容量的净变化；未进入前 12 名的进程不会出现。请用它寻找调查方向，再结合容量的真实增减判断。'))),
        h('div', { className: 'cdm-inline-meta' },
          h('span', null, `范围：${rangeLabel(sources.range)}`),
          h('span', null, `已检查 ${coverage.processSampleCount || 0} 次进程采样`),
          h('span', null, `其中有候选的采样 ${coverage.candidateSamples || 0} 次`),
          h('span', null, `当前进程读取：${PROCESS_LABELS[state] || state}`)),
        notes.length ? h('div', { className: 'cdm-note-stack' }, notes.map((note, i) => h('div', { className: 'cdm-inline-note', key: i }, h(SmallIcon, { name: 'info' }), h('span', null, note)))) : null,
        software.length ? h('section', { className: 'cdm-card cdm-section' },
          h('div', { className: 'cdm-section-head' },
            h('div', null,
              h('h2', null, '写入活跃候选'),
              h('p', null, `这些软件在所选范围内进入过单轮写入量前列。按候选写入活动从高到低排列。`)),
            h('span', { className: 'cdm-muted' }, `候选合计 ${formatBytes(sources.totalCandidateBytes)}`)),
          h('div', { className: 'cdm-table-wrap' },
            h('table', { className: 'cdm-table' },
              h('thead', null, h('tr', null,
                h('th', { className: 'cdm-rank-col' }, '排名'),
                h('th', null, '软件 / 发布者'),
                h('th', { className: 'cdm-activity-col' }, '候选写入量累计'),
                h('th', { className: 'cdm-count-col' }, '出现次数'),
                h('th', null, '最近活跃'))),
              h('tbody', null, software.map((row, index) => {
                const max = BigInt(software[0].writeBytes) || 1n
                const width = Math.max(2, Number(BigInt(row.writeBytes) * 100n / max))
                return h('tr', { key: row.id },
                  h('td', { className: 'cdm-rank-col' }, h('span', { className: `cdm-rank${index < 3 ? ' is-top' : ''}` }, index + 1)),
                  h('td', null,
                    h('div', { className: 'cdm-source-name' }, row.name || row.exe || '未知进程'),
                    h('div', { className: 'cdm-source-sub' }, row.publisher ? `${row.publisher} · ${row.exe || row.name}` : (row.exe || '发布者未知')),
                    h('div', { className: 'cdm-source-path', title: row.path }, row.path)),
                  h('td', { className: 'cdm-activity-col' },
                    h('strong', null, formatBytes(row.writeBytes)),
                    h('div', { className: 'cdm-activity-bar' }, h('i', { style: { width: `${width}%` } }))),
                  h('td', { className: 'cdm-count-col' }, `${row.sampleCount} 次`),
                  h('td', null, h('div', null, formatDateTime(row.lastActiveAt)), h('div', { className: 'cdm-source-sub' }, formatRelative(row.lastActiveAt))))
              }))))) : null)
    }

    function HistoryPanel({ revision }) {
      const [changesOnly, setChangesOnly] = useState(false)
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [more, setMore] = useState(false)
      const [error, setError] = useState('')
      const requestSeq = useRef(0)
      async function loadFirst(signal) {
        const seq = ++requestSeq.current
        setLoading(true); setError('')
        try {
          const result = await apiRequest(`history?limit=25&changesOnly=${changesOnly}`, { signal })
          if (seq === requestSeq.current) setData(result)
        } catch (err) {
          if (err.name !== 'AbortError' && seq === requestSeq.current) setError(err.message)
        } finally { if (seq === requestSeq.current) setLoading(false) }
      }
      useEffect(() => {
        const controller = new AbortController()
        loadFirst(controller.signal)
        return () => { requestSeq.current++; controller.abort() }
      }, [changesOnly, revision])
      async function loadMore() {
        if (!data?.nextCursor || more) return
        setMore(true); setError('')
        const seq = requestSeq.current
        try {
          const result = await apiRequest(`history?limit=25&changesOnly=${changesOnly}&before=${encodeURIComponent(data.nextCursor)}`)
          if (seq !== requestSeq.current) return
          setData(previous => ({
            ...result, items: previous.items.concat(result.items),
            nextCursor: result.nextCursor, hasMore: result.hasMore,
          }))
        } catch (err) { if (seq === requestSeq.current) setError(err.message) }
        finally { if (seq === requestSeq.current) setMore(false) }
      }
      return h(React.Fragment, null,
        h('div', { className: 'cdm-list-toolbar' },
          h('div', null,
            h('h2', { className: 'cdm-panel-title' }, '容量时间点记录'),
            h('p', { className: 'cdm-panel-subtitle' }, '每次采样都作为独立时间点保存。表中的“较前一个”与上一个实际时间点比较，即使中间有断点。')),
          h('label', { className: 'cdm-check cdm-check-inline' },
            h('input', { type: 'checkbox', checked: changesOnly, onChange: event => setChangesOnly(event.target.checked) }),
            h('span', null, '只看有变化或断点的记录'))),
        error && !data ? h(ErrorBox, { message: error, onRetry: () => loadFirst() }) : null,
        loading && !data ? h(Loading, { label: '正在读取历史时间点…' }) : null,
        data && !data.items.length && !loading ? h(Empty, { title: changesOnly ? '所选条件下没有变化记录' : '还没有容量时间点', children: changesOnly ? '取消筛选可查看所有采样。' : '第一次采样完成后，这里会出现记录。' }) : null,
        data && data.items.length ? h('section', { className: 'cdm-card cdm-table-card' },
          h('div', { className: 'cdm-table-wrap' },
            h('table', { className: 'cdm-table' },
              h('thead', null, h('tr', null,
                h('th', null, '时间'), h('th', null, '已用空间'), h('th', null, '可用空间'),
                h('th', null, '较前一个时间点'), h('th', null, '进程线索'), h('th', null, '标记'))),
              h('tbody', null, data.items.map(item => {
                const delta = item.delta
                const pState = item.processExpired ? '已过期' : item.process ? PROCESS_LABELS[item.process.state] || item.process.state : '未记录'
                return h('tr', { key: item.id },
                  h('td', null, h('span', { className: 'cdm-mono' }, formatDateTime(item.t, true))),
                  h('td', null, formatBytes(item.used)),
                  h('td', null, formatBytes(item.available)),
                  h('td', { className: delta > 0 ? 'cdm-up' : delta < 0 ? 'cdm-down' : '' }, delta === null || delta === undefined ? '—' : signedBytes(delta)),
                  h('td', null, pState),
                  h('td', null, item.gap ? h(Badge, { tone: 'warn' }, '采样断点') : h(Badge, { tone: 'neutral' }, '正常')))
              }))),
          h('div', { className: 'cdm-table-footer' },
            h('span', { className: 'cdm-muted' }, `已显示 ${data.items.length} 条${data.hasMore ? '，还有更多' : '，已到底'}`),
            data.hasMore ? h('button', { type: 'button', className: 'cdm-btn cdm-btn-small', disabled: more, onClick: loadMore }, more ? '加载中…' : '加载更早记录') : null))) : null,
        error && data ? h('div', { className: 'cdm-inline-error', role: 'alert' }, `加载失败：${error}`) : null)
    }

    function AlertCard({ alert }) {
      const low = alert.kind === 'low_space'
      const watch = alert.kind === 'watch_growth'
      const active = alert.status === 'active'
      const metric = []
      if (low) {
        metric.push(`已用峰值 ${formatPercent(alert.peakUsedPct)}`)
        metric.push(`最低可用 ${formatBytes(alert.minFreeBytes)}`)
      } else if (watch) {
        const peak = alert.peakDeltaBytes ?? alert.growthBytes
        const current = alert.currentDeltaBytes
        if (peak !== undefined) metric.push(`窗口内最大增量 ${formatBytes(peak)}`)
        if (current !== undefined && asNumber(current) !== asNumber(peak)) metric.push(`最近一次增量 ${formatBytes(current)}`)
      } else {
        const peak = alert.peakDeltaBytes ?? alert.currentDeltaBytes
        if (peak !== undefined) metric.push(`窗口内最大增量 ${formatBytes(peak)}`)
        metric.push(`已用峰值 ${formatPercent(alert.peakUsedPct)}`)
      }
      return h('article', { className: `cdm-card cdm-alert-card cdm-alert-card-${alert.severity}${active ? ' is-active' : ''}` },
        h('div', { className: 'cdm-alert-card-head' },
          h('div', { className: 'cdm-alert-card-title' },
            h('span', { className: 'cdm-alert-icon' }, h(SmallIcon, { name: low ? 'shield' : 'trend' })),
            h('div', null,
              h('h3', null, alertTitle(alert)),
              h('p', null, alertSummaryText(alert)))),
          h('div', { className: 'cdm-alert-badges' },
            h(Badge, { tone: alert.severity === 'critical' ? 'danger' : 'warn' }, alert.severity === 'critical' ? '严重' : '提醒'),
            h(Badge, { tone: active ? 'danger' : 'ok', dot: true }, active ? '进行中' : '已恢复'))),
        h('div', { className: 'cdm-alert-facts' },
          h('span', null, `开始 ${formatDateTime(alert.startedAt, true)}`),
          alert.resolvedAt ? h('span', null, `解除 ${formatDateTime(alert.resolvedAt, true)}`) : h('span', null, `最近更新 ${formatDateTime(alert.updatedAt, true)}`),
          metric.map((text, i) => h('span', { key: i }, text))),
        !active && alert.resolution ? h('div', { className: 'cdm-alert-resolution' }, `解除原因：${resolutionText(alert.resolution)}`) : null)
    }
    function resolutionText(resolution) {
      return ({ recovered: '条件恢复正常', escalated: '升级到更严重的级别', downgraded: '降级为提醒', disabled: '相关预警已关闭', cleared: '历史记录已清理' })[resolution] || resolution
    }
    function AlertsPanel({ revision }) {
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [more, setMore] = useState(false)
      const [error, setError] = useState('')
      const seq = useRef(0)
      async function loadFirst(signal) {
        const id = ++seq.current
        setLoading(true); setError('')
        try {
          const result = await apiRequest('alerts?limit=50&offset=0', { signal })
          if (id === seq.current) setData(result)
        } catch (err) { if (err.name !== 'AbortError' && id === seq.current) setError(err.message) }
        finally { if (id === seq.current) setLoading(false) }
      }
      useEffect(() => {
        const controller = new AbortController()
        loadFirst(controller.signal)
        return () => { seq.current++; controller.abort() }
      }, [revision])
      async function loadMore() {
        if (!data?.hasMore || more) return
        setMore(true); setError('')
        const id = seq.current
        try {
          const result = await apiRequest(`alerts?limit=50&offset=${data.items.length}`)
          if (id !== seq.current) return
          setData(previous => ({ ...result, items: previous.items.concat(result.items), hasMore: result.hasMore }))
        } catch (err) { if (id === seq.current) setError(err.message) }
        finally { if (id === seq.current) setMore(false) }
      }
      const active = data ? data.items.filter(a => a.status === 'active') : []
      const resolved = data ? data.items.filter(a => a.status !== 'active') : []
      return h(React.Fragment, null,
        h('section', { className: 'cdm-card cdm-callout cdm-callout-soft' },
          h('span', { className: 'cdm-callout-icon' }, h(SmallIcon, { name: 'alert' })),
          h('div', null,
            h('strong', null, '预警来自真实采样，而不是预测'),
            h('p', null, '每次新样本保存后都会检查可用空间、使用率和短时间内的容量增长。条件持续满足时只保留一条进行中的预警，恢复正常后才标记为已恢复。预警显示在本面板中，不会另发系统通知或弹窗，因此请偶尔回来查看。'))),
        error && !data ? h(ErrorBox, { message: error, onRetry: () => loadFirst() }) : null,
        loading && !data ? h(Loading, { label: '正在读取预警记录…' }) : null,
        data && data.items.length === 0 ? h(Empty, { title: '目前没有预警记录', children: '当可用空间、使用率或增长速度触及你在设置中配置的阈值时，预警会出现在这里。' }) : null,
        active.length ? h('section', { className: 'cdm-alert-group' },
          h('h2', { className: 'cdm-panel-title' }, `进行中的预警（${active.length}）`),
          active.map(alert => h(AlertCard, { key: alert.id, alert }))) : null,
        resolved.length ? h('section', { className: 'cdm-alert-group' },
          h('h2', { className: 'cdm-panel-title' }, '预警历史'),
          resolved.map(alert => h(AlertCard, { key: alert.id, alert })),
          data && data.hasMore ? h('button', { type: 'button', className: 'cdm-btn', disabled: more, onClick: loadMore }, more ? '加载中…' : '加载更早的预警') : null) : null,
        error && data ? h('div', { className: 'cdm-inline-error', role: 'alert' }, `加载失败：${error}`) : null)
    }

    function Toggle({ checked, onChange, label, hint, disabled = false }) {
      return h('label', { className: `cdm-toggle-row${disabled ? ' is-disabled' : ''}` },
        h('span', { className: 'cdm-toggle-copy' }, h('strong', null, label), hint ? h('small', null, hint) : null),
        h('span', { className: 'cdm-switch' },
          h('input', { type: 'checkbox', role: 'switch', checked, disabled, onChange: event => onChange(event.target.checked) }),
          h('i', { 'aria-hidden': 'true' })))
    }
    function Field({ id, label, hint, children }) {
      return h('label', { className: 'cdm-field', htmlFor: id },
        h('span', { className: 'cdm-field-label' }, label),
        children,
        hint ? h('small', null, hint) : null)
    }

    function SettingsPanel({ onSaved }) {
      const [form, setForm] = useState(DEFAULT_FORM)
      const [saved, setSaved] = useState(DEFAULT_FORM)
      const [loading, setLoading] = useState(true)
      const [saving, setSaving] = useState(false)
      const [error, setError] = useState('')
      const [message, setMessage] = useState('')
      useEffect(() => {
        let alive = true
        apiRequest('preferences').then(prefs => {
          if (!alive) return
          const next = prefsToForm(prefs)
          setForm(next); setSaved(next); setLoading(false)
        }).catch(err => { if (alive) { setError(err.message); setLoading(false) } })
        return () => { alive = false }
      }, [])
      function change(key, value) {
        setForm(previous => ({ ...previous, [key]: value }))
        setMessage('')
      }
      const dirty = formDirty(form, saved)
      const activeForm = validateForm(form).value
      const lowOff = !form.alertsEnabled || !form.lowSpaceEnabled
      const rapidOff = !form.alertsEnabled || !form.rapidEnabled
      async function submit(event) {
        event.preventDefault()
        const checked = validateForm(form)
        if (checked.error) { setError(checked.error); setMessage(''); return }
        setSaving(true); setError(''); setMessage('')
        try {
          const updated = await apiRequest('preferences', {
            method: 'POST', body: { version: 1, ...checked.value },
          })
          const next = prefsToForm(updated)
          setForm(next); setSaved(next); setMessage('设置已保存并立即生效。')
          if (onSaved) onSaved(updated)
        } catch (err) { setError(err.message) }
        finally { setSaving(false) }
      }
      if (loading) return h(Loading, { label: '正在读取设置…' })
      if (!activeForm && error) return h(ErrorBox, { message: error, onRetry: () => location.reload() })
      return h('form', { className: 'cdm-settings', onSubmit: submit },
        h('section', { className: 'cdm-card cdm-settings-group' },
          h('div', { className: 'cdm-section-head' }, h('div', null,
            h('h2', null, '采样与保留'),
            h('p', null, '间隔越短越容易看出事件，但采样会更频繁。修改间隔后，下一次采样会按新间隔重新计时。'))),
          h('div', { className: 'cdm-field-grid' },
            h(Field, { id: 'cdm-interval', label: '自动采样间隔（秒）', hint: '30–3600 秒' },
              h('input', { id: 'cdm-interval', type: 'number', min: 30, max: 3600, step: 1, inputMode: 'numeric', value: form.intervalSec, onChange: event => change('intervalSec', event.target.value) })),
            h(Field, { id: 'cdm-retention', label: '容量记录保留天数', hint: '1–365 天；超出上限时优先保留最新记录' },
              h('input', { id: 'cdm-retention', type: 'number', min: 1, max: 365, step: 1, inputMode: 'numeric', value: form.retentionDays, onChange: event => change('retentionDays', event.target.value) })))),
        h('section', { className: 'cdm-card cdm-settings-group' },
          h('div', { className: 'cdm-section-head' }, h('div', null,
            h('h2', null, '采集选项'),
            h('p', null, '关闭后不会删除已有样本；再次开启只影响后续记录。'))),
          h(Toggle, { checked: form.paused, onChange: value => change('paused', value), label: '暂停自动采样', hint: '手动“立即采样”仍可使用；恢复后不会补采暂停期间的时间点。' }),
          h(Toggle, { checked: form.collectProcesses, onChange: value => change('collectProcesses', value), label: '记录进程写入线索', hint: '每轮通过 PowerShell / CIM 读取进程 IO 写入计数，会增加约 1–2 秒采集时间。明细仅保留最近 7 天。' })),
        h('section', { className: 'cdm-card cdm-settings-group' },
          h('div', { className: 'cdm-section-head' }, h('div', null,
            h('h2', null, '预警规则'),
            h('p', null, '到达阈值时只在下一次采样后产生预警；预警是提醒，不会自动清理文件或结束进程。'))),
          h(Toggle, { checked: form.alertsEnabled, onChange: value => change('alertsEnabled', value), label: '启用预警', hint: '总开关。关闭后不会再产生新预警，已有进行中的预警会随下一次采样关闭。' }),
          h('div', { className: `cdm-rule-block${!form.alertsEnabled ? ' is-disabled' : ''}` },
            h(Toggle, { checked: form.lowSpaceEnabled, onChange: value => change('lowSpaceEnabled', value), label: '低空间预警', hint: '可用空间或使用率任意一项触及提醒阈值时提醒；“严重”级别阈值优先级更高。', disabled: !form.alertsEnabled }),
            h('div', { className: 'cdm-field-grid cdm-field-grid-4' },
              h(Field, { id: 'cdm-warn-free', label: '提醒：最低可用（GiB）' }, h('input', { id: 'cdm-warn-free', type: 'number', min: '0.1', step: '0.1', disabled: lowOff, value: form.warnFreeGiB, onChange: event => change('warnFreeGiB', event.target.value) })),
              h(Field, { id: 'cdm-warn-pct', label: '提醒：最高使用率（%）' }, h('input', { id: 'cdm-warn-pct', type: 'number', min: 1, max: 100, step: '0.1', disabled: lowOff, value: form.warnUsedPct, onChange: event => change('warnUsedPct', event.target.value) })),
              h(Field, { id: 'cdm-crit-free', label: '严重：最低可用（GiB）' }, h('input', { id: 'cdm-crit-free', type: 'number', min: '0.1', step: '0.1', disabled: lowOff, value: form.critFreeGiB, onChange: event => change('critFreeGiB', event.target.value) })),
              h(Field, { id: 'cdm-crit-pct', label: '严重：最高使用率（%）' }, h('input', { id: 'cdm-crit-pct', type: 'number', min: 1, max: 100, step: '0.1', disabled: lowOff, value: form.critUsedPct, onChange: event => change('critUsedPct', event.target.value) }))),
            h('p', { className: 'cdm-rule-hint' }, '严重阈值必须比提醒阈值更严格：严重可用空间不能更大，严重使用率不能更低。'),
            h(Toggle, { checked: form.rapidEnabled, onChange: value => change('rapidEnabled', value), label: '快速增长预警', hint: '在指定观察窗口内，已用空间增加到设定量时提醒。观察窗口内需要连续、无断点的采样。', disabled: !form.alertsEnabled }),
            h('div', { className: 'cdm-field-grid cdm-field-grid-2' },
              h(Field, { id: 'cdm-rapid-gib', label: '增长量阈值（GiB）' }, h('input', { id: 'cdm-rapid-gib', type: 'number', min: '0.1', step: '0.1', disabled: rapidOff, value: form.rapidGiB, onChange: event => change('rapidGiB', event.target.value) })),
              h(Field, { id: 'cdm-rapid-window', label: '观察窗口（分钟）', hint: '5–1440 分钟' }, h('input', { id: 'cdm-rapid-window', type: 'number', min: 5, max: 1440, step: 1, disabled: rapidOff, value: form.rapidWindowMin, onChange: event => change('rapidWindowMin', event.target.value) }))))),
        error ? h('div', { className: 'cdm-form-message cdm-form-error', role: 'alert' }, error) : null,
        message ? h('div', { className: 'cdm-form-message cdm-form-success', role: 'status' }, message) : null,
        h('div', { className: 'cdm-settings-actions' },
          h('button', { type: 'submit', className: 'cdm-btn cdm-btn-primary', disabled: saving || !dirty }, saving ? '正在保存…' : '保存设置'),
          h('button', { type: 'button', className: 'cdm-btn', disabled: saving || !dirty, onClick: () => { setForm(saved); setError(''); setMessage('') } }, '放弃更改'),
          h('button', { type: 'button', className: 'cdm-btn cdm-btn-ghost', disabled: saving, onClick: () => { setForm(DEFAULT_FORM); setError(''); setMessage('已填入默认值，点击“保存设置”后才会生效。') } }, '恢复默认值'),
          h('span', { className: 'cdm-muted cdm-save-note' }, dirty ? '有尚未保存的修改' : '当前显示的是已保存的设置')))
    }

    function useStorage(revision) {
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState('')
      const [retry, setRetry] = useState(0)
      useEffect(() => {
        const controller = new AbortController()
        let alive = true
        setError('')
        apiRequest('storage', { signal: controller.signal }).then(result => {
          if (alive) { setData(result); setLoading(false) }
        }).catch(err => {
          if (alive && err.name !== 'AbortError') { setError(err.message); setLoading(false) }
        })
        return () => { alive = false; controller.abort() }
      }, [revision, retry])
      const running = data?.scan?.status === 'running'
      useEffect(() => {
        if (!running) return undefined
        const controller = new AbortController()
        let alive = true
        const timer = setInterval(() => {
          apiRequest('storage', { signal: controller.signal }).then(result => {
            if (alive) { setData(result); setLoading(false) }
          }).catch(() => {})
        }, 1400)
        return () => { alive = false; clearInterval(timer); controller.abort() }
      }, [running, revision])
      return { data, setData, loading, error, retry: () => setRetry(value => value + 1) }
    }

    function ScanProgress({ scan, onCancel }) {
      const p = scan.progress || {}
      const running = scan.status === 'running'
      if (!running) return null
      return h('section', { className: 'cdm-card cdm-progress-card', role: 'status', 'aria-live': 'polite' },
        h('div', { className: 'cdm-progress-head' },
          h('span', { className: 'cdm-spinner', 'aria-hidden': 'true' }),
          h('div', null,
            h('strong', null, scan.mode === 'deep' ? '正在深度体检整个 C 盘…' : '正在快速体检常见目录…'),
            h('p', null, '只读取文件名和大小等元数据，不打开文件内容，也不会修改或删除文件。')),
          onCancel ? h('button', { type: 'button', className: 'cdm-btn cdm-btn-small', onClick: onCancel }, '取消扫描') : null),
        h('div', { className: 'cdm-progress-grid' },
          h('span', null, `文件 ${Number(p.files || 0).toLocaleString()}`),
          h('span', null, `目录 ${Number(p.dirs || 0).toLocaleString()}`),
          h('span', null, `已统计 ${formatBytes(p.allocatedBytes || 0)}`)),
        p.currentPath ? h('div', { className: 'cdm-progress-path', title: p.currentPath }, p.currentPath) : null)
    }

    function AdvisorSettingsCard() {
      const [form, setForm] = useState(null)
      const [saved, setSaved] = useState(null)
      const [error, setError] = useState('')
      const [message, setMessage] = useState('')
      const [saving, setSaving] = useState(false)
      const [retry, setRetry] = useState(0)
      useEffect(() => {
        let alive = true
        setError('')
        apiRequest('advisor/settings').then(result => {
          if (!alive) return
          const next = { growthAlertsEnabled: result.growthAlertsEnabled, growthGiB: String(result.growthGiB), growthWindowMin: String(result.growthWindowMin) }
          setForm(next); setSaved(next)
        }).catch(err => { if (alive) setError(err.message) })
        return () => { alive = false }
      }, [retry])
      if (error && !form) return h('section', { className: 'cdm-card cdm-settings-group' }, h(ErrorBox, { message: error, onRetry: () => setRetry(v => v + 1) }))
      if (!form) return h('section', { className: 'cdm-card cdm-settings-group' }, h(Loading, { label: '正在读取目录增长预警设置…' }))
      const dirty = JSON.stringify(form) !== JSON.stringify(saved)
      function change(key, value) { setForm(prev => ({ ...prev, [key]: value })); setMessage('') }
      async function save(event) {
        event.preventDefault()
        const gib = Number(form.growthGiB)
        const windowMin = Number(form.growthWindowMin)
        if (!Number.isFinite(gib) || gib < 0.1) { setError('增长阈值不能小于 0.1 GiB。'); return }
        if (!Number.isInteger(windowMin) || windowMin < 5 || windowMin > 1440) { setError('观察窗口必须是 5 到 1440 分钟之间的整数。'); return }
        setSaving(true); setError(''); setMessage('')
        try {
          const result = await apiRequest('advisor/settings', { method: 'POST', body: { growthAlertsEnabled: Boolean(form.growthAlertsEnabled), growthGiB: gib, growthWindowMin: windowMin } })
          const next = { growthAlertsEnabled: result.growthAlertsEnabled, growthGiB: String(result.growthGiB), growthWindowMin: String(result.growthWindowMin) }
          setForm(next); setSaved(next); setMessage('目录增长预警设置已保存。')
        } catch (err) { setError(err.message) }
        finally { setSaving(false) }
      }
      return h('form', { className: 'cdm-card cdm-settings-group', onSubmit: save },
        h('div', { className: 'cdm-section-head' }, h('div', null,
          h('h2', null, '目录增长预警'),
          h('p', null, '针对你主动监控的目录，在观察窗口内分配空间增加超过阈值时提醒。需要至少两次跨越窗口的连续样本。'))),
        h(Toggle, { checked: form.growthAlertsEnabled, onChange: value => change('growthAlertsEnabled', value), label: '启用目录增长预警', hint: '总预警关闭或设置关闭时，不再产生新的目录增长预警；已有的会在下一次检查后关闭。' }),
        h('div', { className: 'cdm-field-grid cdm-field-grid-2' },
          h(Field, { id: 'cdm-growth-gib', label: '增长阈值（GiB）' },
            h('input', { id: 'cdm-growth-gib', type: 'number', min: '0.1', step: '0.1', disabled: !form.growthAlertsEnabled, value: form.growthGiB, onChange: event => change('growthGiB', event.target.value) })),
          h(Field, { id: 'cdm-growth-window', label: '观察窗口（分钟）', hint: '5–1440 分钟' },
            h('input', { id: 'cdm-growth-window', type: 'number', min: 5, max: 1440, step: 1, disabled: !form.growthAlertsEnabled, value: form.growthWindowMin, onChange: event => change('growthWindowMin', event.target.value) }))),
        error ? h('div', { className: 'cdm-form-message cdm-form-error', role: 'alert' }, error) : null,
        message ? h('div', { className: 'cdm-form-message cdm-form-success', role: 'status' }, message) : null,
        h('div', { className: 'cdm-settings-actions' },
          h('button', { type: 'submit', className: 'cdm-btn cdm-btn-primary cdm-btn-small', disabled: saving || !dirty }, saving ? '正在保存…' : '保存目录预警设置'),
          dirty ? h('button', { type: 'button', className: 'cdm-btn cdm-btn-small', onClick: () => { setForm(saved); setError(''); setMessage('') } }, '放弃更改') : null))
    }

    function StorageView({ revision, onOpenGuide }) {
      const storage = useStorage(revision)
      const { data, setData, loading, error } = storage
      const [mode, setMode] = useState('quick')
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      const [compareFrom, setCompareFrom] = useState('')
      const [compareTo, setCompareTo] = useState('')
      const [comparison, setComparison] = useState(null)
      const [compareBusy, setCompareBusy] = useState(false)
      const [compareError, setCompareError] = useState('')
      const scans = data?.scans || []
      useEffect(() => {
        if (!scans.length) return
        const ids = new Set(scans.map(s => s.id))
        if (!compareTo || !ids.has(compareTo)) setCompareTo(scans[0].id)
        if (!compareFrom || !ids.has(compareFrom)) setCompareFrom((scans[1] || scans[0]).id)
      }, [data?.scans])
      async function startScan() {
        if (busy) return
        setBusy(true); setNotice(''); setCompareError('')
        try {
          const result = await apiRequest('scan/start', { method: 'POST', body: { mode } })
          setData(prev => prev ? { ...prev, scan: result } : prev)
        } catch (err) { setNotice(err.message) }
        finally { setBusy(false) }
      }
      async function cancelScan() {
        try {
          const result = await apiRequest('scan/cancel', { method: 'POST', body: {} })
          setData(prev => prev ? { ...prev, scan: result } : prev)
        } catch (err) { setNotice(err.message) }
      }
      async function compare() {
        if (!compareFrom || !compareTo || compareFrom === compareTo) { setCompareError('请选择两个不同的扫描快照。'); return }
        setCompareBusy(true); setCompareError(''); setComparison(null)
        try {
          const result = await apiRequest(`scan/compare?from=${encodeURIComponent(compareFrom)}&to=${encodeURIComponent(compareTo)}`)
          setComparison(result)
        } catch (err) { setCompareError(err.message) }
        finally { setCompareBusy(false) }
      }
      if (loading && !data) return h(Loading, { label: '正在读取上次空间体检快照…' })
      if (error && !data) return h(ErrorBox, { message: error, onRetry: storage.retry })
      if (!data) return h(Loading, {})
      if (!data.supported) return h(Empty, { title: '空间体检查询仅在 Windows 上可用', children: `当前平台：${data.platform || '未知'}。` })
      const latest = data.latest
      const scan = data.scan || {}
      const totals = latest?.totals
      const running = scan.status === 'running'
      return h(React.Fragment, null,
        error ? h('div', { className: 'cdm-inline-error', role: 'alert' }, `刷新失败：${error}。正在显示上一次数据。`) : null,
        h('section', { className: 'cdm-card cdm-callout cdm-callout-soft' },
          h('span', { className: 'cdm-callout-icon' }, h(SmallIcon, { name: 'shield' })),
          h('div', null,
            h('strong', null, '空间体检看的是占用，不是每分钟写入量'),
            h('p', null, '扫描只读目录项和大小，不打开文件内容、不跟随符号链接或目录联接，也不会删除或移动任何文件。快速体检覆盖常见大户目录；深度体检遍历整个 C 盘，耗时更长，但适合核对完整占用。'))),
        h('section', { className: 'cdm-card cdm-scan-actions' },
          h('div', { className: 'cdm-scan-mode' },
            h('strong', null, '选择体检范围'),
            h('label', { className: 'cdm-check' }, h('input', { type: 'radio', name: 'cdm-scan-mode', checked: mode === 'quick', disabled: running, onChange: () => setMode('quick') }), h('span', null, '快速体检（常见大目录）')),
            h('label', { className: 'cdm-check' }, h('input', { type: 'radio', name: 'cdm-scan-mode', checked: mode === 'deep', disabled: running, onChange: () => setMode('deep') }), h('span', null, '深度体检（整个 C 盘，可能较久）'))),
          h('button', { type: 'button', className: 'cdm-btn cdm-btn-primary', disabled: running || busy, onClick: startScan }, running ? '体检进行中…' : (latest ? '开始新的体检' : '开始第一次体检')),
          h('span', { className: 'cdm-muted' }, '最多保留 30 份且不超过 90 天；可随时取消。')),
        notice ? h('div', { className: 'cdm-form-message cdm-form-error', role: 'alert' }, notice) : null,
        h(ScanProgress, { scan, onCancel: cancelScan }),
        (scan.status === 'failed' && scan.error) ? h('div', { className: 'cdm-inline-error', role: 'alert' }, `上次体检失败：${scan.error}`) : null,
        (scan.status === 'cancelled') ? h('div', { className: 'cdm-inline-note' }, h(SmallIcon, { name: 'info' }), h('span', null, '上次体检已取消，没有保存不完整的快照。')) : null,
        !latest && !running ? h(Empty, { title: '还没有空间体检快照', children: '点击上面的按钮建立第一份快照。之后再次体检，就能对比两次之间哪些目录在变大。' }) : null,
        latest ? h(React.Fragment, null,
          h('div', { className: 'cdm-inline-meta' },
            h('span', null, `最近快照：${formatDateTime(latest.finishedAt, true)}`),
            h('span', null, latest.mode === 'deep' ? '深度体检' : '快速体检'),
            h('span', null, `耗时 ${Math.max(0, latest.durationMs || 0) / 1000 < 60 ? (Math.max(0, latest.durationMs || 0) / 1000).toFixed(1) + ' 秒' : Math.round((latest.durationMs || 0) / 60000) + ' 分钟'}`),
            h('span', null, `清晰度：${latest.roots?.length ? latest.roots.length : 0} 个扫描起点`)),
          h('div', { className: 'cdm-stat-grid cdm-advisor-stats' },
            h('div', { className: 'cdm-stat' }, h('span', { className: 'cdm-stat-label' }, '已统计的分配空间'), h('strong', { className: 'cdm-stat-value' }, formatBytes(totals.allocatedBytes)), h('small', null, '快速体检只代表开始扫描的范围')),
            h('div', { className: 'cdm-stat' }, h('span', { className: 'cdm-stat-label' }, '逻辑大小'), h('strong', { className: 'cdm-stat-value' }, formatBytes(totals.logicalBytes)), h('small', null, '所有文件大小之和')),
            h('div', { className: 'cdm-stat' }, h('span', { className: 'cdm-stat-label' }, '文件 / 目录'), h('strong', { className: 'cdm-stat-value' }, `${Number(totals.fileCount || 0).toLocaleString()} / ${Number(totals.dirCount || 0).toLocaleString()}`), h('small', null, totals.estimatedFiles ? `${Number(totals.estimatedFiles).toLocaleString()} 个为估算` : '来自实际文件元数据')),
            h('div', { className: 'cdm-stat' }, h('span', { className: 'cdm-stat-label' }, '未计入 / 跳过的条目'), h('strong', { className: 'cdm-stat-value' }, `${Number(totals.inaccessibleCount || 0).toLocaleString()} / ${Number(totals.skippedLinks || 0).toLocaleString()}`), h('small', null, '无权限、重解析点与符号链接不会被强行读取'))),
          h('section', { className: 'cdm-card cdm-section' },
            h('div', { className: 'cdm-section-head' }, h('div', null,
              h('h2', null, '目录占用前列'),
              h('p', null, '同名目录按实际大小排序；快速体检只扫描常见位置，因此不是完整的全盘排行榜。')),
              h('span', { className: 'cdm-muted' }, `前 ${Math.min(15, latest.topDirs?.length || 0)} 项`)),
            latest.topDirs?.length ? h('div', { className: 'cdm-table-wrap' }, h('table', { className: 'cdm-table' },
              h('thead', null, h('tr', null, h('th', null, '目录'), h('th', null, '分配空间'), h('th', null, '文件数'))),
              h('tbody', null, latest.topDirs.slice(0, 15).map(dir => h('tr', { key: dir.path },
                h('td', null, h('div', { className: 'cdm-source-path', title: dir.path }, dir.path)),
                h('td', null, h('strong', null, formatBytes(dir.allocatedBytes))),
                h('td', null, Number(dir.fileCount).toLocaleString()))))))
              : h('p', { className: 'cdm-muted' }, '这份快照没有可显示的目录统计。')),
          h('details', { className: 'cdm-card cdm-details' },
            h('summary', null, `大文件 · ${latest.topFiles?.length || 0} 个`),
            latest.topFiles?.length ? h('div', { className: 'cdm-table-wrap' }, h('table', { className: 'cdm-table' },
              h('thead', null, h('tr', null, h('th', null, '文件'), h('th', null, '分配空间'), h('th', null, '修改时间'))),
              h('tbody', null, latest.topFiles.slice(0, 30).map(file => h('tr', { key: file.path },
                h('td', null, h('div', { className: 'cdm-source-path', title: file.path }, file.path)),
                h('td', null, h('strong', null, formatBytes(file.allocatedBytes))),
                h('td', null, file.mtime ? formatDateTime(file.mtime) : '—'))))))
              : h('p', { className: 'cdm-muted' }, '没有大文件记录。')),
          h('section', { className: 'cdm-card cdm-section' },
            h('div', { className: 'cdm-section-head' }, h('div', null,
              h('h2', null, '清理与迁移线索'),
              h('p', null, '按路径和安装目录推断，不是对内容的识别。先看说明，再按指南确认；插件不会替你清理或移动。'))),
            latest.findings?.length ? h('div', { className: 'cdm-finding-list' }, latest.findings.slice(0, 24).map(item => h('article', { className: 'cdm-finding', key: item.id },
              h('div', { className: 'cdm-finding-main' },
                h('div', { className: 'cdm-finding-title' },
                  h('strong', null, item.path),
                  h('div', { className: 'cdm-badge-row' },
                    h(Badge, { tone: item.disposition === 'do_not_move' ? 'danger' : item.disposition === 'cleanup' || item.disposition === 'migrate' ? 'ok' : 'neutral' }, DISPOSITION_LABELS[item.disposition] || item.disposition),
                    h(Badge, { tone: 'neutral' }, KIND_LABELS[item.kind] || item.kind),
                    item.appName ? h(Badge, { tone: 'info' }, item.appName) : null)),
                h('p', null, item.reason),
                h('small', null, `${formatBytes(item.allocatedBytes)} · ${Number(item.fileCount).toLocaleString()} 个文件${item.confidence === 'confirmed' ? ' · 规则明确' : item.confidence === 'likely' ? ' · 可能' : ' · 待确认'}`)),
              item.guideId ? h('button', { type: 'button', className: 'cdm-btn cdm-btn-small', onClick: () => onOpenGuide(item.guideId) }, '查看指南') : null)))
              : h('p', { className: 'cdm-muted' }, '这份快照没有可识别的清理或迁移线索。')),
          h('section', { className: 'cdm-card cdm-section' },
            h('div', { className: 'cdm-section-head' }, h('div', null,
              h('h2', null, '对比两次体检'),
              h('p', null, '只对两次都进入前列的同一路径精确求差；仅出现一次的条目不把另一份当作 0。'))),
            scans.length < 2 ? h('p', { className: 'cdm-muted' }, '至少完成两次体检后可以比较。') : h(React.Fragment, null,
              h('div', { className: 'cdm-compare-controls' },
                h('label', { className: 'cdm-field' }, h('span', { className: 'cdm-field-label' }, '较早快照'),
                  h('select', { className: 'cdm-select', value: compareFrom, onChange: e => { setCompareFrom(e.target.value); setComparison(null) } }, scans.map(s => h('option', { key: s.id, value: s.id }, `${formatDateTime(s.finishedAt)} · ${s.mode === 'deep' ? '深度' : '快速'}`)))),
                h('span', { className: 'cdm-compare-arrow', 'aria-hidden': 'true' }, '→'),
                h('label', { className: 'cdm-field' }, h('span', { className: 'cdm-field-label' }, '较新快照'),
                  h('select', { className: 'cdm-select', value: compareTo, onChange: e => { setCompareTo(e.target.value); setComparison(null) } }, scans.map(s => h('option', { key: s.id, value: s.id }, `${formatDateTime(s.finishedAt)} · ${s.mode === 'deep' ? '深度' : '快速'}`)))),
                h('button', { type: 'button', className: 'cdm-btn cdm-btn-primary', disabled: compareBusy || compareFrom === compareTo, onClick: compare }, compareBusy ? '正在比较…' : '开始比较')),
              compareError ? h('div', { className: 'cdm-form-message cdm-form-error', role: 'alert' }, compareError) : null,
              comparison ? h('div', { className: 'cdm-compare-result' },
                h('div', { className: 'cdm-stat-grid cdm-advisor-stats' },
                  h('div', { className: 'cdm-stat' }, h('span', { className: 'cdm-stat-label' }, '分配空间变化'), h('strong', { className: `cdm-stat-value ${comparison.totals.allocatedBytes > 0 ? 'is-up' : ''}` }, signedBytes(comparison.totals.allocatedBytes))),
                  h('div', { className: 'cdm-stat' }, h('span', { className: 'cdm-stat-label' }, '逻辑大小变化'), h('strong', { className: 'cdm-stat-value' }, signedBytes(comparison.totals.logicalBytes))),
                  h('div', { className: 'cdm-stat' }, h('span', { className: 'cdm-stat-label' }, '文件数变化'), h('strong', { className: 'cdm-stat-value' }, `${comparison.totals.fileCount > 0 ? '+' : ''}${Number(comparison.totals.fileCount).toLocaleString()}`)),
                  h('div', { className: 'cdm-stat' }, h('span', { className: 'cdm-stat-label' }, '仅出现在一份快照'), h('strong', { className: 'cdm-stat-value' }, `${(comparison.dirs.onlyFrom?.length || 0) + (comparison.dirs.onlyTo?.length || 0)} 个目录`))),
                h('p', { className: 'cdm-muted' }, comparison.note),
                h('h3', null, '目录大小变化'), comparison.dirs.changes?.length ? h('div', { className: 'cdm-table-wrap' }, h('table', { className: 'cdm-table' },
                  h('thead', null, h('tr', null, h('th', null, '目录'), h('th', null, '较早'), h('th', null, '较新'), h('th', null, '变化'))),
                  h('tbody', null, comparison.dirs.changes.slice(0, 20).map(row => h('tr', { key: row.path },
                    h('td', null, h('div', { className: 'cdm-source-path', title: row.path }, row.path)),
                    h('td', null, formatBytes(row.fromBytes)), h('td', null, formatBytes(row.toBytes)),
                    h('td', { className: row.deltaBytes > 0 ? 'cdm-up' : 'cdm-down' }, signedBytes(row.deltaBytes))))))) : h('p', { className: 'cdm-muted' }, '前列目录中没有共同路径的大小变化。'),
                h('h3', null, '大文件变化'), comparison.files.changes?.length ? h('div', { className: 'cdm-table-wrap' }, h('table', { className: 'cdm-table' },
                  h('thead', null, h('tr', null, h('th', null, '文件'), h('th', null, '变化'))),
                  h('tbody', null, comparison.files.changes.slice(0, 15).map(row => h('tr', { key: row.path },
                    h('td', null, h('div', { className: 'cdm-source-path', title: row.path }, row.path)),
                    h('td', { className: row.deltaBytes > 0 ? 'cdm-up' : 'cdm-down' }, signedBytes(row.deltaBytes))))))) : null,
                (comparison.dirs.onlyTo?.length || comparison.dirs.onlyFrom?.length) ? h('div', { className: 'cdm-inline-note' }, h(SmallIcon, { name: 'info' }), h('span', null, `仅在新快照出现 ${comparison.dirs.onlyTo?.length || 0} 个前列目录，仅在旧快照出现 ${comparison.dirs.onlyFrom?.length || 0} 个。它们未计入上面的精确差值。`)) : null) : null)))
        : null)
    }

    function AppsView({ revision, onOpenGuide }) {
      const storage = useStorage(revision)
      const { data, setData, loading, error } = storage
      const [mode, setMode] = useState('quick')
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      async function startScan() {
        if (busy) return
        setBusy(true); setNotice('')
        try {
          const result = await apiRequest('scan/start', { method: 'POST', body: { mode } })
          setData(prev => prev ? { ...prev, scan: result } : prev)
        } catch (err) { setNotice(err.message) }
        finally { setBusy(false) }
      }
      async function cancelScan() {
        try {
          const result = await apiRequest('scan/cancel', { method: 'POST', body: {} })
          setData(prev => prev ? { ...prev, scan: result } : prev)
        } catch (err) { setNotice(err.message) }
      }
      if (loading && !data) return h(Loading, { label: '正在读取软件归属…' })
      if (error && !data) return h(ErrorBox, { message: error, onRetry: storage.retry })
      if (!data) return h(Loading, {})
      if (!data.supported) return h(Empty, { title: '软件归属仅在 Windows 上可用', children: `当前平台：${data.platform || '未知'}。` })
      const latest = data.latest
      const scan = data.scan || {}
      const running = scan.status === 'running'
      const apps = latest?.apps || []
      const findings = latest?.findings || []
      const knownBytes = apps.reduce((sum, app) => sum + Number(app.allocatedBytes || 0), 0)
      const otherBytes = latest ? Math.max(0, Number(latest.totals.allocatedBytes || 0) - knownBytes) : 0
      const order = { cleanup: 0, migrate: 1, conditional: 2, unknown: 3, do_not_move: 4 }
      const rankedFindings = findings.slice().sort((a, b) => (order[a.disposition] ?? 9) - (order[b.disposition] ?? 9) || Number(b.allocatedBytes) - Number(a.allocatedBytes))
      return h(React.Fragment, null,
        error ? h('div', { className: 'cdm-inline-error', role: 'alert' }, `刷新失败：${error}。正在显示上一次数据。`) : null,
        h('section', { className: 'cdm-card cdm-callout cdm-callout-soft' },
          h('span', { className: 'cdm-callout-icon' }, h(SmallIcon, { name: 'info' })),
          h('div', null,
            h('strong', null, '软件归属是线索，不是精确的“谁在写”'),
            h('p', null, '这里按文件所在路径和安装目录规则，把占用归到软件或安装目录。共享组件、用户数据、缓存和系统文件未必能归到某个应用；它也不代表实时写入速度。判断“谁在写”请结合“写入线索”和前后快照差值。'))),
        h('section', { className: 'cdm-card cdm-scan-actions' },
          h('div', { className: 'cdm-scan-mode' }, h('strong', null, '归属依据最近一次空间体检'),
            h('span', { className: 'cdm-muted' }, latest ? `快照：${formatDateTime(latest.finishedAt, true)} · ${latest.mode === 'deep' ? '深度' : '快速'}` : '还没有体检快照')),
          h('label', { className: 'cdm-check' }, h('input', { type: 'checkbox', checked: mode === 'deep', disabled: running, onChange: e => setMode(e.target.checked ? 'deep' : 'quick') }), h('span', null, '深度体检整个 C 盘')),
          h('button', { type: 'button', className: 'cdm-btn cdm-btn-primary', disabled: running || busy, onClick: startScan }, running ? '体检进行中…' : '重新体检')),
        notice ? h('div', { className: 'cdm-form-message cdm-form-error', role: 'alert' }, notice) : null,
        h(ScanProgress, { scan, onCancel: cancelScan }),
        !latest && !running ? h(Empty, { title: '还没有可用于归属的体检快照', children: '先完成一次空间体检，再回来查看软件占用和清理线索。' }) : null,
        latest ? h(React.Fragment, null,
          h('div', { className: 'cdm-stat-grid cdm-advisor-stats' },
            h('div', { className: 'cdm-stat' }, h('span', { className: 'cdm-stat-label' }, '已识别软件'), h('strong', { className: 'cdm-stat-value' }, `${apps.length} 个`), h('small', null, '依据安装目录与路径规则')),
            h('div', { className: 'cdm-stat' }, h('span', { className: 'cdm-stat-label' }, '可归属到软件的占用'), h('strong', { className: 'cdm-stat-value' }, formatBytes(knownBytes)), h('small', null, `占已扫描 ${latest.totals.allocatedBytes ? formatPercent(knownBytes / Number(latest.totals.allocatedBytes) * 100) : '—'}`)),
            h('div', { className: 'cdm-stat' }, h('span', { className: 'cdm-stat-label' }, '其余已扫描占用'), h('strong', { className: 'cdm-stat-value' }, formatBytes(otherBytes)), h('small', null, '可能是用户数据、共享组件、系统或归属不明')),
            h('div', { className: 'cdm-stat' }, h('span', { className: 'cdm-stat-label' }, '清理 / 迁移线索'), h('strong', { className: 'cdm-stat-value' }, `${rankedFindings.filter(f => f.disposition === 'cleanup' || f.disposition === 'migrate').length} 条`), h('small', null, '只是候选，仍需按指南确认'))),
          h('section', { className: 'cdm-card cdm-section' },
            h('div', { className: 'cdm-section-head' }, h('div', null,
              h('h2', null, '软件占用排行'),
              h('p', null, '点开一个软件可查看它被识别到的目录、文件数和归属置信度。' + (apps.length > 25 ? '这里显示占用最高的 25 个。' : ''))),
              h('span', { className: 'cdm-muted' }, `已识别 ${apps.length} 个`)),
            apps.length ? h('div', { className: 'cdm-app-list' }, apps.slice(0, 25).map((app, index) => h('details', { className: 'cdm-app-row', key: app.id },
              h('summary', null,
                h('span', { className: 'cdm-app-rank' }, index + 1),
                h('span', { className: 'cdm-app-title' }, h('strong', null, app.name || '未知应用'), h('small', null, `${app.publisher || '发行者未知'}${app.version ? ' · ' + app.version : ''}`)),
                h('span', { className: 'cdm-app-size' }, h('strong', null, formatBytes(app.allocatedBytes)), h('small', null, `${Number(app.fileCount || 0).toLocaleString()} 个文件`)),
                h(Badge, { tone: app.confidence === 'confirmed' ? 'ok' : 'neutral' }, app.confidence === 'confirmed' ? '归属明确' : app.confidence === 'likely' ? '很可能' : '待确认')),
              h('div', { className: 'cdm-app-body' }, (app.components || []).map(component => h('div', { className: 'cdm-component-row', key: component.path + component.kind + component.disposition },
                h('div', null,
                  h('div', { className: 'cdm-component-path' }, component.path),
                  h('div', { className: 'cdm-badge-row' }, h(Badge, { tone: 'neutral' }, KIND_LABELS[component.kind] || component.kind), h(Badge, { tone: component.disposition === 'do_not_move' ? 'danger' : 'info' }, DISPOSITION_LABELS[component.disposition] || component.disposition)),
                  h('small', null, `${formatBytes(component.allocatedBytes)} · ${Number(component.fileCount || 0).toLocaleString()} 个文件`)),
                component.guideId ? h('button', { type: 'button', className: 'cdm-btn cdm-btn-small', onClick: () => onOpenGuide(component.guideId) }, '查看指南') : null)))))) : h('p', { className: 'cdm-muted' }, '这次体检没有识别出可归属的软件。')),
          h('section', { className: 'cdm-card cdm-section' },
            h('div', { className: 'cdm-section-head' }, h('div', null,
              h('h2', null, '清理与迁移线索'),
              h('p', null, '“可以清理/可以迁移”也只表示路径类别合适。程序本体、系统文件和个人数据都标成需要确认或不要直接移动。'))),
            rankedFindings.length ? h('div', { className: 'cdm-finding-list' }, rankedFindings.slice(0, 20).map(item => h('article', { className: 'cdm-finding', key: item.id },
              h('div', { className: 'cdm-finding-main' },
                h('div', { className: 'cdm-finding-title' }, h('strong', null, item.path),
                  h('div', { className: 'cdm-badge-row' },
                    h(Badge, { tone: item.disposition === 'do_not_move' ? 'danger' : item.disposition === 'cleanup' || item.disposition === 'migrate' ? 'ok' : 'neutral' }, DISPOSITION_LABELS[item.disposition] || item.disposition),
                    h(Badge, { tone: 'neutral' }, KIND_LABELS[item.kind] || item.kind),
                    item.appName ? h(Badge, { tone: 'info' }, item.appName) : null)),
                h('p', null, item.reason),
                h('small', null, `${formatBytes(item.allocatedBytes)} · ${Number(item.fileCount || 0).toLocaleString()} 个文件`)),
              item.guideId ? h('button', { type: 'button', className: 'cdm-btn cdm-btn-small', onClick: () => onOpenGuide(item.guideId) }, '查看指南') : null))) : h('p', { className: 'cdm-muted' }, '没有可显示的清理或迁移线索。')))
        : null)
    }

    function GuideView({ guideId: selected, onSelect }) {
      const [guide, setGuide] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState('')
      const [retry, setRetry] = useState(0)
      useEffect(() => {
        const controller = new AbortController()
        let alive = true
        setLoading(true); setError(''); setGuide(null)
        apiRequest(`guide?id=${encodeURIComponent(selected)}`, { signal: controller.signal }).then(result => {
          if (alive) { setGuide(result); setLoading(false) }
        }).catch(err => { if (alive && err.name !== 'AbortError') { setError(err.message); setLoading(false) } })
        return () => { alive = false; controller.abort() }
      }, [selected, retry])
      const risk = RISK_LABELS[guide?.risk] || ['未知风险', 'neutral']
      return h('div', { className: 'cdm-guide-layout' },
        h('nav', { className: 'cdm-guide-nav', 'aria-label': '迁移指南' },
          h('strong', null, '按对象找指南'),
          GUIDE_LIST.map(([id, label]) => h('button', { type: 'button', key: id, className: `cdm-guide-link${id === selected ? ' is-active' : ''}`, 'aria-current': id === selected ? 'page' : undefined, onClick: () => onSelect(id) }, label))),
        h('div', { className: 'cdm-guide-main' },
          h('section', { className: 'cdm-card cdm-callout cdm-callout-soft' },
            h('span', { className: 'cdm-callout-icon' }, h(SmallIcon, { name: 'shield' })),
            h('div', null, h('strong', null, '先备份，再按官方方法迁移'), h('p', null, '这里只提供步骤和检查清单，不会替你移动、清理或结束任何程序。涉及系统盘、虚拟磁盘和程序安装目录的操作，建议先确认厂商当前文档并准备好备份。'))),
          error ? h(ErrorBox, { message: error, onRetry: () => setRetry(v => v + 1) }) : null,
          loading ? h(Loading, { label: '正在读取指南…' }) : null,
          guide ? h('article', { className: 'cdm-card cdm-guide-article' },
            h('div', { className: 'cdm-guide-head' }, h('div', null, h('span', { className: 'cdm-eyebrow' }, '操作指南'), h('h2', null, guide.title), h('p', null, guide.summary)), h(Badge, { tone: risk[1] }, risk[0])),
            guide.appliesTo?.length ? h('div', { className: 'cdm-guide-section' }, h('h3', null, '适用于'), h('ul', null, guide.appliesTo.map((line, i) => h('li', { key: i }, line)))) : null,
            guide.prerequisites?.length ? h('div', { className: 'cdm-guide-section' }, h('h3', null, '开始前准备'), h('ul', null, guide.prerequisites.map((line, i) => h('li', { key: i }, line)))) : null,
            guide.steps?.length ? h('div', { className: 'cdm-guide-section' }, h('h3', null, '操作步骤'), h('ol', null, guide.steps.map((line, i) => h('li', { key: i }, line)))) : null,
            guide.verification?.length ? h('div', { className: 'cdm-guide-section cdm-guide-verify' }, h('h3', null, '完成后核对'), h('ul', null, guide.verification.map((line, i) => h('li', { key: i }, line)))) : null,
            guide.rollback?.length ? h('div', { className: 'cdm-guide-section' }, h('h3', null, '如果出现问题'), h('ul', null, guide.rollback.map((line, i) => h('li', { key: i }, line)))) : null,
            guide.reference?.url ? h('div', { className: 'cdm-guide-reference' }, h('a', { href: guide.reference.url, target: '_blank', rel: 'noopener noreferrer' }, `${guide.reference.label || '参考文档'} ↗`)) : null) : null))
    }

    function WatchSparkline({ samples }) {
      const values = samples.map(sample => Number(sample.allocatedBytes || 0))
      if (values.length < 2) return null
      const width = 320, height = 64, padX = 4, top = 8, bottom = 56
      const min = Math.min(...values), max = Math.max(...values)
      const span = max - min || 1
      const points = values.map((value, index) => {
        const x = padX + (width - padX * 2) * index / (values.length - 1)
        const y = top + (bottom - top) * (1 - (value - min) / span)
        return `${x.toFixed(1)},${y.toFixed(1)}`
      }).join(' ')
      const last = points.split(' ').at(-1).split(',')
      return h('div', { className: 'cdm-watch-chart' },
        h('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `目录大小样本趋势：最小 ${formatBytes(min)}，最大 ${formatBytes(max)}` },
          h('line', { x1: padX, y1: bottom, x2: width - padX, y2: bottom, className: 'cdm-watch-chart-base' }),
          h('polyline', { points, className: 'cdm-watch-chart-line' }),
          h('circle', { cx: last[0], cy: last[1], r: 3, className: 'cdm-watch-chart-dot' })),
        h('div', { className: 'cdm-watch-chart-caption' },
          h('span', null, `${formatDateTime(samples[0].t)} · ${formatBytes(values[0])}`),
          h('span', null, `${formatDateTime(samples.at(-1).t)} · ${formatBytes(values.at(-1))}`)))
    }

    function WatchView({ revision }) {
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState('')
      const [retry, setRetry] = useState(0)
      const [form, setForm] = useState({ path: '', label: '', intervalMin: '60' })
      const [adding, setAdding] = useState(false)
      const [editingId, setEditingId] = useState('')
      const [editForm, setEditForm] = useState({ label: '', intervalMin: '60' })
      const [busyId, setBusyId] = useState('')
      const [notice, setNotice] = useState(null)
      useEffect(() => {
        let alive = true
        const controller = new AbortController()
        async function load(initial) {
          try {
            const result = await apiRequest('watches', { signal: controller.signal })
            if (!alive) return
            setData(result); setLoading(false); setError('')
          } catch (err) {
            if (alive && err.name !== 'AbortError') { setError(err.message); setLoading(false) }
          }
        }
        load(true)
        const timer = setInterval(() => { if (document.visibilityState !== 'hidden') load(false) }, 15000)
        return () => { alive = false; clearInterval(timer); controller.abort() }
      }, [revision, retry])
      function replaceWatch(item) {
        setData(prev => prev ? { ...prev, items: prev.items.map(watch => watch.id === item.id ? item : watch) } : prev)
      }
      async function addWatch(event) {
        event.preventDefault()
        if (adding) return
        const path = form.path.trim()
        if (!path) { setNotice({ tone: 'error', text: '请填写要监控的文件夹路径，例如 C:\\ProgramData\\MyApp。' }); return }
        setAdding(true); setNotice(null)
        try {
          const created = await apiRequest('watches', { method: 'POST', body: { path, label: form.label.trim(), intervalMin: Number(form.intervalMin) } })
          setData(prev => prev ? { ...prev, items: prev.items.concat(created) } : prev)
          setForm({ path: '', label: '', intervalMin: form.intervalMin })
          setNotice({ tone: 'success', text: '已添加目录监控。首次检查会在稍后自动开始。' })
        } catch (err) { setNotice({ tone: 'error', text: err.message }) }
        finally { setAdding(false) }
      }
      async function updateWatch(watch, patch, success) {
        setBusyId(watch.id); setNotice(null)
        try {
          const updated = await apiRequest('watches/update', { method: 'POST', body: { id: watch.id, ...patch } })
          replaceWatch(updated); setNotice({ tone: 'success', text: success })
        } catch (err) { setNotice({ tone: 'error', text: err.message }) }
        finally { setBusyId('') }
      }
      async function removeWatch(watch) {
        if (!window.confirm(`移除对「${watch.label}」的目录监控？\n\n只会删除这个目录的监控设置和样本，不会删除目录或其中的文件。`)) return
        setBusyId(watch.id); setNotice(null)
        try {
          await apiRequest('watches/remove', { method: 'POST', body: { id: watch.id } })
          setData(prev => prev ? { ...prev, items: prev.items.filter(item => item.id !== watch.id) } : prev)
          if (editingId === watch.id) setEditingId('')
          setNotice({ tone: 'success', text: '已移除该目录的监控和样本。目录本身没有被改动。' })
        } catch (err) { setNotice({ tone: 'error', text: err.message }) }
        finally { setBusyId('') }
      }
      async function checkWatch(watch) {
        if (busyId) return
        setBusyId(watch.id); setNotice(null)
        try {
          const updated = await apiRequest('watches/check', { method: 'POST', body: { id: watch.id } })
          replaceWatch(updated)
          setNotice({ tone: updated.lastState === 'ok' ? 'success' : 'error', text: updated.lastState === 'ok' ? `已检查「${updated.label}」。` : `「${updated.label}」检查未成功：${updated.lastError || (WATCH_STATES[updated.lastState] || ['未知状态'])[0]}` })
        } catch (err) { setNotice({ tone: 'error', text: err.message }) }
        finally { setBusyId('') }
      }
      function beginEdit(watch) { setEditingId(watch.id); setEditForm({ label: watch.label, intervalMin: String(watch.intervalMin) }); setNotice(null) }
      async function saveEdit(watch) {
        if (!editForm.label.trim()) { setNotice({ tone: 'error', text: '名称不能为空。' }); return }
        setBusyId(watch.id)
        try {
          const updated = await apiRequest('watches/update', { method: 'POST', body: { id: watch.id, label: editForm.label.trim(), intervalMin: Number(editForm.intervalMin) } })
          replaceWatch(updated); setEditingId(''); setNotice({ tone: 'success', text: '目录监控设置已更新。' })
        } catch (err) { setNotice({ tone: 'error', text: err.message }) }
        finally { setBusyId('') }
      }
      if (loading && !data) return h(Loading, { label: '正在读取目录监控…' })
      if (error && !data) return h(ErrorBox, { message: error, onRetry: () => setRetry(v => v + 1) })
      if (!data) return h(Loading, {})
      const watches = data.items || []
      return h(React.Fragment, null,
        error ? h('div', { className: 'cdm-inline-error', role: 'alert' }, `刷新失败：${error}。正在显示上一次数据。`) : null,
        h('section', { className: 'cdm-card cdm-callout cdm-callout-soft' },
          h('span', { className: 'cdm-callout-icon' }, h(SmallIcon, { name: 'clock' })),
          h('div', null,
            h('strong', null, '只盯你选定的文件夹，记录它自己有没有变大'),
            h('p', null, `最多 ${watches.length >= 10 ? '10' : '10'} 个目录。每次检查只统计该目录内的分配空间和文件数，不读取文件内容、不跟随符号链接，也不会改动目录。样本保留在原来的数据里，移除监控才会删除对应样本。`))),
        !data.supported ? h(Empty, { title: '目录监控仅在 Windows 上可用' }) : h(React.Fragment, null,
          notice ? h('div', { className: `cdm-form-message ${notice.tone === 'error' ? 'cdm-form-error' : 'cdm-form-success'}`, role: 'status' }, notice.text) : null,
          h('form', { className: 'cdm-card cdm-watch-form', onSubmit: addWatch },
            h('div', { className: 'cdm-section-head' }, h('div', null, h('h2', null, '添加目录监控'), h('p', null, '填写一个本机 C 盘上的真实文件夹。路径无效或不可读时会保留错误信息，不会删除已有样本。'))),
            h('div', { className: 'cdm-watch-fields' },
              h('label', { className: 'cdm-field cdm-watch-path-field', htmlFor: 'cdm-watch-path' }, h('span', { className: 'cdm-field-label' }, '文件夹路径'), h('input', { id: 'cdm-watch-path', className: 'cdm-input', type: 'text', placeholder: 'C:\\ProgramData\\Example', value: form.path, spellCheck: false, autoComplete: 'off', onChange: e => setForm(prev => ({ ...prev, path: e.target.value })) })),
              h('label', { className: 'cdm-field', htmlFor: 'cdm-watch-label' }, h('span', { className: 'cdm-field-label' }, '显示名称（可选）'), h('input', { id: 'cdm-watch-label', className: 'cdm-input', type: 'text', placeholder: '例如：软件数据目录', maxLength: 160, value: form.label, onChange: e => setForm(prev => ({ ...prev, label: e.target.value })) })),
              h('label', { className: 'cdm-field', htmlFor: 'cdm-watch-interval' }, h('span', { className: 'cdm-field-label' }, '检查间隔'), h('select', { id: 'cdm-watch-interval', className: 'cdm-select', value: form.intervalMin, onChange: e => setForm(prev => ({ ...prev, intervalMin: e.target.value })) }, WATCH_INTERVALS.map(([value, label]) => h('option', { key: value, value }, label)))),
              h('button', { type: 'submit', className: 'cdm-btn cdm-btn-primary', disabled: adding || watches.length >= 10 }, adding ? '正在验证并添加…' : watches.length >= 10 ? '已达到 10 个上限' : '添加监控'))),
          watches.length === 0 ? h(Empty, { title: '还没有监控任何目录', children: '在上方添加最想弄清占用变化的文件夹。添加后可以先点一次“立即检查”建立基线，之后等下一次检查出现增长。' })
            : h('div', { className: 'cdm-watch-list' }, watches.map(watch => {
              const state = WATCH_STATES[watch.lastState] || [watch.lastState || '未知', 'neutral']
              const busy = busyId === watch.id
              const editing = editingId === watch.id
              const due = watch.enabled && watch.nextDueAt
                ? (watch.nextDueAt <= Date.now() ? '即将检查' : watch.nextDueAt - Date.now() < 60000 ? `${Math.ceil((watch.nextDueAt - Date.now()) / 1000)} 秒后` : watch.nextDueAt - Date.now() < 3600000 ? `${Math.ceil((watch.nextDueAt - Date.now()) / 60000)} 分钟后` : `${((watch.nextDueAt - Date.now()) / 3600000).toFixed(1)} 小时后`)
                : null
              const growth = watch.growth || {}
              return h('article', { className: 'cdm-card cdm-watch-card', key: watch.id },
                h('div', { className: 'cdm-watch-head' },
                  h('div', { className: 'cdm-watch-title' }, h('div', { className: 'cdm-watch-name' }, h('h3', null, watch.label), h(Badge, { tone: state[1], dot: true }, state[0]), h(Badge, { tone: 'neutral' }, (WATCH_INTERVALS.find(i => i[0] === watch.intervalMin) || [0, `${watch.intervalMin} 分钟`])[1])), h('div', { className: 'cdm-watch-path', title: watch.path }, watch.path)),
                  h('div', { className: 'cdm-watch-actions' },
                    h('button', { type: 'button', className: 'cdm-btn cdm-btn-small cdm-btn-primary', disabled: busy, onClick: () => checkWatch(watch) }, busy ? '正在检查…' : '立即检查'),
                    h('button', { type: 'button', className: 'cdm-btn cdm-btn-small', disabled: busy, onClick: () => updateWatch(watch, { enabled: !watch.enabled }, watch.enabled ? '已暂停这个目录的自动检查。' : '已恢复这个目录的自动检查。') }, watch.enabled ? '暂停' : '恢复'),
                    h('button', { type: 'button', className: 'cdm-btn cdm-btn-small', disabled: busy, onClick: () => editing ? setEditingId('') : beginEdit(watch) }, editing ? '收起' : '编辑'),
                    h('button', { type: 'button', className: 'cdm-btn cdm-btn-small cdm-btn-ghost', disabled: busy, onClick: () => removeWatch(watch) }, '移除'))),
                editing ? h('div', { className: 'cdm-watch-edit' },
                  h('label', { className: 'cdm-field', htmlFor: `cdm-edit-label-${watch.id}` }, h('span', { className: 'cdm-field-label' }, '显示名称'), h('input', { id: `cdm-edit-label-${watch.id}`, className: 'cdm-input', type: 'text', maxLength: 160, value: editForm.label, onChange: e => setEditForm(prev => ({ ...prev, label: e.target.value })) })),
                  h('label', { className: 'cdm-field', htmlFor: `cdm-edit-interval-${watch.id}` }, h('span', { className: 'cdm-field-label' }, '检查间隔'), h('select', { id: `cdm-edit-interval-${watch.id}`, className: 'cdm-select', value: editForm.intervalMin, onChange: e => setEditForm(prev => ({ ...prev, intervalMin: e.target.value })) }, WATCH_INTERVALS.map(([value, label]) => h('option', { key: value, value }, label)))),
                  h('button', { type: 'button', className: 'cdm-btn cdm-btn-primary cdm-btn-small', disabled: busy, onClick: () => saveEdit(watch) }, '保存修改')) : null,
                h('div', { className: 'cdm-watch-stats' },
                  h('div', null, h('span', null, '最近统计的分配空间'), h('strong', null, watch.lastBytes === null || watch.lastBytes === undefined ? '等待首次检查' : formatBytes(watch.lastBytes)), h('small', null, watch.lastSuccessAt ? `成功于 ${formatDateTime(watch.lastSuccessAt, true)}` : '尚未成功检查')),
                  h('div', null, h('span', null, '较上一次检查'), h('strong', { className: watch.lastDeltaBytes > 0 ? 'is-up' : watch.lastDeltaBytes < 0 ? 'is-down' : '' }, watch.lastDeltaBytes === null || watch.lastDeltaBytes === undefined ? '—' : signedBytes(watch.lastDeltaBytes)), h('small', null, watch.sampleCount ? `已保存 ${watch.sampleCount} 个样本` : '首次检查只建立基线')),
                  h('div', null, h('span', null, '自动检查'), h('strong', null, !watch.enabled ? '已暂停' : due || '即将检查'), h('small', null, watch.lastAttemptAt ? `上次尝试 ${formatDateTime(watch.lastAttemptAt, true)}` : '还没有检查记录'))),
                h('div', { className: `cdm-watch-growth${growth.complete && growth.deltaBytes >= growth.thresholdBytes ? ' is-alert' : ''}` },
                  h('span', { className: 'cdm-watch-growth-icon' }, h(SmallIcon, { name: 'trend' })),
                  h('div', null,
                    h('strong', null, growth.complete ? `观察窗口内净变化 ${signedBytes(growth.deltaBytes)}` : '增长证据还在积累'),
                    h('p', null, growth.complete ? `窗口 ${growth.windowMin} 分钟 · 提醒阈值 ${formatBytes(growth.thresholdBytes)}。这里只统计这个目录的分配空间变化。` : `需要两次间隔不超过允许范围、且时间差覆盖 ${growth.windowMin} 分钟的连续样本；当前有 ${watch.sampleCount || 0} 个样本。`))),
                watch.lastState !== 'ok' && watch.lastError ? h('div', { className: 'cdm-watch-error', role: 'alert' }, watch.lastError) : null,
                watch.samples?.length >= 2 ? h('div', { className: 'cdm-watch-history' }, h('div', { className: 'cdm-watch-history-label' }, '目录大小样本趋势'), h(WatchSparkline, { samples: watch.samples })) : null)
            })),
          h(AdvisorSettingsCard, {})))
    }

    function App() {
      const [tab, setTab] = useState('overview')
      const [guideId, setGuideId] = useState('user-folders')
      const [range, setRange] = useState('24h')
      const [overview, setOverview] = useState(null)
      const [overviewLoading, setOverviewLoading] = useState(true)
      const [overviewBusy, setOverviewBusy] = useState(false)
      const [overviewError, setOverviewError] = useState('')
      const [poll, setPoll] = useState(0)
      const [revision, setRevision] = useState(0)
      const [sampling, setSampling] = useState(false)
      const [notice, setNotice] = useState(null)
      const noticeTimer = useRef(null)

      useEffect(() => {
        const controller = new AbortController()
        let alive = true
        setOverviewError(''); setOverviewBusy(true)
        apiRequest(`overview?range=${range}`, { signal: controller.signal }).then(result => {
          if (!alive) return
          setOverview(result); setOverviewLoading(false); setOverviewBusy(false)
        }).catch(err => {
          if (!alive || err.name === 'AbortError') return
          setOverviewError(err.message); setOverviewLoading(false); setOverviewBusy(false)
        })
        return () => { alive = false; controller.abort() }
      }, [range, poll, revision])

      useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          setPoll(value => value + 1)
        }, REFRESH_MS)
        const onVisibility = () => { if (document.visibilityState === 'visible') setPoll(value => value + 1) }
        document.addEventListener('visibilitychange', onVisibility)
        return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisibility) }
      }, [])

      useEffect(() => {
        if (!notice) return undefined
        clearTimeout(noticeTimer.current)
        noticeTimer.current = setTimeout(() => setNotice(null), 7000)
        return () => clearTimeout(noticeTimer.current)
      }, [notice])

      function flash(tone, text) { setNotice({ tone, text }) }
      function refresh() {
        setRevision(value => value + 1)
        flash('info', '正在刷新数据…')
      }
      async function sampleNow() {
        if (sampling) return
        setSampling(true); setNotice(null)
        try {
          const result = await apiRequest('sample', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
          if (result.sampled) flash('success', `已记录新的 C 盘时间点（${formatClock(result.t)}）。`)
          else if (result.reason === 'debounced') flash('info', `刚刚已经采样过，请 ${Math.ceil((result.retryAfterMs || 1000) / 1000)} 秒后再试。`)
          else if (result.reason === 'busy') flash('info', '已有一次采样正在进行，稍后会自动刷新。')
          else if (result.reason === 'paused') flash('info', '自动采样已暂停。')
          else flash('warn', `本轮采样未完成：${result.error || result.reason || '未知原因'}`)
          setRevision(value => value + 1)
        } catch (err) { flash('warn', `立即采样失败：${err.message}`) }
        finally { setSampling(false) }
      }
      function onSavedPreferences(preferences) {
        setOverview(current => current ? { ...current, preferences } : current)
        setRevision(value => value + 1)
      }
      function openGuide(id) {
        if (id) setGuideId(id)
        setTab('guide')
      }

      const health = overview?.health
      const state = healthInfo(health)
      const activeCount = health?.activeAlertCount || 0
      const latest = overview?.latest
      const showRanges = tab === 'overview' || tab === 'sources'

      if (!overview && overviewLoading) {
        return h('div', { className: 'cdm-root' }, h('div', { className: 'cdm-shell' },
          h('div', { className: 'cdm-boot' }, h('span', { className: 'cdm-boot-icon' }, h(DriveIcon, { size: 32 })),
            h('h1', null, PRODUCT_NAME), h(Loading, { label: '正在连接本机监视器并读取容量…' }))))
      }
      if (!overview && overviewError) {
        return h('div', { className: 'cdm-root' }, h('div', { className: 'cdm-shell' },
          h('div', { className: 'cdm-boot' }, h('span', { className: 'cdm-boot-icon' }, h(DriveIcon, { size: 32 })),
            h('h1', null, PRODUCT_NAME),
            h(ErrorBox, { message: overviewError, onRetry: () => { setOverviewLoading(true); setRevision(value => value + 1) } }),
            h('p', { className: 'cdm-boot-hint' }, '如果插件刚安装，请确认它已启用；首次启动时需要一点时间建立数据存储。'))))
      }
      if (!overview) return h('div', { className: 'cdm-root' }, h('div', { className: 'cdm-shell' }, h(Loading, {})))

      return h('div', { className: 'cdm-root' },
        h('div', { className: 'cdm-shell' },
          h('header', { className: 'cdm-header' },
            h('div', { className: 'cdm-brand' },
              h('span', { className: 'cdm-brand-icon' }, h(DriveIcon, { size: 24 })),
              h('div', null,
                h('h1', null, PRODUCT_NAME),
                h('p', null, '看清容量变化，找到占空间的目录与软件，别等磁盘爆满才发现。'))),
            h('div', { className: 'cdm-head-actions' },
              h('div', { className: 'cdm-status', title: health?.lastError?.message || health?.initError || '数据来自本机采样' },
                h(Badge, { tone: state.tone, dot: true }, state.label),
                h('span', { className: 'cdm-status-time' }, overviewBusy ? '同步中…' : latest ? `记录于 ${formatRelative(latest.t)}` : '等待首次记录')),
              h('button', { type: 'button', className: 'cdm-btn', onClick: refresh, disabled: overviewBusy, title: '立即从本机服务刷新数据' }, '刷新'),
              h('button', { type: 'button', className: 'cdm-btn cdm-btn-primary', onClick: sampleNow, disabled: sampling },
                h('span', { className: sampling ? 'cdm-btn-spinner' : 'cdm-btn-plus', 'aria-hidden': 'true' }),
                sampling ? '正在采样…' : '立即采样'))),
          overviewError ? h('div', { className: 'cdm-stale-warning', role: 'alert' },
            h('span', null, `刷新失败：${overviewError}。当前显示的是上一次成功读取的数据。`),
            h('button', { type: 'button', className: 'cdm-link-btn', onClick: refresh }, '重试')) : null,
          notice ? h('div', { className: `cdm-notice cdm-notice-${notice.tone}`, role: 'status', 'aria-live': 'polite' },
            h('span', null, notice.text),
            h('button', { type: 'button', className: 'cdm-notice-close', 'aria-label': '关闭提示', onClick: () => setNotice(null) }, '×')) : null,
          h('div', { className: 'cdm-tabbar' },
            h('nav', { className: 'cdm-tabs', role: 'tablist', 'aria-label': `${PRODUCT_NAME}页面` },
              TABS.map(([id, label]) => h('button', {
                key: id, type: 'button', role: 'tab', 'aria-selected': tab === id,
                className: `cdm-tab${tab === id ? ' is-active' : ''}`, onClick: () => setTab(id),
              }, label, id === 'alerts' && activeCount ? h('span', { className: 'cdm-tab-count' }, activeCount) : null))),
            showRanges ? h(RangePicker, { range, onChange: setRange }) : null),
          tab === 'overview' ? h(Overview, { data: overview, onNavigate: setTab }) : null,
          tab === 'storage' ? h(StorageView, { revision, onOpenGuide: openGuide }) : null,
          tab === 'apps' ? h(AppsView, { revision, onOpenGuide: openGuide }) : null,
          tab === 'watch' ? h(WatchView, { revision }) : null,
          tab === 'guide' ? h(GuideView, { guideId, onSelect: setGuideId }) : null,
          tab === 'sources' ? h(SourcesTab, { range, revision, preferences: overview.preferences }) : null,
          tab === 'history' ? h(HistoryPanel, { revision }) : null,
          tab === 'alerts' ? h(AlertsPanel, { revision }) : null,
          tab === 'settings' ? h(React.Fragment, null,
            h(SettingsPanel, { onSaved: onSavedPreferences }),
            h(AdvisorSettingsCard, {})) : null,
          h('footer', { className: 'cdm-footer' },
            h('span', null, `数据由本机 DSH 插件保存 · 容量记录保留 ${overview.preferences.retentionDays} 天 · 进程线索最多保留 7 天 · 体检快照最多 30 份或 90 天`),
            h('span', null, '不会上传到网络；不会自动删除文件或结束进程。'))))
    }

    // Sources needs its own authenticated request and the saved preferences.
    function SourcesTab({ range, revision, preferences }) {
      const [sources, setSources] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState('')
      const [retry, setRetry] = useState(0)
      useEffect(() => {
        const controller = new AbortController()
        let alive = true
        setError(''); setLoading(true)
        apiRequest(`sources?range=${range}`, { signal: controller.signal }).then(result => {
          if (alive) { setSources(result); setLoading(false) }
        }).catch(err => {
          if (alive && err.name !== 'AbortError') { setError(err.message); setLoading(false) }
        })
        return () => { alive = false; controller.abort() }
      }, [range, revision, retry])
      if (error && !sources) return h(ErrorBox, { message: error, onRetry: () => setRetry(value => value + 1) })
      if (loading && !sources) return h(Loading, { label: '正在汇总进程写入线索…' })
      return h(React.Fragment, null,
        error ? h('div', { className: 'cdm-inline-error', role: 'alert' }, `刷新失败：${error}。正在显示上一次数据。`) : null,
        sources ? h(Sources, { sources, preferences }) : null)
    }

    const CSS = `
.cdm-root{box-sizing:border-box;min-height:100%;height:100%;overflow-y:auto;padding:24px clamp(14px,2.8vw,34px) 34px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#18202b);font-family:var(--dsh-font-family,ui-sans-serif,system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif);font-size:14px;line-height:1.5;text-align:left;--cdm-card:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1,#f7f8fa));--cdm-text:var(--dsw-alias-label-primary,#18202b);--cdm-text2:var(--dsw-alias-label-secondary,#526071);--cdm-text3:var(--dsw-alias-label-tertiary,#7c8796);--cdm-border:var(--dsw-alias-border-l2,#e0e5eb);--cdm-border-soft:var(--dsw-alias-border-l1,#edf0f3);--cdm-brand:var(--dsw-alias-brand-primary,#3f70f4);--cdm-brand-strong:var(--dsw-alias-state-business-primary,#2f5fe0);--cdm-warn:var(--dsw-alias-state-warn-primary,#c47608);--cdm-danger:var(--dsw-alias-state-error-primary,#d54848);--cdm-ok:var(--dsw-alias-state-success-primary,#168b6b);--cdm-muted-bg:var(--dsw-alias-bg-layer-2,rgba(119,139,163,.08));--cdm-hover:var(--dsw-alias-interactive-bg-hover,rgba(115,140,180,.1));--cdm-on-brand:var(--dsw-alias-label-primary-foreground,#fff)}
.cdm-root *,.cdm-root *::before,.cdm-root *::after{box-sizing:border-box}
.cdm-shell{width:100%;max-width:1220px;margin:0 auto}
.cdm-root button,.cdm-root input{font:inherit}
.cdm-root button{cursor:pointer}
.cdm-root button:disabled{cursor:default}
.cdm-root button:focus-visible,.cdm-root input:focus-visible{outline:2px solid var(--cdm-brand);outline-offset:2px}
.cdm-header{display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap;margin-bottom:18px}
.cdm-brand{display:flex;align-items:center;gap:13px;min-width:0}
.cdm-brand-icon{display:inline-flex;align-items:center;justify-content:center;width:48px;height:48px;flex:0 0 48px;border-radius:14px;background:color-mix(in srgb,var(--cdm-brand) 12%,transparent);color:var(--cdm-brand)}
.cdm-brand h1{margin:0;font-size:23px;font-weight:720;letter-spacing:-.4px;line-height:1.25}
.cdm-brand p{margin:4px 0 0;color:var(--cdm-text2);font-size:13px}
.cdm-head-actions{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.cdm-status{display:flex;align-items:center;gap:10px;margin-right:3px;white-space:nowrap}
.cdm-status-time{color:var(--cdm-text3);font-size:12px}
.cdm-dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:currentColor;flex:0 0 6px}
.cdm-badge{display:inline-flex;align-items:center;gap:5px;border-radius:999px;padding:3px 9px;font-size:12px;font-weight:600;line-height:1.3;white-space:nowrap}
.cdm-badge-neutral{color:var(--cdm-text2);background:var(--cdm-muted-bg)}
.cdm-badge-info{color:var(--cdm-brand-strong);background:color-mix(in srgb,var(--cdm-brand) 12%,transparent)}
.cdm-badge-ok{color:var(--cdm-ok);background:color-mix(in srgb,var(--cdm-ok) 12%,transparent)}
.cdm-badge-warn{color:var(--cdm-warn);background:color-mix(in srgb,var(--cdm-warn) 14%,transparent)}
.cdm-badge-danger{color:var(--cdm-danger);background:color-mix(in srgb,var(--cdm-danger) 13%,transparent)}
.cdm-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:1px solid var(--cdm-border);border-radius:9px;background:var(--cdm-card);color:var(--cdm-text);padding:7px 13px;font-size:13px;font-weight:600;line-height:1.35;transition:background .15s,border-color .15s,opacity .15s;min-height:34px;white-space:nowrap}
.cdm-btn:hover:not(:disabled){background:var(--cdm-hover);border-color:var(--cdm-text3)}
.cdm-btn:disabled{opacity:.54}
.cdm-btn-small{padding:5px 10px;min-height:29px;font-size:12px}
.cdm-btn-primary{background:var(--cdm-brand);border-color:var(--cdm-brand);color:var(--cdm-on-brand)}
.cdm-btn-primary:hover:not(:disabled){background:var(--cdm-brand-strong);border-color:var(--cdm-brand-strong)}
.cdm-btn-ghost{border-color:transparent;background:transparent;color:var(--cdm-text2)}
.cdm-btn-plus{position:relative;display:inline-block;width:13px;height:13px}
.cdm-btn-plus::before,.cdm-btn-plus::after{content:"";position:absolute;background:currentColor;border-radius:1px}
.cdm-btn-plus::before{left:6px;top:1px;width:1.6px;height:11px}
.cdm-btn-plus::after{left:1px;top:6px;width:11px;height:1.6px}
.cdm-btn-spinner,.cdm-spinner{display:inline-block;width:13px;height:13px;flex:0 0 13px;border-radius:50%;border:2px solid color-mix(in srgb,currentColor 25%,transparent);border-top-color:currentColor;animation:cdm-spin .8s linear infinite}
@keyframes cdm-spin{to{transform:rotate(360deg)}}
.cdm-loading{display:flex;align-items:center;gap:9px;color:var(--cdm-text2);padding:34px 6px;justify-content:center}
.cdm-stale-warning,.cdm-notice,.cdm-inline-error{display:flex;align-items:center;justify-content:space-between;gap:12px;border-radius:9px;padding:9px 13px;font-size:13px;margin-bottom:12px;border:1px solid transparent}
.cdm-stale-warning,.cdm-inline-error{background:color-mix(in srgb,var(--cdm-warn) 10%,transparent);border-color:color-mix(in srgb,var(--cdm-warn) 30%,transparent);color:var(--cdm-text)}
.cdm-notice-info{background:color-mix(in srgb,var(--cdm-brand) 9%,transparent);border-color:color-mix(in srgb,var(--cdm-brand) 25%,transparent)}
.cdm-notice-success{background:color-mix(in srgb,var(--cdm-ok) 10%,transparent);border-color:color-mix(in srgb,var(--cdm-ok) 28%,transparent)}
.cdm-notice-warn{background:color-mix(in srgb,var(--cdm-warn) 10%,transparent);border-color:color-mix(in srgb,var(--cdm-warn) 28%,transparent)}
.cdm-notice-close{border:0;background:transparent;color:var(--cdm-text2);font-size:20px;line-height:1;padding:0 3px}
.cdm-link-btn{border:0;background:transparent;color:var(--cdm-brand);font-size:13px;font-weight:600;padding:4px}
.cdm-link-btn:hover{text-decoration:underline}
.cdm-tabbar{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:17px}
.cdm-tabs{display:flex;align-items:center;gap:3px;border-bottom:1px solid var(--cdm-border);padding-bottom:0;max-width:100%;overflow-x:auto}
.cdm-tab{position:relative;border:0;background:transparent;color:var(--cdm-text2);padding:8px 12px 11px;font-size:14px;font-weight:600;white-space:nowrap;display:inline-flex;gap:6px;align-items:center}
.cdm-tab:first-child{padding-left:4px}
.cdm-tab:hover{color:var(--cdm-text)}
.cdm-tab.is-active{color:var(--cdm-brand)}
.cdm-tab.is-active::after{content:"";position:absolute;left:8px;right:8px;bottom:-1px;height:2px;border-radius:2px;background:var(--cdm-brand)}
.cdm-tab-count{background:var(--cdm-danger);color:#fff;border-radius:999px;font-size:10px;line-height:1.55;min-width:17px;padding:0 5px;text-align:center}
.cdm-range{display:flex;align-items:center;gap:3px;background:var(--cdm-muted-bg);border-radius:9px;padding:3px;max-width:100%;overflow-x:auto}
.cdm-range-label{font-size:11px;color:var(--cdm-text3);padding:0 5px;white-space:nowrap}
.cdm-range-btn{border:0;border-radius:7px;background:transparent;color:var(--cdm-text2);font-size:12px;font-weight:600;padding:5px 8px;white-space:nowrap}
.cdm-range-btn:hover{color:var(--cdm-text)}
.cdm-range-btn.is-active{background:var(--cdm-card);color:var(--cdm-brand);box-shadow:0 1px 3px rgba(15,30,50,.1)}
.cdm-card{background:var(--cdm-card);border:1px solid var(--cdm-border);border-radius:15px;padding:20px;box-shadow:0 1px 2px rgba(15,30,50,.025)}
.cdm-hero{display:grid;grid-template-columns:minmax(0,1.03fr) minmax(270px,.97fr);gap:12px 24px;align-items:center;padding:24px;margin-bottom:16px}
.cdm-hero-main{display:flex;align-items:center;gap:22px;min-width:0}
.cdm-gauge{position:relative;width:160px;height:160px;flex:0 0 160px;color:var(--cdm-brand)}
.cdm-gauge-warn{color:var(--cdm-warn)}
.cdm-gauge-danger{color:var(--cdm-danger)}
.cdm-gauge svg{display:block;width:160px;height:160px}
.cdm-gauge-track{fill:none;stroke:color-mix(in srgb,currentColor 13%,transparent);stroke-width:11}
.cdm-gauge-fill{fill:none;stroke:currentColor;stroke-width:11;stroke-linecap:round;transition:stroke-dashoffset .5s ease}
.cdm-gauge-center{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;color:var(--cdm-text)}
.cdm-gauge-center strong{font-size:27px;line-height:1.15;font-weight:750;letter-spacing:-.8px}
.cdm-gauge-center span{font-size:12px;color:var(--cdm-text3);margin-top:4px}
.cdm-hero-copy{min-width:0}
.cdm-eyebrow{font-size:12px;color:var(--cdm-text3);font-weight:600;letter-spacing:.3px}
.cdm-used-line{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin-top:4px}
.cdm-used-line strong{font-size:clamp(24px,3vw,35px);font-weight:740;letter-spacing:-1px;line-height:1.2;white-space:nowrap}
.cdm-used-line span{font-size:13px;color:var(--cdm-text2)}
.cdm-free-line{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-top:7px;color:var(--cdm-text2);font-size:13px}
.cdm-free-line span{display:inline-flex;align-items:center;gap:5px}
.cdm-free-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--cdm-ok)}
.cdm-hero-chips{display:flex;gap:6px;flex-wrap:wrap;margin-top:13px}
.cdm-hero-metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;padding-left:22px;border-left:1px solid var(--cdm-border)}
.cdm-mini{background:var(--cdm-muted-bg);border-radius:10px;padding:11px 11px 10px;min-width:0}
.cdm-mini span,.cdm-mini small{display:block;font-size:11px;color:var(--cdm-text3)}
.cdm-mini strong{display:block;font-size:15px;font-weight:680;margin:4px 0 2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cdm-mini small{line-height:1.45}
.cdm-mini strong.is-up,.cdm-up{color:var(--cdm-danger)}
.cdm-mini strong.is-down{color:var(--cdm-ok)}
.cdm-down{color:var(--cdm-ok)}
.cdm-mini small.cdm-mini-compare{margin-top:1px;color:var(--cdm-text2)}
.cdm-mini-compare b{font-weight:650;white-space:nowrap}
.cdm-mini-compare b.is-up{color:var(--cdm-danger)}
.cdm-mini-compare b.is-down{color:var(--cdm-ok)}
.cdm-alert-stack{display:flex;flex-direction:column;gap:8px;margin-bottom:16px}
.cdm-alert-action{display:block;width:100%;text-align:left;border:0;padding:0;background:transparent;border-radius:12px}
.cdm-alert-summary{display:flex;align-items:center;gap:11px;padding:12px 15px;border-radius:12px;border:1px solid;background:var(--cdm-card);transition:box-shadow .15s}
.cdm-alert-action:hover .cdm-alert-summary{box-shadow:0 3px 10px rgba(15,30,50,.08)}
.cdm-alert-warning{border-color:color-mix(in srgb,var(--cdm-warn) 35%,var(--cdm-border));background:color-mix(in srgb,var(--cdm-warn) 7%,var(--cdm-card))}
.cdm-alert-critical{border-color:color-mix(in srgb,var(--cdm-danger) 38%,var(--cdm-border));background:color-mix(in srgb,var(--cdm-danger) 7%,var(--cdm-card))}
.cdm-alert-icon{display:inline-flex;color:var(--cdm-warn);flex:0 0 auto}
.cdm-alert-critical .cdm-alert-icon,.cdm-alert-card-critical .cdm-alert-icon{color:var(--cdm-danger)}
.cdm-alert-copy{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}
.cdm-alert-copy strong{font-size:13px}
.cdm-alert-copy span{font-size:12px;color:var(--cdm-text2)}
.cdm-alert-since{font-size:11px;color:var(--cdm-text3);white-space:nowrap}
.cdm-section{margin-bottom:16px}
.cdm-section-head{display:flex;justify-content:space-between;gap:18px;align-items:flex-start;margin-bottom:14px}
.cdm-section-head h2,.cdm-panel-title{margin:0;font-size:16px;font-weight:700;letter-spacing:-.1px}
.cdm-section-head p,.cdm-panel-subtitle{margin:4px 0 0;color:var(--cdm-text2);font-size:12.5px;line-height:1.55;max-width:700px}
.cdm-muted{color:var(--cdm-text3);font-size:12px}
.cdm-chart-wrap{position:relative;margin:2px 0 15px}
.cdm-chart-svg{display:block;width:100%;height:auto;overflow:visible;touch-action:pan-y}
.cdm-chart-grid{stroke:var(--cdm-border-soft);stroke-width:1;stroke-dasharray:3 4}
.cdm-chart-tick{fill:var(--cdm-text3);font-size:11px;font-family:inherit}
.cdm-chart-line{fill:none;stroke:var(--cdm-brand);stroke-width:2.35;stroke-linejoin:round;stroke-linecap:round}
.cdm-chart-range{stroke:var(--cdm-brand);stroke-width:1.3;opacity:.28}
.cdm-chart-dot{fill:var(--cdm-brand);stroke:var(--cdm-card);stroke-width:1.5}
.cdm-chart-gap{fill:var(--cdm-warn);stroke:var(--cdm-card);stroke-width:1.5}
.cdm-chart-cursor{stroke:var(--cdm-text3);stroke-width:1;stroke-dasharray:4 3}
.cdm-chart-hoverdot{fill:var(--cdm-brand);stroke:var(--cdm-card);stroke-width:2}
.cdm-chart-tip{position:absolute;top:5px;min-width:198px;max-width:232px;padding:10px 12px;border-radius:10px;border:1px solid var(--cdm-border);background:var(--dsw-alias-bg-layer-3,var(--cdm-card));box-shadow:0 5px 20px rgba(15,30,50,.14);pointer-events:none;font-size:12px;z-index:2}
.cdm-chart-tip strong{display:block;font-size:11px;color:var(--cdm-text3);font-weight:500;margin-bottom:5px}
.cdm-chart-tip div{display:flex;justify-content:space-between;align-items:center;margin:2px 0}
.cdm-chart-tip b{font-weight:650}
.cdm-chart-tip small{display:block;border-top:1px solid var(--cdm-border-soft);margin-top:6px;padding-top:5px;color:var(--cdm-text3);line-height:1.5}
.cdm-chart-legend{display:flex;align-items:center;gap:14px;flex-wrap:wrap;color:var(--cdm-text3);font-size:11.5px;margin-top:-3px}
.cdm-chart-legend span{display:inline-flex;align-items:center;gap:5px}
.cdm-legend-line{display:inline-block;width:16px;height:2px;border-radius:2px;background:var(--cdm-brand)}
.cdm-legend-gap{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--cdm-warn)}
.cdm-chart-hint{margin-left:auto}
.cdm-stat-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:11px;border-top:1px solid var(--cdm-border-soft);padding-top:16px}
.cdm-stat{background:var(--cdm-muted-bg);border-radius:10px;padding:11px 12px;min-width:0}
.cdm-stat-label{display:block;font-size:11.5px;color:var(--cdm-text3)}
.cdm-stat-value{display:block;font-size:16px;font-weight:680;letter-spacing:-.2px;margin:4px 0 3px;line-height:1.35;overflow-wrap:anywhere}
.cdm-stat-value.is-up{color:var(--cdm-danger)}
.cdm-stat small{display:block;font-size:11px;line-height:1.5;color:var(--cdm-text3)}
.cdm-waiting-note{display:flex;align-items:center;gap:10px;border:1px dashed var(--cdm-border);border-radius:12px;padding:14px 17px;color:var(--cdm-text2);margin-bottom:16px}
.cdm-waiting-note p{margin:0;font-size:13px}
.cdm-callout{display:flex;gap:12px;align-items:flex-start;margin-bottom:14px;padding:15px 18px}
.cdm-callout-soft{background:color-mix(in srgb,var(--cdm-brand) 4%,var(--cdm-card))}
.cdm-callout-icon{display:inline-flex;color:var(--cdm-brand);flex:0 0 auto;margin-top:1px}
.cdm-callout strong{display:block;font-size:13px;margin-bottom:2px}
.cdm-callout p{margin:0;font-size:12.5px;line-height:1.65;color:var(--cdm-text2);max-width:900px}
.cdm-inline-meta{display:flex;flex-wrap:wrap;gap:6px 16px;margin:0 2px 13px;color:var(--cdm-text3);font-size:11.5px}
.cdm-note-stack{display:flex;flex-direction:column;gap:7px;margin-bottom:14px}
.cdm-inline-note{display:flex;gap:7px;align-items:flex-start;color:var(--cdm-text2);font-size:12.5px;line-height:1.5;padding:8px 11px;border-radius:8px;background:var(--cdm-muted-bg)}
.cdm-inline-note svg{flex:0 0 auto;margin-top:2px;color:var(--cdm-text3)}
.cdm-table-card{padding:8px 0 0;overflow:hidden}
.cdm-table-wrap{overflow-x:auto}
.cdm-table{width:100%;border-collapse:collapse;font-size:12.5px;min-width:720px}
.cdm-table th{font-size:11px;font-weight:600;color:var(--cdm-text3);text-align:left;padding:9px 17px;border-bottom:1px solid var(--cdm-border);white-space:nowrap}
.cdm-table td{padding:11px 17px;border-bottom:1px solid var(--cdm-border-soft);vertical-align:middle;white-space:nowrap}
.cdm-table tbody tr:last-child td{border-bottom:0}
.cdm-table tbody tr:hover{background:color-mix(in srgb,var(--cdm-hover) 65%,transparent)}
.cdm-table .cdm-up{font-weight:650}
.cdm-rank-col{width:54px;text-align:center!important}
.cdm-count-col{width:82px}
.cdm-activity-col{min-width:190px}
.cdm-rank{display:inline-flex;align-items:center;justify-content:center;border-radius:50%;width:24px;height:24px;background:var(--cdm-muted-bg);color:var(--cdm-text2);font-size:11.5px;font-weight:650}
.cdm-rank.is-top{background:color-mix(in srgb,var(--cdm-brand) 13%,transparent);color:var(--cdm-brand-strong)}
.cdm-source-name{font-size:13px;font-weight:650;white-space:normal;overflow-wrap:anywhere;max-width:420px}
.cdm-source-sub,.cdm-source-path{font-size:11px;color:var(--cdm-text3);overflow:hidden;text-overflow:ellipsis;max-width:430px}
.cdm-source-sub{margin-top:1px}
.cdm-source-path{font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;font-size:10.5px;margin-top:3px;white-space:nowrap!important}
.cdm-activity-bar{height:4px;border-radius:4px;background:var(--cdm-muted-bg);margin-top:5px;overflow:hidden;min-width:120px}
.cdm-activity-bar i{display:block;height:100%;border-radius:4px;background:var(--cdm-brand);opacity:.7}
.cdm-table-footer{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 17px;border-top:1px solid var(--cdm-border-soft)}
.cdm-list-toolbar{display:flex;align-items:flex-end;justify-content:space-between;gap:18px;flex-wrap:wrap;margin-bottom:14px}
.cdm-check{display:inline-flex;align-items:center;gap:7px;font-size:13px;color:var(--cdm-text2);white-space:nowrap}
.cdm-check input{accent-color:var(--cdm-brand);width:15px;height:15px;margin:0}
.cdm-check-inline{padding-bottom:5px}
.cdm-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;border:1px dashed var(--cdm-border);border-radius:14px;padding:38px 20px;margin-bottom:14px;color:var(--cdm-text2)}
.cdm-empty strong{font-size:14px;color:var(--cdm-text)}
.cdm-empty p{max-width:440px;margin:6px 0 0;font-size:12.5px;line-height:1.65}
.cdm-error-box{display:flex;align-items:center;gap:12px;padding:14px 15px;margin-bottom:14px;border:1px solid color-mix(in srgb,var(--cdm-danger) 32%,var(--cdm-border));background:color-mix(in srgb,var(--cdm-danger) 6%,var(--cdm-card));border-radius:12px}
.cdm-error-mark{display:inline-flex;align-items:center;justify-content:center;width:25px;height:25px;flex:0 0 25px;border-radius:50%;background:var(--cdm-danger);color:#fff;font-weight:700;font-size:14px}
.cdm-error-copy{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.cdm-error-copy strong{font-size:13px}
.cdm-error-copy span{font-size:12px;color:var(--cdm-text2);overflow-wrap:anywhere}
.cdm-alert-group{margin-bottom:19px}
.cdm-alert-group>.cdm-panel-title{margin:0 1px 9px}
.cdm-alert-card{margin-bottom:9px;padding:15px 17px}
.cdm-alert-card.is-active{border-left:3px solid var(--cdm-warn)}
.cdm-alert-card-critical.is-active{border-left-color:var(--cdm-danger)}
.cdm-alert-card-head{display:flex;justify-content:space-between;gap:16px;align-items:flex-start;flex-wrap:wrap}
.cdm-alert-card-title{display:flex;gap:10px;align-items:flex-start;min-width:0}
.cdm-alert-card-title h3{margin:0;font-size:14px;font-weight:680;line-height:1.4}
.cdm-alert-card-title p{margin:3px 0 0;font-size:12px;color:var(--cdm-text2)}
.cdm-alert-badges{display:flex;gap:5px;flex-wrap:wrap}
.cdm-alert-facts{display:flex;flex-wrap:wrap;gap:5px 16px;border-top:1px solid var(--cdm-border-soft);margin-top:11px;padding-top:9px;font-size:11.5px;color:var(--cdm-text3)}
.cdm-alert-resolution{font-size:11.5px;color:var(--cdm-text3);margin-top:7px}
.cdm-alert-card.is-active .cdm-alert-card-head{flex-wrap:wrap}
.cdm-settings{display:flex;flex-direction:column;gap:13px;padding-bottom:80px;position:relative}
.cdm-settings-group{margin:0}
.cdm-field-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:13px;margin-top:13px}
.cdm-field-grid-4{grid-template-columns:repeat(4,minmax(0,1fr))}
.cdm-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.cdm-field-label{font-size:12px;color:var(--cdm-text2);font-weight:600}
.cdm-field input[type=number]{width:100%;min-width:0;border:1px solid var(--cdm-border);border-radius:8px;padding:7px 9px;background:var(--dsw-alias-bg-base,var(--cdm-card));color:var(--cdm-text);font-size:13px;line-height:1.4}
.cdm-field input[type=number]:disabled{opacity:.45}
.cdm-field small{font-size:11px;color:var(--cdm-text3);line-height:1.45}
.cdm-toggle-row{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:11px 0;border-bottom:1px solid var(--cdm-border-soft);cursor:pointer}
.cdm-toggle-row:last-child{border-bottom:0}
.cdm-toggle-row.is-disabled{cursor:default}
.cdm-toggle-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.cdm-toggle-copy strong{font-size:13px;font-weight:620}
.cdm-toggle-copy small{font-size:11.5px;color:var(--cdm-text3);line-height:1.55;max-width:700px}
.cdm-switch{position:relative;width:37px;height:21px;flex:0 0 37px;display:inline-block}
.cdm-switch input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer;z-index:1}
.cdm-switch input:disabled{cursor:default}
.cdm-switch i{position:absolute;inset:0;border-radius:999px;background:var(--cdm-muted-bg);border:1px solid var(--cdm-border);transition:background .15s}
.cdm-switch i::after{content:"";position:absolute;left:2px;top:2px;width:15px;height:15px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(15,30,50,.25);transition:transform .15s}
.cdm-switch input:checked+i{background:var(--cdm-brand);border-color:var(--cdm-brand)}
.cdm-switch input:checked+i::after{transform:translateX(16px)}
.cdm-switch input:focus-visible+i{outline:2px solid var(--cdm-brand);outline-offset:2px}
.cdm-switch input:disabled+i{opacity:.42}
.cdm-rule-block{border-top:1px solid var(--cdm-border-soft);margin-top:2px}
.cdm-rule-block.is-disabled>.cdm-toggle-row{opacity:.62}
.cdm-rule-hint{font-size:11.5px;color:var(--cdm-text3);margin:8px 0 0;line-height:1.6}
.cdm-form-message{border-radius:9px;padding:9px 13px;font-size:13px}
.cdm-form-error{background:color-mix(in srgb,var(--cdm-danger) 8%,transparent);border:1px solid color-mix(in srgb,var(--cdm-danger) 28%,transparent)}
.cdm-form-success{background:color-mix(in srgb,var(--cdm-ok) 9%,transparent);border:1px solid color-mix(in srgb,var(--cdm-ok) 25%,transparent)}
.cdm-settings-actions{position:sticky;bottom:-34px;display:flex;align-items:center;gap:9px;flex-wrap:wrap;background:var(--dsw-alias-bg-base,#fff);padding:12px 0 2px;margin-top:2px;z-index:1}
.cdm-save-note{margin-left:4px}
.cdm-footer{display:flex;justify-content:space-between;gap:9px 18px;flex-wrap:wrap;margin-top:22px;padding-top:12px;border-top:1px solid var(--cdm-border-soft);color:var(--cdm-text3);font-size:11px;line-height:1.6}
.cdm-boot{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;min-height:65vh;padding:30px}
.cdm-boot-icon{display:inline-flex;align-items:center;justify-content:center;width:64px;height:64px;border-radius:19px;background:color-mix(in srgb,var(--cdm-brand) 12%,transparent);color:var(--cdm-brand)}
.cdm-boot h1{font-size:22px;margin:15px 0 0}
.cdm-boot .cdm-loading{padding:16px 6px}
.cdm-boot-hint{font-size:12px;color:var(--cdm-text3);max-width:430px;margin:6px 0 0;line-height:1.7}
.cdm-mono{font-variant-numeric:tabular-nums;font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;font-size:12px}
.cdm-table td:first-child{white-space:nowrap}
.cdm-field-grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:13px}
.cdm-input,.cdm-select{width:100%;min-width:0;border:1px solid var(--cdm-border);border-radius:8px;padding:8px 10px;background:var(--dsw-alias-bg-base,var(--cdm-card));color:var(--cdm-text);font:inherit;font-size:13px;line-height:1.4}
.cdm-select{cursor:pointer}
.cdm-input:focus-visible,.cdm-select:focus-visible{outline:2px solid var(--cdm-brand);outline-offset:2px}
.cdm-scan-actions{display:flex;align-items:center;flex-wrap:wrap;gap:12px;margin-bottom:14px}
.cdm-scan-mode{display:flex;align-items:center;gap:14px;flex-wrap:wrap;flex:1;min-width:260px}
.cdm-progress-card{margin-bottom:14px;border-color:color-mix(in srgb,var(--cdm-brand) 35%,var(--cdm-border))}
.cdm-progress-head{display:flex;gap:12px;align-items:flex-start}
.cdm-progress-head>div{flex:1;min-width:0}
.cdm-progress-head p{margin:3px 0 0;font-size:12px;color:var(--cdm-text2)}
.cdm-progress-grid{display:flex;gap:18px;flex-wrap:wrap;margin:12px 0 8px;font-size:12.5px;color:var(--cdm-text2)}
.cdm-progress-path{font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;font-size:11px;color:var(--cdm-text3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cdm-advisor-stats{margin:6px 0 16px;border-top:0;padding-top:0}
.cdm-details{margin-bottom:16px}
.cdm-details summary{cursor:pointer;font-weight:650}
.cdm-details[open] summary{margin-bottom:10px}
.cdm-finding-list{display:flex;flex-direction:column;gap:10px}
.cdm-finding{display:flex;gap:14px;align-items:flex-start;justify-content:space-between;padding:13px 15px;border:1px solid var(--cdm-border-soft);border-radius:11px;background:var(--dsw-alias-bg-base,#fff)}
.cdm-finding-main{min-width:0;flex:1}
.cdm-finding-title{display:flex;flex-direction:column;align-items:flex-start;gap:1px}
.cdm-finding-title>strong{font-size:12px;font-weight:600;line-height:1.55;overflow-wrap:anywhere}
.cdm-finding p{margin:6px 0 4px;font-size:12.5px;color:var(--cdm-text2)}
.cdm-finding small{font-size:11.5px;color:var(--cdm-text3)}
.cdm-badge-row{display:flex;flex-wrap:wrap;gap:5px;align-items:center;margin:4px 0}
.cdm-up{color:var(--cdm-danger)}
.cdm-compare-controls{display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap;margin-bottom:12px}
.cdm-compare-controls .cdm-field{min-width:215px;flex:1}
.cdm-compare-arrow{color:var(--cdm-text3);padding-bottom:8px}
.cdm-compare-result{margin-top:14px}
.cdm-compare-result h3{font-size:13px;margin:17px 0 7px}
.cdm-app-list{border:1px solid var(--cdm-border-soft);border-radius:11px;overflow:hidden;background:var(--dsw-alias-bg-base,#fff)}
.cdm-app-row+.cdm-app-row{border-top:1px solid var(--cdm-border-soft)}
.cdm-app-row summary{cursor:pointer;display:flex;align-items:center;gap:12px;padding:13px 15px;list-style:none}
.cdm-app-row summary::-webkit-details-marker{display:none}
.cdm-app-row summary:hover{background:color-mix(in srgb,var(--cdm-hover) 65%,transparent)}
.cdm-app-row[open] summary{border-bottom:1px solid var(--cdm-border-soft)}
.cdm-app-rank{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;flex:0 0 24px;border-radius:50%;background:var(--cdm-muted-bg);font-size:12px;font-weight:700;color:var(--cdm-text2)}
.cdm-app-title{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.cdm-app-title strong{font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cdm-app-title small{font-size:11.5px;color:var(--cdm-text3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cdm-app-size{display:flex;flex-direction:column;align-items:flex-end;gap:2px;flex:0 0 auto}
.cdm-app-size strong{font-size:13px;font-variant-numeric:tabular-nums}
.cdm-app-size small{font-size:11px;color:var(--cdm-text3)}
.cdm-app-body{padding:4px 15px 12px 51px;background:var(--cdm-muted-bg)}
.cdm-component-row{display:flex;gap:12px;align-items:flex-start;justify-content:space-between;padding:11px 0}
.cdm-component-row+.cdm-component-row{border-top:1px solid var(--cdm-border-soft)}
.cdm-component-row>div{min-width:0}
.cdm-component-path{font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;font-size:11px;line-height:1.6;overflow-wrap:anywhere}
.cdm-component-row small{color:var(--cdm-text3);font-size:11.5px}
.cdm-guide-layout{display:grid;grid-template-columns:225px minmax(0,1fr);gap:16px;align-items:start}
.cdm-guide-nav{display:flex;flex-direction:column;gap:2px;padding:12px;background:var(--cdm-card);border:1px solid var(--cdm-border);border-radius:13px;position:sticky;top:4px}
.cdm-guide-nav>strong{font-size:12px;color:var(--cdm-text3);padding:3px 9px 8px}
.cdm-guide-link{border:0;background:transparent;text-align:left;border-radius:8px;padding:7px 9px;font-size:12.5px;line-height:1.45;color:var(--cdm-text2)}
.cdm-guide-link:hover{background:var(--cdm-hover)}
.cdm-guide-link.is-active{background:color-mix(in srgb,var(--cdm-brand) 11%,transparent);color:var(--cdm-brand-strong);font-weight:650}
.cdm-guide-main{min-width:0}
.cdm-guide-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;margin-bottom:4px}
.cdm-guide-head h2{margin:4px 0 5px;font-size:19px;line-height:1.35}
.cdm-guide-head p{margin:0;font-size:13px;color:var(--cdm-text2)}
.cdm-guide-section{margin-top:16px;padding-top:13px;border-top:1px solid var(--cdm-border-soft)}
.cdm-guide-section h3{font-size:13.5px;margin:0 0 6px}
.cdm-guide-section ul,.cdm-guide-section ol{margin:0;padding-left:21px;font-size:13px;line-height:1.7;color:var(--cdm-text2)}
.cdm-guide-section li{margin:5px 0}
.cdm-guide-verify{border-top-color:color-mix(in srgb,var(--cdm-ok) 35%,var(--cdm-border));background:color-mix(in srgb,var(--cdm-ok) 6%,transparent);border-radius:9px;padding:12px 14px;margin-top:17px}
.cdm-guide-reference{margin-top:15px}
.cdm-guide-reference a{color:var(--cdm-brand-strong);font-size:13px;font-weight:600}
.cdm-watch-form{margin-bottom:16px}
.cdm-watch-fields{display:grid;grid-template-columns:minmax(180px,2fr) minmax(130px,1fr) 145px auto;gap:10px;align-items:end}
.cdm-watch-form .cdm-section-head{margin-bottom:10px}
.cdm-watch-list{display:flex;flex-direction:column;gap:12px;margin-bottom:15px}
.cdm-watch-card{padding:17px}
.cdm-watch-head{display:flex;gap:12px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap}
.cdm-watch-title{min-width:0;flex:1}
.cdm-watch-name{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.cdm-watch-name h3{font-size:15px;margin:0 2px 0 0}
.cdm-watch-path{font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;font-size:11px;line-height:1.5;color:var(--cdm-text3);margin-top:4px;overflow-wrap:anywhere}
.cdm-watch-actions{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.cdm-watch-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin:14px 0}
.cdm-watch-stats>div{display:flex;flex-direction:column;gap:2px;min-width:0;background:var(--cdm-muted-bg);border-radius:10px;padding:10px 12px}
.cdm-watch-stats span{font-size:11.5px;color:var(--cdm-text3)}
.cdm-watch-stats strong{font-size:15px;line-height:1.45}
.cdm-watch-stats small{font-size:11px;color:var(--cdm-text3);line-height:1.45}
.cdm-watch-stats .is-up{color:var(--cdm-danger)}
.cdm-watch-stats .is-down{color:var(--cdm-ok)}
.cdm-watch-growth{display:flex;gap:9px;align-items:flex-start;padding:10px 12px;border-radius:10px;background:var(--cdm-muted-bg);border:1px solid transparent}
.cdm-watch-growth.is-alert{background:color-mix(in srgb,var(--cdm-danger) 8%,transparent);border-color:color-mix(in srgb,var(--cdm-danger) 30%,transparent)}
.cdm-watch-growth-icon{display:inline-flex;color:var(--cdm-text3);padding-top:2px}
.cdm-watch-growth.is-alert .cdm-watch-growth-icon{color:var(--cdm-danger)}
.cdm-watch-growth strong{font-size:13px}
.cdm-watch-growth p{margin:3px 0 0;font-size:12px;line-height:1.55;color:var(--cdm-text2)}
.cdm-watch-error{margin-top:9px;padding:9px 11px;border-radius:8px;background:color-mix(in srgb,var(--cdm-danger) 8%,transparent);color:var(--cdm-danger);font-size:12px;overflow-wrap:anywhere}
.cdm-watch-history{margin-top:13px;padding-top:11px;border-top:1px solid var(--cdm-border-soft)}
.cdm-watch-history-label{font-size:11.5px;color:var(--cdm-text3);margin-bottom:4px}
.cdm-watch-chart svg{display:block;width:100%;height:64px;overflow:visible}
.cdm-watch-chart-base{stroke:var(--cdm-border);stroke-width:1}
.cdm-watch-chart-line{fill:none;stroke:var(--cdm-brand);stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;vector-effect:non-scaling-stroke}
.cdm-watch-chart-dot{fill:var(--cdm-brand)}
.cdm-watch-chart-caption{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;font-size:11px;color:var(--cdm-text3);margin-top:1px}
.cdm-watch-edit{display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;padding:12px;margin-top:12px;background:var(--cdm-muted-bg);border-radius:10px}
.cdm-watch-edit .cdm-field{min-width:180px;flex:1}
.cdm-watch-path-field{grid-column:span 1}
@media(max-width:820px){.cdm-guide-layout{grid-template-columns:1fr}.cdm-guide-nav{position:static;flex-direction:row;flex-wrap:wrap;align-items:center}.cdm-guide-nav>strong{width:100%}.cdm-watch-fields{grid-template-columns:1fr 1fr}.cdm-watch-fields .cdm-watch-path-field{grid-column:1 / -1}}
@media(max-width:610px){.cdm-watch-fields,.cdm-field-grid-2,.cdm-watch-stats{grid-template-columns:1fr}.cdm-watch-path-field{grid-column:auto}.cdm-finding{flex-direction:column}.cdm-component-row{flex-direction:column;gap:5px}.cdm-app-body{padding-left:15px}.cdm-app-row summary{gap:8px;flex-wrap:wrap}.cdm-app-title{min-width:120px}.cdm-guide-head{flex-direction:column}}
@media(max-width:980px){.cdm-hero{grid-template-columns:1fr}.cdm-hero-metrics{padding-left:0;border-left:0;padding-top:2px}.cdm-stat-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.cdm-field-grid-4{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:610px){.cdm-root{padding:15px 12px 26px}.cdm-hero-main{gap:12px}.cdm-gauge,.cdm-gauge svg{width:120px;height:120px;flex-basis:120px}.cdm-hero-metrics{grid-template-columns:1fr}.cdm-mini{display:grid;grid-template-columns:1fr auto;align-items:center;column-gap:9px}.cdm-mini span,.cdm-mini small{grid-column:1}.cdm-mini strong{grid-column:2;grid-row:1 / span 2;margin:0}.cdm-brand h1{font-size:20px}.cdm-head-actions{width:100%}.cdm-status{width:100%;margin-bottom:3px}.cdm-field-grid,.cdm-field-grid-4{grid-template-columns:1fr}.cdm-section-head{flex-direction:column;gap:4px}.cdm-chart-hint{display:none!important}.cdm-settings-actions{bottom:-25px}.cdm-hero{padding:15px}.cdm-card{padding:15px}.cdm-used-line strong{font-size:25px}.cdm-free-line{gap:6px}}
@media(prefers-reduced-motion:reduce){.cdm-btn,.cdm-gauge-fill,.cdm-switch i,.cdm-switch i::after{transition:none}.cdm-spinner,.cdm-btn-spinner{animation-duration:2s}}
`

    function apply(ctx) {
      class PanelBoundary extends React.Component {
        constructor(props) { super(props); this.state = { error: null } }
        static getDerivedStateFromError(error) { return { error } }
        componentDidCatch(error, info) { console.error('[c-drive-monitor] panel render failed', error, info) }
        render() {
          if (!this.state.error) return this.props.children
          const message = String(this.state.error?.stack || this.state.error?.message || this.state.error)
          return h('div', { className: 'cdm-root', role: 'alert', style: { padding: '24px' } },
            h('div', { className: 'cdm-shell' },
              h('h1', null, PRODUCT_NAME), h('p', null, '面板渲染时遇到问题，数据仍保存在本机。'),
              h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '12px' } }, message),
              h('button', { type: 'button', className: 'cdm-btn cdm-btn-primary', onClick: () => this.setState({ error: null }) }, '重试')))
        }
      }
      let style = typeof document === 'undefined' ? null : document.getElementById('c-drive-monitor-style')
      let ownsStyle = false
      if (typeof document !== 'undefined') {
        if (!style) {
          style = document.createElement('style')
          style.id = 'c-drive-monitor-style'
          document.head.appendChild(style)
          ownsStyle = true
        }
        // An already-mounted panel can survive a hot update. Always replace
        // the stylesheet text so newly added views never run with stale CSS.
        if (style.textContent !== CSS) style.textContent = CSS
      }
      ctx.effect(() => {
        const offPanel = ctx.slots.register({
          name: 'main', key: PANEL_ID, locale: PANEL_ID,
        }, () => h(PanelBoundary, null, h(App)))
        const offRow = ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 24, locale: PANEL_ID,
          label: () => PRODUCT_NAME,
        }, owner => h('span', { 'aria-hidden': 'true', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } },
          h(DriveIcon, { size: (owner && owner.size) || 18 })))
        return () => {
          try { offPanel && offPanel() } catch {}
          try { offRow && offRow() } catch {}
          if (ownsStyle && style && style.parentNode) style.parentNode.removeChild(style)
        }
      }, 'c-drive-monitor: sidebar panel and styles')
    }

    return { name: PANEL_ID, inject: ['slots'], apply }
  },
})
