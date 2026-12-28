import { randomBytes } from 'node:crypto'
import {
  DOMAIN_VERSION, MAX_CANDIDATES, MAX_SAMPLES, PROCESS_DETAIL_MS, defaultPreferences,
  domainSpec, initialRuntime, preferencesPatchSchema, validatePreferences,
} from './schema.js'
import {
  aggregateProcesses, alertsPage, buildOverview, evaluateAlerts, historyPage, isGap, selectRange,
  summarizeTodayChange,
} from './engine.js'
import { createSystemSampler } from './sampler.js'
import { ServiceError } from './errors.js'
import { StorageAdvisor } from './advisor.js'

// A failed or replaced plugin scope may leave its old async sampler behind.
// The latest successfully started service owns the single sampling lease.
const ACTIVE_SERVICE = Symbol.for('c-drive-monitor.active-service')

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function makeId(prefix) {
  return `${prefix}_${randomBytes(8).toString('hex')}`
}

/**
 * Host-side owner of the data domain, the serial sampler, alert state and all
 * read models. All writes are awaited before their in-memory mirror changes.
 */
export class MonitorService {
  constructor(ctx, {
    sampler = createSystemSampler(),
    clock = () => Date.now(),
    sampleId = () => makeId('s'),
    alertId = (kind, severity) => makeId(`${kind}_${severity}`),
    retentionSweep = 200,
    processSweep = 100,
    advisor = null,
    advisorOptions = {},
  } = {}) {
    this.ctx = ctx
    this.sampler = sampler
    this.clock = clock
    this.sampleId = sampleId
    this.alertId = alertId
    this.retentionSweep = retentionSweep
    this.processSweep = processSweep

    this.store = null
    this.samplesTable = null
    this.preferencesTable = null
    this.alertsTable = null
    this.runtimeTable = null

    this.samples = []
    this.samplesById = new Map()
    this.alerts = []
    this.preferences = defaultPreferences()
    this.runtime = initialRuntime()

    this.ready = false
    this.started = false
    this.stopped = false
    this.initError = null
    this.lastError = null
    this.lastAttemptAt = null
    this.lastSampleAt = null
    this.lastSuccessAt = null
    this.processFailureCount = 0
    this.maintenanceError = null
    this.timer = null
    this.nextDueAt = null
    this._sampling = null
    this._settingsChain = Promise.resolve()
    this.advisor = advisor ?? new StorageAdvisor(this, advisorOptions)
    this.advisorError = null
  }

  async start() {
    if (this.started) return
    const previous = globalThis[ACTIVE_SERVICE]
    if (previous && previous !== this) await previous.stop()
    this.started = true
    try {
      try {
        this.store = await this.ctx.storageDomain.open(domainSpec)
      } catch (error) {
        // DomainFacility deliberately rejects duplicate opens. Reclaim the
        // uniquely named domain after a hot reload that lost its old handle.
        if (error?.code !== 'already-open') throw error
        const orphaned = this.ctx.storageDomain.get(domainSpec.name)
        if (!orphaned) throw error
        await orphaned.close()
        this.store = await this.ctx.storageDomain.open(domainSpec)
      }
      this.samplesTable = this.store.table('samples')
      this.preferencesTable = this.store.table('preferences')
      this.alertsTable = this.store.table('alerts')
      this.runtimeTable = this.store.table('runtime')
      this._load()
      this.ready = true
      globalThis[ACTIVE_SERVICE] = this
      try {
        await this.advisor.start()
      } catch (error) {
        // The original capacity dashboard remains usable even if an additive
        // advisor table cannot be opened on an unusual storage backend.
        this.advisorError = String(error?.message || error)
        this.ctx.logger?.warn?.('c-drive-monitor: storage advisor did not start', error)
      }
      // Never block plugin activation on PowerShell/statfs. The dashboard can
      // already read persisted history while this first capture runs.
      this._scheduleNext(150)
    } catch (error) {
      this.initError = String(error?.message || error)
      try { await this.store?.close() } catch {}
      throw error
    }
  }

  _load() {
    this.samples = [...this.samplesTable.entries()].map(([, value]) => value)
      .sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    this.samplesById = new Map(this.samples.map(s => [s.id, s]))
    const storedPreferences = this.preferencesTable.get('current')
    if (storedPreferences) this.preferences = storedPreferences
    this.alerts = [...this.alertsTable.entries()].map(([, value]) => value)
    const storedRuntime = this.runtimeTable.get('current')
    if (storedRuntime) this.runtime = storedRuntime
    if (!this.runtime.lastSampleId || !this.samplesById.has(this.runtime.lastSampleId)) {
      const latest = this.samples[this.samples.length - 1]
      this.runtime = { ...this.runtime, lastSampleId: latest?.id ?? null }
    }
    // Rebuild the transient alert state from the durable active records. This
    // prevents a half-finished old shutdown from blocking a fresh evaluation.
    const activeLow = this.alerts.find(a => a.kind === 'low_space' && a.status === 'active')
    const activeRapid = this.alerts.find(a => a.kind === 'rapid_growth' && a.status === 'active')
    this.runtime = {
      ...this.runtime,
      lowLevel: activeLow?.severity ?? 'normal',
      rapidActive: Boolean(activeRapid),
    }
  }

  _scheduleNext(delayMs = null) {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.nextDueAt = null
    if (globalThis[ACTIVE_SERVICE] !== this) {
      this.stopped = true
      return
    }
    if (!this.ready || this.stopped || this.preferences.paused || this._sampling) return
    const delay = delayMs === null ? this.preferences.intervalSec * 1000 : Math.max(0, delayMs)
    this.nextDueAt = this.clock() + delay
    this.timer = setTimeout(() => {
      this.timer = null
      this.nextDueAt = null
      this._trySample('timer').catch(error => {
        this.ctx.logger?.warn?.('c-drive-monitor: scheduled sample failed', error)
      })
    }, delay)
    this.timer.unref?.()
  }

  async _trySample(source) {
    if (!this.ready || this.stopped) return { sampled: false, reason: this.stopped ? 'stopped' : 'not-ready' }
    if (source === 'timer' && this.preferences.paused) return { sampled: false, reason: 'paused' }
    if (this._sampling) return { sampled: false, reason: 'busy' }
    if (source === 'manual' && this.lastSuccessAt !== null) {
      const elapsed = this.clock() - this.lastSuccessAt
      if (elapsed >= 0 && elapsed < 3000) {
        return { sampled: false, reason: 'debounced', retryAfterMs: 3000 - elapsed }
      }
    }
    const run = this._captureAndStore(source)
    this._sampling = run
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
      this.nextDueAt = null
    }
    try {
      return await run
    } finally {
      if (this._sampling === run) this._sampling = null
      this._scheduleNext()
    }
  }

  _normalizeProcess(process) {
    if (!process || typeof process !== 'object') {
      return { state: 'degraded', candidates: [], note: '采样器没有返回进程数据' }
    }
    if (process.state === 'degraded') {
      this.processFailureCount++
      const next = { ...process, candidates: Array.isArray(process.candidates) ? process.candidates.slice(0, MAX_CANDIDATES) : [] }
      if (this.processFailureCount >= 3) {
        next.state = 'unavailable'
        next.note = `连续 ${this.processFailureCount} 次失败：${process.note || '进程采样失败'}`.slice(0, 400)
      }
      return next
    }
    this.processFailureCount = 0
    return {
      ...process,
      candidates: Array.isArray(process.candidates) ? process.candidates.slice(0, MAX_CANDIDATES) : [],
    }
  }

  async _captureAndStore(source) {
    this.lastAttemptAt = this.clock()
    let cycleError = null
    let snapshot
    try {
      snapshot = await this.sampler.capture(this.preferences)
    } catch (error) {
      const message = String(error?.message || error || 'C 盘采样失败')
      this.lastError = { message, at: this.clock() }
      this.ctx.logger?.warn?.(`c-drive-monitor: ${message}`)
      return { sampled: false, reason: 'capture-failed', error: message }
    }
    if (!snapshot || !Number.isFinite(snapshot.t) ||
      !Number.isSafeInteger(snapshot.total) || snapshot.total <= 0 ||
      !Number.isSafeInteger(snapshot.used) || snapshot.used < 0 ||
      !Number.isSafeInteger(snapshot.available) || snapshot.available < 0) {
      const message = '采样器返回了无效的容量读数'
      this.lastError = { message, at: this.clock() }
      return { sampled: false, reason: 'capture-failed', error: message }
    }
    const t = Math.trunc(snapshot.t)
    // The most recently *recorded* sample defines continuity, including when
    // the wall clock jumped backwards and the new t sorts before older rows.
    const previous = this.runtime.lastSampleId ? this.samplesById.get(this.runtime.lastSampleId) : null
    const sample = {
      id: this.sampleId(),
      t,
      total: snapshot.total,
      used: Math.min(snapshot.total, snapshot.used),
      available: snapshot.available,
      gap: isGap(previous, t, this.preferences),
      cadenceSec: this.preferences.intervalSec,
      process: this._normalizeProcess(snapshot.process),
    }
    try {
      await this.samplesTable.put(sample.id, sample)
    } catch (error) {
      const message = `保存 C 盘样本失败：${error?.message || error}`
      this.lastError = { message, at: this.clock() }
      this.ctx.logger?.warn?.(`c-drive-monitor: ${message}`)
      return { sampled: false, reason: 'storage-failed', error: message }
    }
    this.samplesById.set(sample.id, sample)
    this.samples.push(sample)
    this.samples.sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

    // Read preferences at evaluation time. A settings request that arrived
    // during the 1s capture therefore affects this very sample's alert state.
    const activeAlerts = this.alerts.filter(a => a.status === 'active')
    const evaluation = evaluateAlerts({
      preferences: this.preferences,
      runtime: this.runtime,
      sample,
      samples: this.samples,
      activeAlerts,
      makeId: (kind, severity) => this.alertId(kind, severity),
      now: t,
    })
    let alertsSaved = true
    try {
      for (const upsert of evaluation.upserts) {
        await this.alertsTable.put(upsert.id, upsert)
        const index = this.alerts.findIndex(a => a.id === upsert.id)
        if (index >= 0) this.alerts[index] = upsert
        else this.alerts.push(upsert)
      }
    } catch (error) {
      // The sample itself is durable. Surface the alert storage failure but
      // still record its runtime so the latest reading and continuity survive.
      alertsSaved = false
      cycleError = { message: `保存预警失败：${error?.message || error}`, at: this.clock() }
      this.ctx.logger?.warn?.(`c-drive-monitor: ${cycleError.message}`)
    }
    const evaluatedState = alertsSaved ? evaluation.runtime : this.runtime
    const runtime = { ...evaluatedState, lastSampleId: sample.id, updatedAt: Math.max(evaluatedState.updatedAt, this.runtime.updatedAt) }
    try {
      await this.runtimeTable.put('current', runtime)
      this.runtime = runtime
    } catch (error) {
      cycleError = { message: `保存采样状态失败：${error?.message || error}`, at: this.clock() }
      this.ctx.logger?.warn?.(`c-drive-monitor: ${cycleError.message}`)
      // The sample is already durable. Keep the in-memory alert state that
      // matches the alert records we saved and, regardless, advance the
      // continuity cursor so the next reading is compared with this sample
      // rather than its older predecessor.
      this.runtime = alertsSaved ? runtime : { ...this.runtime, lastSampleId: sample.id }
    }
    this.lastSampleAt = t
    this.lastSuccessAt = this.clock()
    this.lastError = cycleError
    if (cycleError) return { sampled: false, reason: 'storage-failed', error: cycleError.message, sampleId: sample.id }
    await this._maintenance()
    return { sampled: true, source, sampleId: sample.id, t }
  }

  async _maintenance() {
    if (!this.ready || this.stopped) return
    const now = this.clock()
    const byAge = now - this.preferences.retentionDays * 24 * 60 * 60 * 1000
    const expired = []
    for (const s of this.samples) {
      if (s.t >= byAge || expired.length >= this.retentionSweep) break
      expired.push(s.id)
    }
    let overflow = this.samples.length - expired.length - MAX_SAMPLES
    if (overflow > 0 && expired.length < this.retentionSweep) {
      for (const s of this.samples) {
        if (expired.length >= this.retentionSweep) break
        if (s.t >= byAge && !expired.includes(s.id)) {
          expired.push(s.id)
          overflow--
          if (overflow <= 0) break
        }
      }
    }
    if (expired.length) {
      try {
        await this.samplesTable.deleteMany(expired)
        const remove = new Set(expired)
        this.samples = this.samples.filter(s => !remove.has(s.id))
        for (const id of expired) this.samplesById.delete(id)
      } catch (error) {
        this.maintenanceError = `清理过期样本失败：${error?.message || error}`
        this.ctx.logger?.warn?.(`c-drive-monitor: ${this.maintenanceError}`)
        return
      }
    }
    // Process detail has its own seven-day limit even when observations are
    // retained for longer. Strip only the detail; the disk sample remains.
    const processCutoff = now - PROCESS_DETAIL_MS
    let swept = 0
    for (const sample of this.samples) {
      if (swept >= this.processSweep) break
      if (sample.t >= processCutoff || !sample.process || sample.processExpired) continue
      const { process, ...withoutProcess } = sample
      const updated = { ...withoutProcess, processExpired: true }
      try {
        await this.samplesTable.put(updated.id, updated)
      } catch (error) {
        this.maintenanceError = `清理过期进程明细失败：${error?.message || error}`
        this.ctx.logger?.warn?.(`c-drive-monitor: ${this.maintenanceError}`)
        break
      }
      const index = this.samples.indexOf(sample)
      if (index >= 0) this.samples[index] = updated
      this.samplesById.set(updated.id, updated)
      swept++
    }
    if (swept) this.maintenanceError = null
  }

  _publicSample(sample, now = this.clock()) {
    if (sample.process && sample.t < now - PROCESS_DETAIL_MS) {
      const { process, ...rest } = sample
      return { ...rest, processExpired: true }
    }
    return sample
  }

  _latest() {
    return this.runtime.lastSampleId ? this.samplesById.get(this.runtime.lastSampleId) ?? null : null
  }

  _checkRange(range) {
    if (!['1h', '6h', '24h', '7d', '30d', '90d', 'all'].includes(range)) {
      throw new ServiceError('invalid-range', `不支持的统计范围：${range}`)
    }
  }

  health() {
    const latest = this._latest()
    let state = 'starting'
    if (this.initError) state = 'error'
    else if (this.ready) state = (this.lastError || this.processFailureCount > 0) ? 'degraded' : 'ok'
    return {
      state, ready: this.ready,
      sampling: Boolean(this._sampling),
      nextDueAt: this.nextDueAt,
      lastAttemptAt: this.lastAttemptAt,
      lastSampleAt: this.lastSampleAt,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
      initError: this.initError,
      maintenanceError: this.maintenanceError,
      processFailureCount: this.processFailureCount,
      processState: latest?.process?.state ?? null,
      processNote: latest?.process?.note ?? null,
      sampleCount: this.samples.length,
      alertCount: this.alerts.length,
      activeAlertCount: this.alerts.filter(a => a.status === 'active').length,
      oldestSampleT: this.samples[0]?.t ?? null,
      paused: this.preferences.paused,
    }
  }

  _nowWithLatest() {
    const latest = this.samples[this.samples.length - 1]
    return Math.max(this.clock(), latest?.t ?? -Infinity)
  }

  overview(range = '24h') {
    this._checkRange(range)
    const now = this.clock()
    const view = buildOverview(this.samples, { range, now, intervalSec: this.preferences.intervalSec })
    const latest = this._latest()
    let latestDelta = null
    if (latest) {
      const idx = this.samples.findIndex(s => s.id === latest.id)
      if (idx > 0) latestDelta = latest.used - this.samples[idx - 1].used
    }
    return {
      generatedAt: now, range,
      preferences: clone(this.preferences),
      health: this.health(),
      latest: latest ? clone(this._publicSample(latest, now)) : null,
      latestDelta,
      todayChange: summarizeTodayChange(this.samples, now),
      stats: view.stats,
      points: view.points,
      activeAlerts: alertsPage(this.alerts.filter(a => a.status === 'active'), { limit: 10 }).items,
    }
  }

  trend(range = '24h') {
    this._checkRange(range)
    const now = this.clock()
    const view = buildOverview(this.samples, { range, now, intervalSec: this.preferences.intervalSec })
    return {
      generatedAt: now, range, requestedStart: view.requestedStart, requestedEnd: view.requestedEnd,
      stats: view.stats, points: view.points,
    }
  }

  sources(range = '24h') {
    this._checkRange(range)
    const now = this.clock()
    const picked = selectRange(this.samples, range, now)
    const aggregated = aggregateProcesses(this.samples, {
      start: picked.start, end: picked.end, now: picked.anchor,
      retentionDays: this.preferences.retentionDays,
    })
    const latest = this._latest()
    return {
      generatedAt: now, range, ...aggregated,
      intervalSec: this.preferences.intervalSec,
      currentProcess: latest?.process ? {
        state: latest.process.state, note: latest.process.note ?? null,
        observedAt: latest.t,
      } : null,
    }
  }

  history({ before = null, limit = 25, changesOnly = false } = {}) {
    if (before !== null && typeof before !== 'string') {
      throw new ServiceError('invalid-query', 'before 必须是样本游标')
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ServiceError('invalid-query', 'limit 必须在 1 到 100 之间')
    }
    let page
    try {
      page = historyPage(this.samples, { before, limit, changesOnly: Boolean(changesOnly) })
    } catch (error) {
      if (error?.code === 'invalid-cursor') throw new ServiceError('invalid-cursor', '该历史游标已过期，请重新加载')
      throw error
    }
    const now = this.clock()
    return { ...page, items: page.items.map(s => clone(this._publicSample(s, now))) }
  }

  alertHistory({ limit = 50, offset = 0 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ServiceError('invalid-query', 'limit 必须在 1 到 100 之间')
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw new ServiceError('invalid-query', 'offset 必须是非负整数')
    }
    return alertsPage(this.alerts, { limit, offset })
  }

  updatePreferences(patch) {
    const run = async () => {
      if (this.stopped) throw new ServiceError('stopped', '插件正在停止', 503)
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new ServiceError('invalid-settings', '设置必须是一个对象')
      }
      const parsed = preferencesPatchSchema.safeParse(patch)
      if (!parsed.success) {
        throw new ServiceError('invalid-settings', parsed.error.issues.map(i => i.path.join('.') + ': ' + i.message).join('；'))
      }
      const cleanPatch = parsed.data
      const next = { ...this.preferences, ...cleanPatch, version: DOMAIN_VERSION }
      const issues = validatePreferences(next)
      if (issues.length) throw new ServiceError('invalid-settings', issues.map(i => i.message).join('；'), 400, issues)
      const previous = this.preferences
      this.preferences = next
      try {
        await this.preferencesTable.put('current', next)
      } catch (error) {
        if (this.preferences === next) this.preferences = previous
        throw new ServiceError('storage-failed', `保存设置失败：${error?.message || error}`, 500)
      }
      const wasPaused = previous.paused
      if (next.paused) {
        if (this.timer) clearTimeout(this.timer)
        this.timer = null
        this.nextDueAt = null
      } else if (wasPaused || next.intervalSec !== previous.intervalSec) {
        // Changing cadence (or resuming) starts a fresh round at the new
        // interval. Do not capture a catch-up sample for paused time.
        this._scheduleNext(next.intervalSec * 1000)
      }
      try {
        await this.advisor.preferencesChanged()
      } catch (error) {
        this.ctx.logger?.warn?.('c-drive-monitor: advisor preferences refresh failed', error)
      }
      return clone(next)
    }
    const result = this._settingsChain.then(run, run)
    this._settingsChain = result.then(() => undefined, () => undefined)
    return result
  }

  async sampleNow() {
    const result = await this._trySample('manual')
    return { ...result, health: this.health(), generatedAt: this.clock() }
  }

  getPreferences() {
    return clone(this.preferences)
  }

  _readyAdvisor() {
    if (!this.advisor.started) {
      throw new ServiceError('advisor-unavailable', `存储空间体检未能启动${this.advisorError ? `：${this.advisorError}` : ''}`, 503)
    }
    return this.advisor
  }

  supportedAdvisor() {
    return this.advisor.platform === 'win32'
  }

  storageAdvisor() {
    return this.advisor
  }

  storage() {
    return this._readyAdvisor().getStorage()
  }

  scanState() {
    return this._readyAdvisor().getScanState()
  }

  startStorageScan(mode) {
    return this._readyAdvisor().startScan(mode)
  }

  awaitStorageScan() {
    return this._readyAdvisor().awaitScan()
  }

  cancelStorageScan() {
    return this._readyAdvisor().cancelScan()
  }

  compareStorage(from, to) {
    return this._readyAdvisor().compareStorage(from, to)
  }

  storageGuide(id) {
    return this._readyAdvisor().getGuide(id)
  }

  advisorSettings() {
    return this._readyAdvisor().getAdvisorSettings()
  }

  updateAdvisorSettings(patch) {
    return this._readyAdvisor().updateAdvisorSettings(patch)
  }

  listDirectoryWatches() {
    return this._readyAdvisor().listWatches()
  }

  addDirectoryWatch(input) {
    return this._readyAdvisor().addWatch(input)
  }

  updateDirectoryWatch(id, patch) {
    return this._readyAdvisor().updateWatch(id, patch)
  }

  removeDirectoryWatch(id) {
    return this._readyAdvisor().removeWatch(id)
  }

  checkDirectoryWatch(id) {
    return this._readyAdvisor().checkWatch(id)
  }

  async stop() {
    this.stopped = true
    if (globalThis[ACTIVE_SERVICE] === this) delete globalThis[ACTIVE_SERVICE]
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.nextDueAt = null
    try { await this._sampling } catch {}
    try { await this._settingsChain } catch {}
    try { await this.advisor.stop() } catch {}
    try { await this.store?.close() } catch {}
    this.store = null
  }
}

// Kept as a public re-export for the existing browser entry and tests.
export { ServiceError }
