import { randomBytes } from 'node:crypto'
import {
  DAY, GIB, MAX_WATCH_SAMPLES, MAX_WATCHES, MAX_SCAN_SNAPSHOTS, SCAN_RETENTION_DAYS,
  WATCH_INTERVALS, advisorSettingsPatchSchema, advisorSettingsSchema, defaultAdvisorSettings,
  scanSnapshotSchema, watchSchema,
} from './schema.js'
import { scanStorage } from './scanner.js'
import { measureDirectory, validateWatchPath, MeasureError } from './measure.js'
import { publicGuide } from './guides.js'
import { ServiceError } from './errors.js'
import { canonicalPath, normalizeWindowsPath } from './rules.js'

const clone = (value) => JSON.parse(JSON.stringify(value))
const newId = (prefix) => `${prefix}_${randomBytes(8).toString('hex')}`

function pathLabel(path) {
  const parts = normalizeWindowsPath(path).split('\\').filter(Boolean)
  return (parts.at(-1) || '目录').slice(0, 160)
}

/**
 * Storage advisor features are an additive host capability. They share the
 * original domain, alert table and authenticated fetch dispatcher, and never
 * run a shell command supplied by a user.
 */
export class StorageAdvisor {
  constructor(host, options = {}) {
    this.host = host
    this.clock = options.clock ?? host.clock ?? (() => Date.now())
    this.platform = options.platform ?? process.platform
    this.scan = options.scan ?? scanStorage
    this.measure = options.measure ?? measureDirectory
    this.validatePath = options.validatePath ?? validateWatchPath
    this.alertId = options.alertId ?? host.alertId ?? ((kind, severity) => newId(`${kind}_${severity}`))
    this.scanRoot = normalizeWindowsPath(options.scanRoot ?? 'C:\\') || 'C:\\'
    this.concurrency = options.concurrency
    this.started = false
    this.stopped = false

    this.scans = []
    this.watches = []
    this.watchSamples = []
    this.settings = defaultAdvisorSettings()
    this.scanState = {
      status: 'idle', mode: null, startedAt: null, finishedAt: null,
      progress: null, error: null, latestId: null,
    }
    this._scanPromise = null
    this._scanAbort = null
    this._watchTimer = null
    this._watchRun = null
    this._measureAbort = null
    this._busyWatchIds = new Set()
  }

  get supported() {
    return this.platform === 'win32'
  }

  _assertSupported() {
    if (!this.supported) {
      throw new ServiceError('unsupported', '此功能仅支持 Windows 10/11；当前系统仅可使用原有的容量监控。', 501)
    }
  }

  async start() {
    if (this.started) return
    this.scansTable = this.host.store.table('scans')
    this.watchesTable = this.host.store.table('watches')
    this.watchSamplesTable = this.host.store.table('watch_samples')
    this.settingsTable = this.host.store.table('advisor_settings')
    this.scans = [...this.scansTable.entries()].map(([, value]) => value)
      .sort((a, b) => b.finishedAt - a.finishedAt || (a.id < b.id ? -1 : 1))
    this.watches = [...this.watchesTable.entries()].map(([, value]) => value)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
    this.watchSamples = [...this.watchSamplesTable.entries()].map(([, value]) => value)
      .sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : 1))
    const stored = this.settingsTable.get('current')
    if (stored) {
      const parsed = advisorSettingsSchema.safeParse({ ...defaultAdvisorSettings(), ...stored, version: 1 })
      if (parsed.success) this.settings = parsed.data
    }
    this.started = true
    this.stopped = false
    this._scheduleWatches()
  }

  async stop() {
    this.stopped = true
    if (this._watchTimer) clearTimeout(this._watchTimer)
    this._watchTimer = null
    this._scanAbort?.abort()
    this._measureAbort?.abort()
    try { await this._scanPromise } catch {}
    try { await this._watchRun } catch {}
  }

  // ---------------------------------------------------------------- scans --

  _scanView() {
    return clone(this.scanState)
  }

  _scanMeta(snapshot) {
    return {
      id: snapshot.id, mode: snapshot.mode, startedAt: snapshot.startedAt, finishedAt: snapshot.finishedAt,
      durationMs: snapshot.durationMs, totals: snapshot.totals, rulesVersion: snapshot.rulesVersion,
    }
  }

  getScanState() {
    return this._scanView()
  }

  getStorage() {
    const latest = this.scans[0] ?? null
    return {
      supported: this.supported,
      platform: this.platform,
      generatedAt: this.clock(),
      scan: this._scanView(),
      latest: latest ? clone(latest) : null,
      scans: this.scans.map((snapshot) => this._scanMeta(snapshot)),
      settings: clone(this.settings),
      watches: this.watches.map((watch) => this._watchSummary(watch)),
    }
  }

  startScan(mode = 'quick') {
    this._assertSupported()
    if (mode !== 'quick' && mode !== 'deep') throw new ServiceError('invalid-mode', '扫描模式必须是 quick 或 deep')
    if (this.scanState.status === 'running') throw new ServiceError('scan-running', '已有一次扫描正在进行', 409)
    if (this.stopped) throw new ServiceError('stopped', '插件正在停止', 503)
    const startedAt = this.clock()
    const abort = new AbortController()
    this._scanAbort = abort
    this.scanState = {
      status: 'running', mode, startedAt, finishedAt: null, progress: {
        files: 0, dirs: 0, allocatedBytes: 0, logicalBytes: 0, currentPath: this.scanRoot,
      }, error: null, latestId: this.scans[0]?.id ?? null,
    }
    const run = this._runScan(mode, startedAt, abort.signal)
    this._scanPromise = run
    run.finally(() => { if (this._scanPromise === run) this._scanPromise = null })
    return this._scanView()
  }

  async _runScan(mode, startedAt, signal) {
    try {
      const raw = await this.scan({
        root: this.scanRoot, mode, signal, concurrency: this.concurrency,
        onProgress: (progress) => {
          if (this.scanState.status === 'running') this.scanState.progress = clone(progress)
        },
      })
      if (signal.aborted) {
        const error = new Error('扫描已取消')
        error.name = 'AbortError'
        throw error
      }
      const snapshot = { id: newId('scan'), ...raw }
      const parsed = scanSnapshotSchema.safeParse(snapshot)
      if (!parsed.success) {
        throw new Error(`扫描结果未通过结构校验：${parsed.error.issues.slice(0, 3).map((i) => i.path.join('.') + ': ' + i.message).join('；')}`)
      }
      await this.scansTable.put(snapshot.id, snapshot)
      this.scans.push(snapshot)
      this.scans.sort((a, b) => b.finishedAt - a.finishedAt || (a.id < b.id ? -1 : 1))
      await this._pruneScans()
      this.scanState = {
        status: 'succeeded', mode, startedAt, finishedAt: snapshot.finishedAt,
        progress: null, error: null, latestId: snapshot.id,
      }
      return snapshot
    } catch (error) {
      if (error?.name === 'AbortError' || error?.code === 'SCAN_ABORTED' || signal.aborted) {
        this.scanState = {
          status: 'cancelled', mode, startedAt, finishedAt: this.clock(),
          progress: null, error: null, latestId: this.scans[0]?.id ?? null,
        }
      } else {
        const message = String(error?.message || error || '扫描失败').slice(0, 400)
        this.host.ctx?.logger?.warn?.('c-drive-monitor: storage scan failed', error)
        this.scanState = {
          status: 'failed', mode, startedAt, finishedAt: this.clock(),
          progress: null, error: message, latestId: this.scans[0]?.id ?? null,
        }
      }
    } finally {
      this._scanAbort = null
    }
  }

  async awaitScan() {
    if (this._scanPromise) await this._scanPromise
    return this._scanView()
  }

  async cancelScan() {
    if (this.scanState.status !== 'running') return this._scanView()
    this._scanAbort?.abort()
    await this.awaitScan()
    return this._scanView()
  }

  async _pruneScans() {
    const cutoff = this.clock() - SCAN_RETENTION_DAYS * DAY
    const remove = []
    this.scans.forEach((snapshot, index) => {
      if (snapshot.finishedAt < cutoff || index >= MAX_SCAN_SNAPSHOTS) remove.push(snapshot.id)
    })
    if (!remove.length) return
    await this.scansTable.deleteMany(remove)
    const ids = new Set(remove)
    this.scans = this.scans.filter((snapshot) => !ids.has(snapshot.id))
  }

  compareStorage(fromId, toId) {
    if (!fromId || !toId) throw new ServiceError('invalid-query', '需要 from 和 to 两个快照 id')
    const from = this.scans.find((snapshot) => snapshot.id === fromId)
    const to = this.scans.find((snapshot) => snapshot.id === toId)
    if (!from || !to) throw new ServiceError('not-found', '找不到指定的扫描快照，可能已被保留策略清理', 404)
    const totalDelta = (key) => to.totals[key] - from.totals[key]
    const compareBy = (fromItems, toItems, keyName, valueName = 'allocatedBytes') => {
      const before = new Map(fromItems.map((item) => [String(item[keyName]).toLowerCase(), item]))
      const after = new Map(toItems.map((item) => [String(item[keyName]).toLowerCase(), item]))
      const changes = []
      for (const [key, item] of before) {
        const other = after.get(key)
        if (!other) continue
        const delta = other[valueName] - item[valueName]
        if (delta !== 0) {
          changes.push({
            path: item.path ?? item.name ?? key,
            fromBytes: item[valueName], toBytes: other[valueName], deltaBytes: delta,
          })
        }
      }
      changes.sort((a, b) => Math.abs(b.deltaBytes) - Math.abs(a.deltaBytes))
      return {
        changes,
        onlyFrom: fromItems.filter((item) => !after.has(String(item[keyName]).toLowerCase())).slice(0, 100)
          .map((item) => ({ path: item.path ?? item.name ?? keyName, bytes: item[valueName] })),
        onlyTo: toItems.filter((item) => !before.has(String(item[keyName]).toLowerCase())).slice(0, 100)
          .map((item) => ({ path: item.path ?? item.name ?? keyName, bytes: item[valueName] })),
      }
    }
    return {
      from: this._scanMeta(from), to: this._scanMeta(to),
      totals: {
        allocatedBytes: totalDelta('allocatedBytes'), logicalBytes: totalDelta('logicalBytes'),
        fileCount: totalDelta('fileCount'),
      },
      files: compareBy(from.topFiles, to.topFiles, 'path'),
      dirs: compareBy(from.topDirs, to.topDirs, 'path'),
      apps: compareBy(from.apps, to.apps, 'id'),
      note: '只对两份快照中都进入前列的同一路径精确相减；仅在一份快照出现的条目不把另一份当作 0。',
    }
  }

  // --------------------------------------------------------------- guides --

  getGuide(id) {
    if (typeof id !== 'string' || id.length > 80) throw new ServiceError('invalid-query', '指南编号无效')
    const guide = publicGuide(id)
    if (!guide) throw new ServiceError('not-found', '找不到该指南', 404)
    return guide
  }

  // ------------------------------------------------------------- settings --

  getAdvisorSettings() {
    return clone(this.settings)
  }

  async updateAdvisorSettings(patch) {
    this._assertSupported()
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new ServiceError('invalid-settings', '设置必须是一个对象')
    }
    const parsed = advisorSettingsPatchSchema.safeParse(patch)
    if (!parsed.success) {
      throw new ServiceError('invalid-settings', parsed.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('；'))
    }
    const next = { ...this.settings, ...parsed.data, version: 1 }
    const validated = advisorSettingsSchema.safeParse(next)
    if (!validated.success) throw new ServiceError('invalid-settings', '增长预警设置无效')
    const previous = this.settings
    this.settings = validated.data
    try {
      await this.settingsTable.put('current', this.settings)
    } catch (error) {
      this.settings = previous
      throw new ServiceError('storage-failed', `保存增长预警设置失败：${error?.message || error}`, 500)
    }
    if (!this.settings.growthAlertsEnabled) await this.resolveWatchAlerts('disabled')
    return clone(this.settings)
  }

  // --------------------------------------------------------------- watches --

  _watchSummary(watch) {
    const samples = this._watchSamplesFor(watch.id)
    const last = samples.at(-1) ?? null
    const previous = samples.at(-2) ?? null
    const evidence = this._growthEvidence(samples, last, this.settings.growthWindowMin, watch.intervalMin)
    return {
      ...watch,
      sampleCount: samples.length,
      latestSample: last ? { t: last.t, allocatedBytes: last.allocatedBytes } : null,
      lastDeltaBytes: last && previous ? last.allocatedBytes - previous.allocatedBytes : null,
      growth: evidence ? {
        deltaBytes: evidence.delta, observedMs: evidence.observedMs,
        windowMin: this.settings.growthWindowMin,
        thresholdBytes: Math.round(this.settings.growthGiB * GIB),
        complete: true,
      } : {
        deltaBytes: null, observedMs: 0, windowMin: this.settings.growthWindowMin,
        thresholdBytes: Math.round(this.settings.growthGiB * GIB), complete: false,
      },
      nextDueAt: watch.enabled && watch.lastAttemptAt !== null
        ? watch.lastAttemptAt + watch.intervalMin * 60_000 : null,
      samples: this._downsample(samples, 120),
    }
  }

  _watchSamplesFor(id) {
    return this.watchSamples.filter((sample) => sample.watchId === id)
      .sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : 1))
  }

  _downsample(samples, limit) {
    if (samples.length <= limit) return samples.map((sample) => ({
      t: sample.t, allocatedBytes: sample.allocatedBytes, logicalBytes: sample.logicalBytes, fileCount: sample.fileCount,
    }))
    const result = []
    const step = (samples.length - 1) / (limit - 1)
    for (let i = 0; i < limit; i++) {
      const sample = samples[Math.round(i * step)]
      result.push({
        t: sample.t, allocatedBytes: sample.allocatedBytes, logicalBytes: sample.logicalBytes, fileCount: sample.fileCount,
      })
    }
    return result
  }

  listWatches() {
    return { supported: this.supported, items: this.watches.map((watch) => this._watchSummary(watch)) }
  }

  async addWatch(input) {
    this._assertSupported()
    if (this.watches.length >= MAX_WATCHES) throw new ServiceError('watch-limit', `最多监控 ${MAX_WATCHES} 个目录`)
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ServiceError('invalid-watch', '请求正文必须是一个对象')
    const intervalMin = input.intervalMin ?? 60
    if (!WATCH_INTERVALS.includes(intervalMin)) throw new ServiceError('invalid-watch', `检查间隔必须是 ${WATCH_INTERVALS.join('、')} 分钟之一`)
    let label = input.label === undefined ? '' : input.label
    if (typeof label !== 'string') throw new ServiceError('invalid-watch', '名称必须是文字')
    label = label.trim()
    if (label.length > 160 || /[\u0000-\u001f]/.test(label)) throw new ServiceError('invalid-watch', '名称最长 160 个字符，且不能包含控制字符')
    let path
    try {
      path = await this.validatePath(input.path)
    } catch (error) {
      if (error instanceof MeasureError) throw new ServiceError('invalid-watch', error.message)
      throw new ServiceError('invalid-watch', '无法验证该目录')
    }
    if (this.watches.some((watch) => canonicalPath(watch.path) === canonicalPath(path))) {
      throw new ServiceError('watch-duplicate', '这个目录已经在监控列表中', 409)
    }
    if (!label) label = pathLabel(path)
    const watch = {
      id: newId('w'), path, label, enabled: true, intervalMin, createdAt: this.clock(),
      lastAttemptAt: null, lastSuccessAt: null, lastBytes: null, lastLogicalBytes: null,
      lastFileCount: null, lastState: 'pending', lastError: null,
    }
    const parsed = watchSchema.safeParse(watch)
    if (!parsed.success) throw new ServiceError('invalid-watch', '监控设置无效')
    await this.watchesTable.put(watch.id, watch)
    this.watches.push(watch)
    this.watches.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
    this._scheduleWatches()
    return this._watchSummary(watch)
  }

  _findWatch(id) {
    const watch = this.watches.find((item) => item.id === id)
    if (!watch) throw new ServiceError('not-found', '找不到该监控目录', 404)
    return watch
  }

  async updateWatch(id, patch) {
    this._assertSupported()
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new ServiceError('invalid-watch', '请求正文必须是一个对象')
    const allowed = ['label', 'intervalMin', 'enabled']
    if (Object.keys(patch).some((key) => !allowed.includes(key))) throw new ServiceError('invalid-watch', '包含不支持的设置项')
    if (!Object.keys(patch).length) throw new ServiceError('invalid-watch', '没有需要修改的设置')
    const old = this._findWatch(id)
    const next = { ...old }
    if ('label' in patch) {
      if (typeof patch.label !== 'string') throw new ServiceError('invalid-watch', '名称必须是文字')
      const label = patch.label.trim()
      if (!label || label.length > 160 || /[\u0000-\u001f]/.test(label)) throw new ServiceError('invalid-watch', '名称必须为 1–160 个字符，且不能包含控制字符')
      next.label = label
    }
    if ('intervalMin' in patch) {
      if (!WATCH_INTERVALS.includes(patch.intervalMin)) throw new ServiceError('invalid-watch', '检查间隔不受支持')
      next.intervalMin = patch.intervalMin
    }
    if ('enabled' in patch) {
      if (typeof patch.enabled !== 'boolean') throw new ServiceError('invalid-watch', 'enabled 必须是布尔值')
      next.enabled = patch.enabled
      if (!next.enabled) next.lastState = 'paused'
      else if (next.lastState === 'paused') next.lastState = next.lastSuccessAt ? 'ok' : 'pending'
    }
    await this.watchesTable.put(id, next)
    const index = this.watches.findIndex((watch) => watch.id === id)
    this.watches[index] = next
    if (!next.enabled && old.enabled) await this.resolveWatchAlerts('disabled', id)
    this._scheduleWatches()
    return this._watchSummary(next)
  }

  async removeWatch(id) {
    this._assertSupported()
    const watch = this._findWatch(id)
    await this.resolveWatchAlerts('disabled', id)
    const sampleIds = this.watchSamples.filter((sample) => sample.watchId === id).map((sample) => sample.id)
    if (sampleIds.length) await this.watchSamplesTable.deleteMany(sampleIds)
    await this.watchesTable.deleteMany([id])
    this.watchSamples = this.watchSamples.filter((sample) => sample.watchId !== id)
    this.watches = this.watches.filter((item) => item.id !== id)
    this._scheduleWatches()
    return { ok: true, removed: id, path: watch.path }
  }

  async checkWatch(id) {
    this._assertSupported()
    const watch = this._findWatch(id)
    if (this._busyWatchIds.has(id)) throw new ServiceError('watch-busy', '该目录正在检查，请稍候', 409)
    await this._sampleWatch(watch)
    this._scheduleWatches()
    return this._watchSummary(this._findWatch(id))
  }

  _scheduleWatches() {
    if (this._watchTimer) clearTimeout(this._watchTimer)
    this._watchTimer = null
    if (!this.started || this.stopped || !this.supported) return
    const now = this.clock()
    let earliest = null
    for (const watch of this.watches) {
      if (!watch.enabled) continue
      const due = watch.lastAttemptAt === null ? now + 30 : watch.lastAttemptAt + watch.intervalMin * 60_000
      if (earliest === null || due < earliest) earliest = due
    }
    if (earliest === null) return
    const delay = Math.max(0, Math.min(earliest - now, 2_147_000_000))
    this._watchTimer = setTimeout(() => {
      this._watchTimer = null
      if (this.stopped) return
      if (!this._watchRun) {
        this._watchRun = this._drainDueWatches()
          .catch((error) => this.host.ctx?.logger?.warn?.('c-drive-monitor: watch check failed', error))
          .finally(() => { this._watchRun = null })
      }
    }, delay)
    this._watchTimer.unref?.()
  }

  async _drainDueWatches() {
    while (!this.stopped) {
      const now = this.clock()
      const due = this.watches
        .filter((watch) => watch.enabled && !this._busyWatchIds.has(watch.id) &&
          (watch.lastAttemptAt === null || watch.lastAttemptAt + watch.intervalMin * 60_000 <= now))
        .sort((a, b) => (a.lastAttemptAt ?? 0) - (b.lastAttemptAt ?? 0))[0]
      if (!due) break
      await this._sampleWatch(due)
      this._scheduleWatches()
    }
  }

  async _sampleWatch(watch) {
    this._busyWatchIds.add(watch.id)
    const attemptAt = this.clock()
    const abort = new AbortController()
    this._measureAbort = abort
    try {
      const measured = await this.measure(watch.path, { signal: abort.signal })
      if (abort.signal.aborted || this.stopped) return
      const t = this.clock()
      const sample = {
        id: newId('ws'), watchId: watch.id, t, allocatedBytes: measured.allocatedBytes,
        logicalBytes: measured.logicalBytes, fileCount: measured.fileCount,
      }
      await this.watchSamplesTable.put(sample.id, sample)
      this.watchSamples.push(sample)
      this.watchSamples.sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : 1))
      const latest = { ...watch }
      latest.lastAttemptAt = attemptAt
      latest.lastSuccessAt = t
      latest.lastBytes = measured.allocatedBytes
      latest.lastLogicalBytes = measured.logicalBytes
      latest.lastFileCount = measured.fileCount
      latest.lastState = latest.enabled ? 'ok' : 'paused'
      latest.lastError = null
      await this._putWatch(latest)
      await this._pruneWatchSamples(watch.id)
      if (latest.enabled && this.supported) {
        await this._evaluateWatchGrowth(latest, this._watchSamplesFor(watch.id), sample)
      } else {
        await this.resolveWatchAlerts('disabled', watch.id)
      }
    } catch (error) {
      if (abort.signal.aborted || this.stopped) return
      const latest = { ...watch }
      latest.lastAttemptAt = attemptAt
      latest.lastError = String(error?.message || '目录检查失败').slice(0, 400)
      latest.lastState = error?.code === 'WATCH_NOT_FOUND' ? 'missing' : error?.code === 'WATCH_LINK' ? 'unavailable' : 'error'
      try { await this._putWatch(latest) } catch (putError) {
        this.host.ctx?.logger?.warn?.('c-drive-monitor: failed to record watch state', putError)
      }
      this.host.ctx?.logger?.warn?.(`c-drive-monitor: watch check failed: ${latest.lastError}`)
    } finally {
      this._busyWatchIds.delete(watch.id)
      if (this._measureAbort === abort) this._measureAbort = null
    }
  }

  async _putWatch(watch) {
    await this.watchesTable.put(watch.id, watch)
    const index = this.watches.findIndex((item) => item.id === watch.id)
    if (index >= 0) this.watches[index] = watch
  }

  async _pruneWatchSamples(watchId) {
    const all = this._watchSamplesFor(watchId)
    const cutoff = this.clock() - this.host.preferences.retentionDays * DAY
    const keepFrom = Math.max(0, all.length - MAX_WATCH_SAMPLES)
    const remove = all.filter((sample, index) => index < keepFrom || sample.t < cutoff)
    if (!remove.length) return
    const ids = new Set(remove.map((sample) => sample.id))
    await this.watchSamplesTable.deleteMany([...ids])
    this.watchSamples = this.watchSamples.filter((sample) => !ids.has(sample.id))
  }

  _growthEvidence(samples, current, windowMin, intervalMin) {
    if (!current) return null
    const ordered = samples.filter((sample) => sample.t <= current.t)
      .sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : 1))
    const currentIndex = ordered.findIndex((sample) => sample.id === current.id)
    if (currentIndex <= 0) return null
    const windowMs = windowMin * 60_000
    const cutoff = current.t - windowMs
    let baselineIndex = -1
    for (let i = currentIndex - 1; i >= 0; i--) {
      if (ordered[i].t <= cutoff) { baselineIndex = i; break }
    }
    if (baselineIndex < 0) return null
    const tolerance = Math.max(120_000, intervalMin * 60_000 * 2)
    for (let i = baselineIndex + 1; i <= currentIndex; i++) {
      if (ordered[i].t - ordered[i - 1].t > tolerance) return null
    }
    const baseline = ordered[baselineIndex]
    return { delta: current.allocatedBytes - baseline.allocatedBytes, observedMs: current.t - baseline.t }
  }

  _diskMetrics() {
    const latest = this.host._latest?.()
    if (!latest) return { peakUsedPct: 0, peakUsedBytes: 0, minFreeBytes: 0 }
    return {
      peakUsedPct: latest.total > 0 ? latest.used / latest.total * 100 : 0,
      peakUsedBytes: latest.used, minFreeBytes: latest.available,
    }
  }

  async _evaluateWatchGrowth(watch, samples, current) {
    const active = this.host.alerts.find((alert) => alert.kind === 'watch_growth' && alert.status === 'active' && alert.watchId === watch.id) || null
    const enabled = this.host.preferences.alertsEnabled && this.settings.growthAlertsEnabled
    if (!enabled) {
      if (active) await this._saveAlertUpserts([this._resolveAlert(active, 'disabled', current.t)])
      return
    }
    const evidence = this._growthEvidence(samples, current, this.settings.growthWindowMin, watch.intervalMin)
    if (!evidence) return
    const threshold = Math.round(this.settings.growthGiB * GIB)
    const delta = evidence.delta
    if (active) {
      if (delta * 2 < threshold) {
        await this._saveAlertUpserts([this._resolveAlert(active, 'recovered', current.t)])
        return
      }
      const previousPeak = Number(active.peakDeltaBytes || active.growthBytes || '0')
      const peak = Math.max(previousPeak, delta)
      await this._saveAlertUpserts([{
        ...active,
        updatedAt: current.t,
        threshold: { windowMin: this.settings.growthWindowMin },
        growthBytes: String(Math.max(0, peak)),
        peakDeltaBytes: String(Math.max(0, peak)),
        currentDeltaBytes: String(Math.max(0, delta)),
      }])
      return
    }
    if (delta >= threshold) {
      await this._saveAlertUpserts([{
        id: this.alertId('watch_growth_warning', 'warning'),
        kind: 'watch_growth', severity: 'warning', status: 'active',
        startedAt: current.t, updatedAt: current.t, resolvedAt: null,
        ...this._diskMetrics(),
        threshold: { windowMin: this.settings.growthWindowMin },
        growthBytes: String(delta), peakDeltaBytes: String(delta), currentDeltaBytes: String(delta),
        watchId: watch.id, watchPath: watch.path,
      }])
    }
  }

  _resolveAlert(active, resolution, t) {
    return { ...active, status: 'resolved', resolution, resolvedAt: t, updatedAt: t }
  }

  async _saveAlertUpserts(upserts) {
    for (const upsert of upserts) {
      await this.host.alertsTable.put(upsert.id, upsert)
      const index = this.host.alerts.findIndex((alert) => alert.id === upsert.id)
      if (index >= 0) this.host.alerts[index] = upsert
      else this.host.alerts.push(upsert)
    }
  }

  async resolveWatchAlerts(resolution, watchId = null) {
    if (!this.host.alertsTable) return
    const t = this.clock()
    const active = this.host.alerts.filter((alert) => alert.kind === 'watch_growth' && alert.status === 'active' &&
      (watchId === null || alert.watchId === watchId))
    if (!active.length) return
    await this._saveAlertUpserts(active.map((alert) => this._resolveAlert(alert, resolution, t)))
  }

  async preferencesChanged() {
    if (!this.started || !this.supported) return
    if (!this.host.preferences.alertsEnabled) await this.resolveWatchAlerts('disabled')
    for (const watch of [...this.watches]) await this._pruneWatchSamples(watch.id)
    this._scheduleWatches()
  }
}
