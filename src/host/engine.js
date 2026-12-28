import {
  DAY, GIB, HOUR, MAX_CANDIDATES, MAX_TREND_POINTS, MINUTE, PROCESS_DETAIL_MS,
  RANGE_IDS, RANGE_MS, SEC,
} from './schema.js'

export const EMPTY_PROCESS = Object.freeze({ state: 'unavailable', candidates: [] })

/** Chronological true-time order; id only breaks ties so the order is total. */
export function sortSamples(samples) {
  return [...samples].sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export function gapThresholdMs(cadenceSec, currentIntervalSec) {
  const cadence = Math.max(cadenceSec || 0, currentIntervalSec || 0)
  return Math.max(2 * MINUTE, cadence * SEC * 2)
}

/**
 * An interruption is either a wall-clock rollback or a spacing larger than the
 * normal scheduler jitter at the prior/current cadence. It is recorded on the
 * *later* sample, which starts a new continuous picture/chart segment.
 */
export function isGap(previous, now, preferences) {
  if (!previous) return false
  const dt = now - previous.t
  if (dt < 0) return true
  return dt > gapThresholdMs(previous.cadenceSec, preferences.intervalSec)
}

export function selectRange(samplesInput, rangeId, now) {
  if (!RANGE_IDS.includes(rangeId)) throw new Error(`unsupported range: ${rangeId}`)
  const all = sortSamples(samplesInput)
  const latestT = all.length ? all[all.length - 1].t : -Infinity
  const anchor = Math.max(now, latestT)
  const durationMs = RANGE_MS[rangeId]
  const start = durationMs === null ? (all.length ? all[0].t : anchor) : anchor - durationMs
  const selected = all.filter(s => s.t >= start && s.t <= anchor)
  return { anchor, start, end: anchor, selected }
}

function roundGauge(points) {
  const first = points[0]
  const last = points[points.length - 1]
  return {
    t: last.t, used: last.used, available: last.available,
    minUsed: Math.min(...points.map(p => p.used)),
    maxUsed: Math.max(...points.map(p => p.used)),
    count: points.length, gap: first.gap,
  }
}

/**
 * Preserve real points while the number is small. For dense history, build
 * time buckets which carry their first/last value, inner min/max, sample count,
 * and the gap flag of the bucket's first sample. First and newest samples are
 * kept separately. A gap always starts a fresh bucket so no line crosses it.
 */
export function downsampleTrend(samples, start, end, maxPoints = MAX_TREND_POINTS) {
  if (samples.length <= maxPoints) return samples.map(s => ({
    t: s.t, used: s.used, available: s.available, minUsed: s.used, maxUsed: s.used,
    count: 1, gap: s.gap,
  }))
  if (maxPoints < 4 || end <= start) {
    const picked = [samples[0], samples[samples.length - 1]]
    return [...new Map(picked.map(s => [s.id, roundGauge([s])])).values()]
  }
  const interior = samples.slice(1, -1)
  const gapCount = interior.reduce((n, s) => n + (s.gap ? 1 : 0), 0)
  const bucketBudget = Math.max(1, maxPoints - 2 - Math.min(gapCount, maxPoints - 3))
  const width = (end - start) / bucketBudget
  const buckets = []
  let current = null
  for (const s of interior) {
    const slot = Math.max(0, Math.min(bucketBudget - 1, Math.floor((s.t - start) / width)))
    if (!current || current.slot !== slot || s.gap) {
      current = { slot, points: [] }
      buckets.push(current)
    }
    current.points.push(s)
  }
  const merged = []
  for (const bucket of buckets) {
    const gauge = roundGauge(bucket.points)
    // Separate interior buckets with the same slot can only exist because of a
    // gap, so the gap flag on `gauge` is exactly the discontinuity marker.
    merged.push(gauge)
  }
  const output = [roundGauge([samples[0]]), ...merged, roundGauge([samples[samples.length - 1]])]
  if (output.length <= maxPoints) return output
  // Pathological interruption density: retain as many boundaries as fit.
  const reduced = []
  const take = maxPoints - 2
  const startIdx = output[0]
  const endIdx = output[output.length - 1]
  for (let i = 1; i <= take; i++) {
    reduced.push(output[1 + Math.floor(i * (output.length - 2) / take)])
  }
  return [startIdx, ...reduced, endIdx]
}

/**
 * Statistics are computed from raw samples. Net change and extrema include
 * every displayed value; rate/max-increase only use adjacent, non-gap pairs.
 */
export function summarizeTrend(samples, { start, end, intervalSec = 60 }) {
  if (samples.length === 0) {
    return {
      count: 0, firstT: null, lastT: null, startUsed: null, endUsed: null, startAvailable: null,
      endAvailable: null, delta: 0, minUsed: null, maxUsed: null, maxSingleIncrease: null,
      gapCount: 0, continuousMs: 0, continuousDelta: 0, avgNetBytesPerHour: null,
      etaHours: null, etaReason: 'no_data',
    }
  }
  let minUsed = samples[0].used
  let maxUsed = samples[0].used
  let maxSingleIncrease = null
  let gapCount = 0
  let continuousMs = 0
  let continuousDelta = 0
  let continuousPairs = 0
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]
    minUsed = Math.min(minUsed, s.used)
    maxUsed = Math.max(maxUsed, s.used)
    if (s.gap) gapCount++
    if (i === 0) continue
    const p = samples[i - 1]
    const dt = s.t - p.t
    if (s.gap || dt <= 0) continue
    const diff = s.used - p.used
    if (diff > 0) maxSingleIncrease = Math.max(maxSingleIncrease ?? 0, diff)
    continuousMs += dt
    continuousDelta += diff
    continuousPairs++
  }
  const first = samples[0]
  const last = samples[samples.length - 1]
  const minContinuous = Math.max(10 * MINUTE, intervalSec * SEC * 2)
  let avgNetBytesPerHour = null
  let etaHours = null
  let etaReason = 'no_data'
  if (continuousPairs > 0 && continuousMs >= minContinuous) {
    const rate = continuousDelta / continuousMs * HOUR
    avgNetBytesPerHour = rate
    if (rate > 0) {
      etaHours = last.available / rate
      etaReason = 'ok'
    } else {
      etaReason = 'not_growing'
    }
  } else if (continuousPairs > 0) {
    etaReason = 'insufficient_continuous_data'
  }
  return {
    count: samples.length, firstT: first.t, lastT: last.t,
    startUsed: first.used, endUsed: last.used,
    startAvailable: first.available, endAvailable: last.available,
    delta: last.used - first.used, minUsed, maxUsed, maxSingleIncrease, gapCount,
    continuousMs, continuousDelta, avgNetBytesPerHour, etaHours, etaReason,
  }
}

/**
 * The day is a local calendar day, not a rolling 24-hour window. The first
 * sample is only a baseline: claiming "no change" before a second reading
 * exists would hide that today's comparison has not started yet.
 */
export function summarizeTodayChange(samplesInput, now) {
  const today = new Date(now)
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime()
  const samples = sortSamples(samplesInput).filter(sample => sample.t >= start && sample.t < end)
  const first = samples[0]
  const last = samples[samples.length - 1]
  if (!first) {
    return {
      state: 'no_samples', delta: null, baselineAt: null, baselineUsed: null,
      latestAt: null, latestUsed: null, sampleCount: 0,
    }
  }
  return {
    state: samples.length > 1 ? 'ready' : 'baseline',
    delta: samples.length > 1 ? last.used - first.used : null,
    baselineAt: first.t, baselineUsed: first.used, latestAt: last.t,
    latestUsed: last.used, sampleCount: samples.length,
  }
}

export function buildOverview(samples, { range, now, intervalSec = 60 }) {
  const picked = selectRange(samples, range, now)
  const stats = summarizeTrend(picked.selected, {
    start: picked.start, end: picked.end, intervalSec,
  })
  stats.requestedStart = picked.start
  stats.requestedEnd = picked.end
  if (picked.selected.length) {
    stats.actualStart = picked.selected[0].t
    stats.actualEnd = picked.selected[picked.selected.length - 1].t
  } else {
    stats.actualStart = null
    stats.actualEnd = null
  }
  return {
    range, requestedStart: picked.start, requestedEnd: picked.end, stats,
    points: downsampleTrend(picked.selected, picked.start, picked.end),
  }
}

/** Aggregate only the stored per-cycle top candidates; this is never a
 * complete process-write total and never pretends to be volume attribution. */
export function aggregateProcesses(samples, { start, end, now, retentionDays = 7 }) {
  const detailWindow = Math.min(PROCESS_DETAIL_MS, retentionDays * DAY)
  const cutoff = Math.max(0, now - detailWindow)
  const effectiveStart = Math.max(start ?? -Infinity, cutoff)
  const relevant = samples.filter(s => s.t >= effectiveStart && s.t <= end)
  const byId = new Map()
  let candidateSamples = 0
  let totalCandidateBytes = 0n
  for (const s of relevant) {
    if (!s.process) continue
    if (s.process.candidates.length) candidateSamples++
    for (const c of s.process.candidates) {
      const amount = BigInt(c.writeBytes)
      totalCandidateBytes += amount
      const row = byId.get(c.id) || {
        id: c.id, name: c.name, publisher: c.publisher, exe: c.exe, path: c.path,
        bytes: 0n, sampleCount: 0, lastActiveAt: 0,
      }
      row.bytes += amount
      row.sampleCount++
      if (s.t >= row.lastActiveAt) {
        row.lastActiveAt = s.t
        if (c.name) row.name = c.name
        if (c.publisher) row.publisher = c.publisher
        row.exe = c.exe || row.exe
        row.path = c.path || row.path
      }
      byId.set(c.id, row)
    }
  }
  const software = [...byId.values()]
    .sort((a, b) => (a.bytes === b.bytes ? a.name.localeCompare(b.name) : a.bytes > b.bytes ? -1 : 1))
    .map(({ bytes, ...r }) => ({ ...r, writeBytes: bytes.toString() }))
  const withProcess = relevant.filter(s => s.process)
  const first = relevant.length ? relevant[0] : null
  const last = relevant.length ? relevant[relevant.length - 1] : null
  const detailLimited = start !== null && start !== undefined && start < cutoff && now > cutoff
  return {
    software, totalCandidateBytes: totalCandidateBytes.toString(),
    coverage: {
      rangeStart: start, rangeEnd: end, detailCutoff: cutoff, effectiveStart: effectiveStart === -Infinity ? null : effectiveStart,
      detailFrom: effectiveStart === -Infinity ? null : effectiveStart,
      firstSampleT: first?.t ?? null, lastSampleT: last?.t ?? null,
      sampleCount: relevant.length, processSampleCount: withProcess.length, candidateSamples,
      limited: detailLimited, detailDays: detailWindow / DAY,
      maxPerCycle: MAX_CANDIDATES, perCycleTopOnly: true,
    },
    disk: relevant.length ? {
      from: first.t, to: last.t, startUsed: first.used, endUsed: last.used,
      delta: last.used - first.used,
    } : null,
  }
}

/** Cursor pagination in real-time display order. `delta` compares a row to the
 * immediately preceding actual sample, even if a gap separates them. */
export function historyPage(samplesInput, { before = null, limit = 25, changesOnly = false, maxLimit = 100 }) {
  const sorted = sortSamples(samplesInput)
  const safeLimit = Math.max(1, Math.min(maxLimit, Number.isInteger(limit) ? limit : 25))
  const indexById = new Map(sorted.map((s, i) => [s.id, i]))
  if (before !== null && !indexById.has(before)) {
    const error = new Error('history cursor no longer exists')
    error.code = 'invalid-cursor'
    throw error
  }
  let i = before === null ? sorted.length - 1 : indexById.get(before) - 1
  const items = []
  let hasMore = false
  for (; i >= 0; i--) {
    const s = sorted[i]
    const prev = sorted[i - 1]
    const delta = prev ? s.used - prev.used : null
    if (changesOnly && !(s.gap || (delta !== null && delta !== 0))) continue
    if (items.length >= safeLimit) {
      hasMore = true
      break
    }
    items.push({ ...s, delta })
  }
  return {
    items, limit: safeLimit, changesOnly,
    nextCursor: hasMore && items.length ? items[items.length - 1].id : null,
    hasMore,
  }
}

export function alertsPage(alerts, { limit = 50, offset = 0 } = {}) {
  const safeLimit = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 50))
  const safeOffset = Math.max(0, Number.isInteger(offset) ? offset : 0)
  const sorted = [...alerts].sort((a, b) => {
    const active = Number(b.status === 'active') - Number(a.status === 'active')
    return active || b.startedAt - a.startedAt || b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1)
  })
  return {
    items: sorted.slice(safeOffset, safeOffset + safeLimit),
    total: sorted.length, offset: safeOffset, limit: safeLimit,
    hasMore: safeOffset + safeLimit < sorted.length,
  }
}

/**
 * Find the trailing uninterrupted segment ending at the current sample. The
 * gap flag on a later sample breaks the link to its predecessor, as does a
 * non-positive wall-clock difference (rollback / duplicate timestamp).
 */
export function trailingContinuousSegment(samplesSorted, currentId) {
  const index = samplesSorted.findIndex(s => s.id === currentId)
  if (index < 0) return []
  const segment = [samplesSorted[index]]
  let i = index
  while (i > 0) {
    const later = samplesSorted[i]
    if (later.gap) break
    const prev = samplesSorted[i - 1]
    const dt = later.t - prev.t
    if (dt <= 0) break
    // Defensive for manually migrated records with a missing/legacy gap flag.
    if (dt > Math.max(gapThresholdMs(prev.cadenceSec, later.cadenceSec), gapThresholdMs(later.cadenceSec, prev.cadenceSec))) break
    segment.unshift(prev)
    i--
  }
  return segment
}

export function rapidDelta(samplesSorted, current, windowMin) {
  const tail = trailingContinuousSegment(samplesSorted, current.id)
  if (tail.length < 2) return { tail, deltaBytes: null, observedMs: 0 }
  const windowMs = windowMin * MINUTE
  const cutoff = current.t - windowMs
  const window = tail.filter(s => s.t >= cutoff)
  if (window.length < 2) return { tail: window, deltaBytes: null, observedMs: 0 }
  const first = window[0]
  return {
    tail: window,
    deltaBytes: BigInt(current.used) - BigInt(first.used),
    observedMs: current.t - first.t,
  }
}

function alertBase(sample, kind, severity, threshold, makeId) {
  return {
    id: makeId(kind, severity, sample.t),
    kind, severity, status: 'active',
    startedAt: sample.t, updatedAt: sample.t, resolvedAt: null,
    peakUsedPct: sample.used / sample.total * 100,
    peakUsedBytes: sample.used, minFreeBytes: sample.available,
    threshold,
  }
}

function resolveAlert(active, resolution, t) {
  return { ...active, status: 'resolved', resolution, resolvedAt: t, updatedAt: t }
}

function updateMetrics(active, sample) {
  return {
    ...active,
    updatedAt: sample.t,
    peakUsedPct: Math.max(active.peakUsedPct, sample.used / sample.total * 100),
    peakUsedBytes: Math.max(active.peakUsedBytes, sample.used),
    minFreeBytes: Math.min(active.minFreeBytes, sample.available),
  }
}

/**
 * Evaluate both alert families after a new sample. Returns immutable upserts
 * only for records that changed. No event is created merely by reviewing an
 * unchanged active state, and resolved records are never rewritten.
 *
 * `makeId(kind, severity, t)` supplies a collision-free ID in the service.
 */
export function evaluateAlerts({ preferences, runtime, sample, samples, activeAlerts, makeId, now = sample.t }) {
  const upserts = []
  let nextRuntime = { ...runtime, updatedAt: sample.t }
  const lowActive = activeAlerts.find(a => a.kind === 'low_space' && a.status === 'active') || null
  const rapidActive = activeAlerts.find(a => a.kind === 'rapid_growth' && a.status === 'active') || null
  const alertsEnabled = preferences.alertsEnabled
  const lowEnabled = alertsEnabled && preferences.lowSpaceEnabled
  const rapidEnabled = alertsEnabled && preferences.rapidEnabled

  // ---- Low free space / high utilization, with release hysteresis ----------
  let nextLow = 'normal'
  if (lowEnabled) {
    const warnFree = preferences.warnFreeGiB * GIB
    const critFree = preferences.critFreeGiB * GIB
    const pct = sample.used / sample.total * 100
    const criticalRaw = pct >= preferences.critUsedPct || sample.available <= critFree
    const warningRaw = pct >= preferences.warnUsedPct || sample.available <= warnFree
    const clearCrit = pct < preferences.critUsedPct - 1 && sample.available > critFree + Math.max(128 * 1024 ** 2, critFree * 0.05)
    const clearWarn = pct < preferences.warnUsedPct - 1 && sample.available > warnFree + Math.max(128 * 1024 ** 2, warnFree * 0.05)
    const prev = runtime.lowLevel
    if (criticalRaw) nextLow = 'critical'
    else if (warningRaw) nextLow = prev === 'critical' && !clearCrit ? 'critical' : 'warning'
    else if (prev === 'critical') nextLow = clearCrit ? (clearWarn ? 'normal' : 'warning') : 'critical'
    else if (prev === 'warning') nextLow = clearWarn ? 'normal' : 'warning'
    else nextLow = 'normal'
  }
  nextRuntime.lowLevel = nextLow
  if (!lowEnabled) {
    if (lowActive) upserts.push(resolveAlert(lowActive, 'disabled', sample.t))
  } else if (nextLow === 'normal') {
    if (lowActive) upserts.push(resolveAlert(lowActive, 'recovered', sample.t))
  } else {
    const threshold = nextLow === 'critical'
      ? { freeGiB: preferences.critFreeGiB, usedPct: preferences.critUsedPct }
      : { freeGiB: preferences.warnFreeGiB, usedPct: preferences.warnUsedPct }
    if (!lowActive) {
      upserts.push({ ...alertBase(sample, 'low_space', nextLow, threshold, makeId), threshold })
    } else if (lowActive.severity === nextLow) {
      upserts.push({ ...updateMetrics(lowActive, sample), threshold })
    } else {
      upserts.push(resolveAlert(lowActive, nextLow === 'critical' ? 'escalated' : 'downgraded', sample.t))
      upserts.push({ ...alertBase(sample, 'low_space', nextLow, threshold, makeId), threshold })
    }
  }

  // ---- Rapid net growth within a rolling uninterrupted window ---------------
  if (!rapidEnabled) {
    if (rapidActive) upserts.push(resolveAlert(rapidActive, 'disabled', sample.t))
    nextRuntime.rapidActive = false
  } else {
    const thresholdBytes = BigInt(Math.max(1, Math.round(preferences.rapidGiB * GIB)))
    const windowMs = preferences.rapidWindowMin * MINUTE
    const measured = rapidDelta(samples, sample, preferences.rapidWindowMin)
    const delta = measured.deltaBytes
    const hasEvidence = delta !== null
    const threshold = { rapidGiB: preferences.rapidGiB, windowMin: preferences.rapidWindowMin }
    if (rapidActive) {
      const belowHalf = hasEvidence && delta * 2n < thresholdBytes
      // An active alert is allowed to recover only after observing a complete
      // uninterrupted window. So a restart/sleep first has to rebuild evidence.
      if (belowHalf && measured.observedMs >= windowMs) {
        upserts.push(resolveAlert(rapidActive, 'recovered', sample.t))
        nextRuntime.rapidActive = false
      } else if (hasEvidence) {
        const previousPeak = BigInt(rapidActive.peakDeltaBytes || '0')
        const peak = delta > previousPeak ? delta : previousPeak
        upserts.push({
          ...updateMetrics(rapidActive, sample),
          threshold,
          currentDeltaBytes: delta.toString(),
          peakDeltaBytes: peak.toString(),
        })
        nextRuntime.rapidActive = true
      } else {
        // Not enough continuous evidence after a restart/gap: keep it active
        // and do not invent a recovery or a peak.
        nextRuntime.rapidActive = true
      }
    } else if (hasEvidence && measured.observedMs >= windowMs && delta >= thresholdBytes) {
      nextRuntime.rapidActive = true
      upserts.push({
        ...alertBase(sample, 'rapid_growth', 'warning', threshold, makeId),
        peakDeltaBytes: delta.toString(),
        currentDeltaBytes: delta.toString(),
      })
    } else {
      nextRuntime.rapidActive = false
    }
  }
  return { upserts, runtime: nextRuntime }
}

/** Formatting helpers shared by tests/diagnostics; the browser formats its own. */
export function formatBytes(bytes, digits = 1) {
  if (!Number.isFinite(bytes)) return '—'
  const abs = Math.abs(bytes)
  if (abs < 1024) return `${Math.round(bytes)} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let value = bytes / 1024
  let i = 0
  while (Math.abs(value) >= 1024 && i < units.length - 1) { value /= 1024; i++ }
  return `${value.toFixed(digits)} ${units[i]}`
}
