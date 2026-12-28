import test from 'node:test'
import assert from 'node:assert/strict'
import {
  aggregateProcesses, alertsPage, buildOverview, downsampleTrend, evaluateAlerts,
  historyPage, isGap, rapidDelta, summarizeTodayChange, summarizeTrend,
} from '../src/host/engine.js'
import { GIB, HOUR, MINUTE, defaultPreferences, initialRuntime } from '../src/host/schema.js'

const T0 = Date.UTC(2026, 0, 1)
const TOTAL = 100 * GIB
function s(id, t, usedGiB, extra = {}) {
  const used = Math.round(usedGiB * GIB)
  return { id, t, total: TOTAL, used, available: TOTAL - used, gap: false, cadenceSec: 60, ...extra }
}
function cand(id, bytes, extra = {}) {
  return { id, name: id + '.exe', publisher: 'Pub', exe: id + '.exe', path: `C:\\Apps\\${id}.exe`, writeBytes: String(bytes), ...extra }
}
let seq = 0
function ids(kind, severity) { return `${kind}_${severity}_${++seq}` }
function emptyRuntime() { return initialRuntime(T0) }

test('range selection anchors on now or the newest clock sample and keeps raw boundaries', () => {
  const samples = [s('a', T0, 1), s('b', T0 + HOUR, 2), s('c', T0 + 2 * HOUR, 3)]
  const hour = buildOverview(samples, { range: '1h', now: T0 + 3 * HOUR })
  assert.equal(hour.stats.count, 1)
  assert.equal(hour.stats.startUsed, 3 * GIB)
  assert.equal(hour.requestedStart, T0 + 2 * HOUR)
  const all = buildOverview(samples, { range: 'all', now: T0 + 10 * HOUR })
  assert.equal(all.stats.count, 3)
  assert.equal(all.requestedStart, T0)
  // A wall-clock rollback leaves future-stamped history reachable via all/newest anchor.
  const anchored = buildOverview(samples, { range: '1h', now: T0 - 10 * HOUR })
  assert.equal(anchored.requestedEnd, T0 + 2 * HOUR)
  assert.throws(() => buildOverview(samples, { range: 'forever', now: T0 }), /unsupported range/)
})

test('trend statistics exclude gaps from rate and maximum single increase', () => {
  const samples = [
    s('a', T0, 10), s('b', T0 + MINUTE, 10.001), s('c', T0 + 2 * MINUTE, 10.002),
    s('d', T0 + 3 * MINUTE, 15, { gap: true }),
    ...Array.from({ length: 11 }, (_, i) =>
      s(`e${i}`, T0 + (4 + i) * MINUTE, 15 + i * 0.001)),
  ]
  const stats = summarizeTrend(samples, { start: T0, end: T0 + 14 * MINUTE, intervalSec: 60 })
  assert.ok(Math.abs(stats.delta - (15.01 * GIB - 10 * GIB)) < 1)
  assert.equal(stats.gapCount, 1)
  assert.equal(stats.continuousMs, 13 * MINUTE)
  assert.ok(stats.maxSingleIncrease < 0.002 * GIB)
  const expectedRate = (0.012 * GIB) / (13 * MINUTE) * HOUR
  assert.ok(Math.abs(stats.avgNetBytesPerHour - expectedRate) < Math.abs(expectedRate) * 1e-5)
  assert.ok(stats.etaHours > 0)
})

test('today change uses the local calendar day and waits for a second sample', () => {
  const now = new Date(2026, 11, 25, 15, 0, 0).getTime()
  const midnight = new Date(2026, 11, 25).getTime()
  const nextMidnight = new Date(2026, 11, 26).getTime()
  const up = summarizeTodayChange([
    s('future', nextMidnight, 99),
    s('second', midnight + 10 * MINUTE, 31.5),
    s('yesterday', midnight - 1000, 20),
    s('first', midnight, 30),
  ], now)
  assert.deepEqual(up, {
    state: 'ready', delta: 1.5 * GIB, baselineAt: midnight, baselineUsed: 30 * GIB,
    latestAt: midnight + 10 * MINUTE, latestUsed: 31.5 * GIB, sampleCount: 2,
  })

  const down = summarizeTodayChange([s('a', midnight, 30), s('b', midnight + MINUTE, 29)], now)
  assert.equal(down.delta, -GIB)
  const flat = summarizeTodayChange([s('a', midnight, 30), s('b', midnight + MINUTE, 30)], now)
  assert.equal(flat.delta, 0)
})

test('today change does not carry across midnight or invent a comparison from one sample', () => {
  const midnight = new Date(2026, 11, 25).getTime()
  const nextMidnight = new Date(2026, 11, 26).getTime()
  const noToday = summarizeTodayChange([s('yesterday', midnight - MINUTE, 30)], midnight)
  assert.equal(noToday.state, 'no_samples')
  assert.equal(noToday.delta, null)
  assert.equal(noToday.sampleCount, 0)

  const waiting = summarizeTodayChange([
    s('yesterday', midnight - MINUTE, 30), s('first', nextMidnight, 40),
  ], nextMidnight + MINUTE)
  assert.equal(waiting.state, 'baseline')
  assert.equal(waiting.delta, null)
  assert.equal(waiting.baselineUsed, 40 * GIB)
  assert.equal(waiting.sampleCount, 1)

  const ready = summarizeTodayChange([
    s('yesterday', nextMidnight - MINUTE, 30),
    s('today-first', nextMidnight + MINUTE, 40),
    s('today-second', nextMidnight + 2 * MINUTE, 41),
  ], nextMidnight + 3 * MINUTE)
  assert.equal(ready.state, 'ready')
  assert.equal(ready.delta, GIB)
  assert.equal(ready.baselineAt, nextMidnight + MINUTE)
})

test('estimated exhaustion requires enough uninterrupted observation and a positive rate', () => {
  const short = summarizeTrend([s('a', T0, 10), s('b', T0 + MINUTE, 11)],
    { start: T0, end: T0 + MINUTE, intervalSec: 60 })
  assert.equal(short.avgNetBytesPerHour, null)
  assert.equal(short.etaReason, 'insufficient_continuous_data')
  const falling = summarizeTrend([s('a', T0, 10), s('b', T0 + 20 * MINUTE, 9)],
    { start: T0, end: T0 + 20 * MINUTE, intervalSec: 60 })
  assert.equal(falling.etaReason, 'not_growing')
  assert.equal(falling.avgNetBytesPerHour, -GIB / (20 * MINUTE) * HOUR)
  const none = summarizeTrend([], { start: T0, end: T0, intervalSec: 60 })
  assert.equal(none.etaReason, 'no_data')
})

test('dense trend keeps raw points under the cap, or bounded buckets with true extrema', () => {
  const raw = Array.from({ length: 10 }, (_, i) => s(String(i), T0 + i * MINUTE, i === 4 ? 20 : i + 1))
  assert.equal(downsampleTrend(raw, T0, T0 + 9 * MINUTE, 20).length, 10)
  const dense = Array.from({ length: 5000 }, (_, i) => s(String(i), T0 + i * MINUTE, i === 4321 ? 99 : i === 777 ? 0.5 : 5))
  const points = downsampleTrend(dense, T0, T0 + 4999 * MINUTE, 400)
  assert.ok(points.length <= 400)
  assert.equal(points[0].used, dense[0].used)
  assert.equal(points.at(-1).used, dense.at(-1).used)
  assert.equal(Math.max(...points.map(p => p.maxUsed)), 99 * GIB)
  assert.equal(Math.min(...points.map(p => p.minUsed)), Math.round(0.5 * GIB))
  assert.equal(points.reduce((n, p) => n + p.count, 0), 5000)
  // A gap starts a new bucket and never gets hidden inside a continuous segment.
  const interrupted = dense.map((x, i) => i === 2500 ? { ...x, gap: true } : x)
  const gapPoints = downsampleTrend(interrupted, T0, T0 + 4999 * MINUTE, 400)
  assert.ok(gapPoints.length <= 400)
  assert.ok(gapPoints.some(p => p.gap))
})

test('history uses true-time order, compares to the immediate predecessor and supports a change/outage filter', () => {
  const samples = [
    s('c', T0 + 2 * MINUTE, 10), s('a', T0, 10), s('b', T0 + MINUTE, 10),
    s('d', T0 + 3 * MINUTE, 11), s('e', T0 + 4 * MINUTE, 11, { gap: true }),
  ]
  const page = historyPage(samples, { limit: 2 })
  assert.deepEqual(page.items.map(x => x.id), ['e', 'd'])
  assert.equal(page.items[0].delta, 0)
  assert.equal(page.items[1].delta, GIB)
  assert.equal(page.hasMore, true)
  assert.equal(page.nextCursor, 'd')
  const next = historyPage(samples, { before: 'd', limit: 2 })
  assert.deepEqual(next.items.map(x => x.id), ['c', 'b'])
  assert.equal(next.items[0].delta, 0)
  const filtered = historyPage(samples, { limit: 10, changesOnly: true })
  assert.deepEqual(filtered.items.map(x => x.id), ['e', 'd'])
  assert.throws(() => historyPage(samples, { before: 'missing' }), /no longer exists/)
  // IDs are the tie breaker at equal timestamps.
  const tied = historyPage([s('z', T0, 1), s('a', T0, 1)], { limit: 10 })
  assert.deepEqual(tied.items.map(x => x.id), ['z', 'a'])
})

test('sources aggregate only stored candidates, report scope and ignore process detail beyond its cutoff', () => {
  const now = T0 + 8 * 24 * HOUR
  const samples = [
    s('old', now - 8 * 24 * HOUR, 5, { process: { state: 'ok', candidates: [cand('oldapp', 9)] } }),
    s('new1', now - 2 * HOUR, 10, { process: { state: 'ok', candidates: [cand('alpha', 30), cand('beta', 10)] } }),
    s('new2', now - HOUR, 11, { process: { state: 'degraded', candidates: [cand('beta', 5)] } }),
    s('new3', now, 11, { process: { state: 'ok', candidates: [] } }),
  ]
  const result = aggregateProcesses(samples, { start: now - 30 * 24 * HOUR, end: now, now, retentionDays: 30 })
  assert.deepEqual(result.software.map(x => [x.id, x.writeBytes]), [['alpha', '30'], ['beta', '15']])
  assert.equal(result.totalCandidateBytes, '45')
  assert.equal(result.coverage.limited, true)
  assert.equal(result.coverage.maxPerCycle, 12)
  assert.equal(result.disk.delta, GIB)
  assert.ok(!('bytes' in result.software[0]))
})

test('rapid-growth alert needs a full window and does not sum unrelated memory spikes', () => {
  const prefs = { ...defaultPreferences(), lowSpaceEnabled: false }
  let runtime = emptyRuntime()
  let alerts = []
  let samples = [s('0', T0, 100, { cadenceSec: 600 })]
  function feed(sample) {
    samples.push(sample)
    const out = evaluateAlerts({ preferences: prefs, runtime, sample, samples, activeAlerts: alerts, makeId: ids })
    for (const u of out.upserts) alerts.push(u)
    runtime = out.runtime
    return out
  }
  runtime = { ...runtime, lastSampleId: '0' }
  // A 6 GiB spike in 10 minutes is not a 5 GiB / 30 minute alert yet.
  assert.equal(feed(s('1', T0 + 10 * MINUTE, 106, { cadenceSec: 600 })).upserts.length, 0)
  // Back down and rise again: the window must not sum unrelated allocation
  // spikes even when their individual sizes would exceed the threshold.
  assert.equal(feed(s('2', T0 + 20 * MINUTE, 100, { cadenceSec: 600 })).upserts.length, 0)
  assert.equal(feed(s('3', T0 + 30 * MINUTE, 104.5, { cadenceSec: 600 })).upserts.length, 0)
  assert.equal(feed(s('4', T0 + 40 * MINUTE, 104, { cadenceSec: 600 })).upserts.length, 0)
  // Sustained 6 GiB over a complete uninterrupted 30 minutes does alert.
  const created = feed(s('5', T0 + 50 * MINUTE, 106, { cadenceSec: 600 }))
  assert.equal(created.upserts.length, 1)
  assert.equal(created.upserts[0].kind, 'rapid_growth')
})

test('rapid alert creation, throttled updates and recovery only after a full window below half', () => {
  const prefs = { ...defaultPreferences(), lowSpaceEnabled: false }
  let runtime = emptyRuntime()
  let alerts = []
  let samples = [s('0', T0, 100, { cadenceSec: 600 })]
  const feed = (sample) => {
    samples.push(sample)
    const out = evaluateAlerts({ preferences: prefs, runtime, sample, samples, activeAlerts: alerts, makeId: ids })
    for (const u of out.upserts) {
      const i = alerts.findIndex(a => a.id === u.id)
      if (i >= 0) alerts[i] = u
      else alerts.push(u)
    }
    runtime = out.runtime
    return out
  }
  assert.equal(feed(s('base', T0 + MINUTE, 100, { cadenceSec: 600 })).upserts.length, 0)
  assert.equal(feed(s('1', T0 + 10 * MINUTE, 106, { cadenceSec: 600 })).upserts.length, 0)
  const created = feed(s('2', T0 + 30 * MINUTE, 110, { cadenceSec: 600 }))
  assert.equal(created.upserts.length, 1)
  assert.equal(created.upserts[0].status, 'active')
  assert.equal(created.upserts[0].peakDeltaBytes, String(10 * GIB))
  assert.equal(runtime.rapidActive, true)
  const activeId = created.upserts[0].id
  const updated = feed(s('3', T0 + 31 * MINUTE, 112, { cadenceSec: 600 }))
  assert.equal(updated.upserts.length, 1)
  assert.equal(updated.upserts[0].id, activeId)
  assert.equal(updated.upserts[0].peakDeltaBytes, String(12 * GIB))
  // The rolling 30-minute window now includes t10..t32: delta is negative,
  // but only 22 minutes of continuous evidence have elapsed since t10. Keep it.
  const notYet = feed(s('4', T0 + 32 * MINUTE, 103, { cadenceSec: 600 }))
  assert.equal(notYet.upserts.length, 1)
  assert.equal(notYet.upserts[0].status, 'active')
  const recovered = feed(s('5', T0 + 40 * MINUTE, 102, { cadenceSec: 600 }))
  assert.equal(recovered.upserts.length, 1)
  assert.equal(recovered.upserts[0].status, 'resolved')
  assert.equal(recovered.upserts[0].resolution, 'recovered')
  assert.equal(runtime.rapidActive, false)
})

test('a gap gives no growth evidence and an active alert is not falsely recovered before full evidence', () => {
  const prefs = { ...defaultPreferences(), lowSpaceEnabled: false }
  let runtime = emptyRuntime()
  let alerts = []
  let samples = [s('0', T0, 100, { cadenceSec: 1800 })]
  const feed = (sample) => {
    samples.push(sample)
    const out = evaluateAlerts({ preferences: prefs, runtime, sample, samples, activeAlerts: alerts, makeId: ids })
    for (const u of out.upserts) {
      const i = alerts.findIndex(a => a.id === u.id)
      if (i >= 0) alerts[i] = u
      else alerts.push(u)
    }
    runtime = out.runtime
    return out
  }
  assert.equal(feed(s('1', T0 + 30 * MINUTE, 106, { gap: true, cadenceSec: 1800 })).upserts.length, 0)
  const created = feed(s('2', T0 + 60 * MINUTE, 112, { cadenceSec: 1800 }))
  assert.equal(created.upserts.length, 1)
  // Huge drop, but gap means observed evidence restarts. Keep active.
  const still = feed(s('3', T0 + 61 * MINUTE, 100, { gap: true, cadenceSec: 1800 }))
  assert.equal(still.upserts.length, 0)
  assert.equal(runtime.rapidActive, true)
  // A fresh complete 30m window below half resolves.
  const resolved = feed(s('4', T0 + 91 * MINUTE, 100))
  assert.equal(resolved.upserts[0].resolution, 'recovered')
})

test('low-space alert escalates, downgrades with hysteresis, recovers, and disabling resolves cleanly', () => {
  let prefs = { ...defaultPreferences(), rapidEnabled: false }
  let runtime = emptyRuntime()
  let alerts = []
  let samples = []
  const feed = (sample) => {
    samples.push(sample)
    const out = evaluateAlerts({ preferences: prefs, runtime, sample, samples, activeAlerts: alerts, makeId: ids })
    for (const u of out.upserts) {
      const i = alerts.findIndex(a => a.id === u.id)
      if (i >= 0) alerts[i] = u
      else alerts.push(u)
    }
    runtime = out.runtime
    return out
  }
  const warning = feed(s('0', T0, 91))
  assert.equal(warning.upserts[0].severity, 'warning')
  const critical = feed(s('1', T0 + MINUTE, 96))
  assert.equal(critical.upserts.length, 2)
  assert.equal(critical.upserts[0].resolution, 'escalated')
  assert.equal(critical.upserts[1].severity, 'critical')
  // Still in the release band: no churn.
  const held = feed(s('2', T0 + 2 * MINUTE, 94.5))
  assert.equal(held.upserts.length, 1)
  assert.equal(held.upserts[0].id, critical.upserts[1].id)
  assert.equal(held.upserts[0].severity, 'critical')
  const downgrade = feed(s('3', T0 + 3 * MINUTE, 91))
  assert.equal(downgrade.upserts.length, 2)
  assert.equal(downgrade.upserts[0].resolution, 'downgraded')
  assert.equal(downgrade.upserts[1].severity, 'warning')
  // Used 80 GiB / available 20 GiB is still at the warn-free boundary.
  const boundary = feed(s('4', T0 + 4 * MINUTE, 80))
  assert.equal(boundary.upserts[0].status, 'active')
  const recovered = feed(s('5', T0 + 5 * MINUTE, 78.5))
  assert.equal(recovered.upserts[0].resolution, 'recovered')
  assert.equal(runtime.lowLevel, 'normal')
  // Raise it again, then turn alerts off. Disabled is an explicit resolution.
  const second = feed(s('6', T0 + 6 * MINUTE, 91.5))
  assert.equal(second.upserts[0].severity, 'warning')
  prefs = { ...prefs, alertsEnabled: false }
  const disabled = feed(s('7', T0 + 7 * MINUTE, 99))
  assert.equal(disabled.upserts[0].resolution, 'disabled')
  assert.equal(runtime.lowLevel, 'normal')
  // A disabled period has no new alerts.
  assert.equal(feed(s('8', T0 + 8 * MINUTE, 100)).upserts.length, 0)
})

test('preference validation and alert cursor basics', () => {
  const prefs = defaultPreferences()
  assert.equal(prefs.intervalSec, 60)
  const alerts = [
    { id: 'r', status: 'resolved', startedAt: 10, updatedAt: 20 },
    { id: 'a', status: 'active', startedAt: 1, updatedAt: 3 },
  ]
  const page = alertsPage(alerts, { limit: 1, offset: 0 })
  assert.equal(page.items[0].id, 'a')
  assert.equal(page.hasMore, true)
  assert.equal(page.total, 2)
})

test('gap detection accepts scheduler jitter but flags rollback and larger spacing', () => {
  const p = defaultPreferences()
  assert.equal(isGap(s('a', 100000, 1), 100000 + 60_000, p), false)
  assert.equal(isGap(s('a', 100000, 1), 100000 + 60_000 + 1500, p), false)
  assert.equal(isGap(s('a', 100000, 1), 100000 + 10 * MINUTE, p), true)
  assert.equal(isGap(s('a', 100000, 1), 99999, p), true)
  assert.equal(isGap(null, 123, p), false)
})

test('rapidDelta never reaches across a gap or a duplicate timestamp', () => {
  const samples = [
    s('a', T0, 1, { cadenceSec: 600 }),
    s('b', T0 + 10 * MINUTE, 3, { cadenceSec: 600 }),
    s('c', T0 + 20 * MINUTE, 8, { gap: true, cadenceSec: 600 }),
  ]
  assert.equal(rapidDelta(samples, samples[1], 30).deltaBytes, 2n * BigInt(GIB))
  const afterGap = rapidDelta(samples, samples[2], 30)
  assert.equal(afterGap.deltaBytes, null)
  assert.equal(afterGap.observedMs, 0)
  const tied = [s('a', T0, 1), s('b', T0, 9)]
  assert.equal(rapidDelta(tied, tied[1], 30).deltaBytes, null)
})
