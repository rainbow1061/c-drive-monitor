import test from 'node:test'
import assert from 'node:assert/strict'
import { MonitorService, ServiceError } from '../src/host/service.js'
import { GIB, defaultPreferences } from '../src/host/schema.js'

function memoryDomain() {
  const tables = new Map()
  const table = (name) => {
    let records = tables.get(name)
    if (!records) tables.set(name, records = new Map())
    return {
      entries: () => [...records.entries()].map(([k, v]) => [k, structuredClone(v)]),
      get: key => records.has(key) ? structuredClone(records.get(key)) : undefined,
      put: async (key, value) => { records.set(key, structuredClone(value)) },
      deleteMany: async keys => { for (const key of keys) records.delete(key) },
    }
  }
  return {
    tables,
    open: async () => ({ table, close: async () => {} }),
  }
}

function snapshot(mode, now, used = 20 * GIB) {
  return {
    schemaVersion: 1, mode,
    startedAt: now, finishedAt: now + 200, durationMs: 200,
    roots: ['C:\\Users'],
    totals: {
      allocatedBytes: used, logicalBytes: used, fileCount: 12, dirCount: 4,
      inaccessibleCount: 0, skippedLinks: 0, hardlinksDeduped: 0, estimatedFiles: 0,
    },
    apps: [{
      id: 'app-demo', name: 'Demo', publisher: 'Example', version: '1.0', confidence: 'confirmed',
      allocatedBytes: used, logicalBytes: used, fileCount: 12, components: [{
        path: 'C:\\Program Files\\Demo', kind: 'program', disposition: 'conditional',
        guideId: 'program-reinstall', allocatedBytes: used, logicalBytes: used, fileCount: 12,
        confidence: 'confirmed',
      }],
    }],
    topFiles: [{
      path: 'C:\\Users\\demo\\file.bin', allocatedBytes: used, logicalBytes: used,
      estimated: false, mtime: now, ownerId: null,
    }],
    topDirs: [{
      path: 'C:\\Users\\demo', allocatedBytes: used, logicalBytes: used, fileCount: 12,
    }],
    findings: [{
      id: 'finding-demo', path: 'C:\\Program Files\\Demo', kind: 'program', disposition: 'conditional',
      guideId: 'program-reinstall', allocatedBytes: used, logicalBytes: used, fileCount: 12,
      confidence: 'confirmed', appId: 'app-demo', appName: 'Demo', reason: '示例应用',
    }],
    rulesVersion: 'test-rules',
  }
}

async function harness({ platform = 'win32', scan, measure, validatePath } = {}) {
  let now = 1_800_000_000_000
  let serial = 0
  const sampler = {
    now,
    async capture() {
      return {
        t: now, total: 100 * GIB, used: 50 * GIB, available: 50 * GIB,
        process: { state: 'ok', candidates: [] },
      }
    },
  }
  const service = new MonitorService({ storageDomain: memoryDomain(), logger: { warn() {} } }, {
    sampler,
    clock: () => now,
    sampleId: () => `s${++serial}`,
    alertId: (kind, severity) => `${kind}-${severity}-${++serial}`,
    advisorOptions: {
      platform, clock: () => now,
      scan, measure, validatePath,
      alertId: (kind, severity) => `${kind}-${severity}-${++serial}`,
    },
  })
  return {
    service, platform,
    advance(ms) { now += ms },
    async ready() {
      await service.start()
      await service.updatePreferences({ paused: true })
      // These tests invoke checks explicitly; keep wall-clock timers out of the assertions.
      service.advisor._scheduleWatches = () => {}
    },
  }
}

test('storage scan lifecycle, comparison, guide lookup and advisor settings persistence', async () => {
  let generation = 0
  const calls = []
  const h = await harness({
    async scan(options) {
      calls.push(options.mode)
      options.onProgress?.({ files: 3, dirs: 1, allocatedBytes: 3, logicalBytes: 3, currentPath: 'C:\\Users' })
      generation += 1
      return snapshot(options.mode, 1_800_000_000_000 + generation * 1000, generation * 10 * GIB)
    },
  })
  try {
    await h.ready()
    assert.equal(h.service.supportedAdvisor(), true)
    const initial = h.service.storage()
    assert.equal(initial.latest, null)
    assert.equal(initial.scan.status, 'idle')
    assert.deepEqual(initial.settings, { version: 1, growthAlertsEnabled: true, growthGiB: 2, growthWindowMin: 1440 })

    const started = h.service.startStorageScan('quick')
    assert.equal(started.status, 'running')
    const finished = await h.service.awaitStorageScan()
    assert.equal(finished.status, 'succeeded')
    assert.equal(finished.latestId, h.service.storage().latest.id)
    assert.deepEqual(calls, ['quick'])
    assert.equal(h.service.storage().latest.totals.allocatedBytes, 10 * GIB)
    assert.equal(h.service.storage().latest.topDirs[0].path, 'C:\\Users\\demo')
    assert.equal(h.service.storage().latest.apps[0].name, 'Demo')

    h.service.startStorageScan('deep')
    await h.service.awaitStorageScan()
    const storage = h.service.storage()
    assert.equal(storage.latest.mode, 'deep')
    assert.equal(storage.scans.length, 2)
    const [to, from] = storage.scans
    const compared = h.service.compareStorage(from.id, to.id)
    assert.equal(compared.totals.allocatedBytes, 10 * GIB)
    assert.deepEqual(compared.files.changes[0], {
      path: 'C:\\Users\\demo\\file.bin', fromBytes: 10 * GIB, toBytes: 20 * GIB, deltaBytes: 10 * GIB,
    })

    assert.equal(h.service.storageGuide('user-folders').id, 'user-folders')
    assert.throws(() => h.service.storageGuide('not-a-guide'), error => error instanceof ServiceError && error.code === 'not-found')
    assert.throws(() => h.service.compareStorage(from.id, 'missing'), error => error instanceof ServiceError && error.code === 'not-found')
    assert.throws(() => h.service.startStorageScan('invalid'), error => error instanceof ServiceError && error.code === 'invalid-mode')

    await assert.rejects(
      h.service.updateAdvisorSettings({ growthGiB: 0 }),
      error => error instanceof ServiceError && error.code === 'invalid-settings',
    )
    assert.equal(h.service.advisorSettings().growthGiB, 2)
    const saved = await h.service.updateAdvisorSettings({ growthGiB: 0.5, growthWindowMin: 30, growthAlertsEnabled: false })
    assert.deepEqual(saved, { version: 1, growthAlertsEnabled: false, growthGiB: 0.5, growthWindowMin: 30 })
    assert.equal(h.service.storage().settings.growthGiB, 0.5)
  } finally { await h.service.stop() }
})

test('storage scan surfaces failures, honours cancellation, and is gated to Windows', async () => {
  const h = await harness({
    async scan({ signal }) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 100)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          const error = new Error('cancelled')
          error.name = 'AbortError'
          reject(error)
        }, { once: true })
      })
      return snapshot('quick', 0)
    },
  })
  const failed = await harness({ async scan() { throw new Error('disk unavailable') } })
  const linux = await harness({ platform: 'linux' })
  try {
    await h.ready()
    h.service.startStorageScan('quick')
    const cancelled = await h.service.cancelStorageScan()
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(h.service.storage().latest, null)

    await failed.ready()
    failed.service.startStorageScan('quick')
    const state = await failed.service.awaitStorageScan()
    assert.equal(state.status, 'failed')
    assert.match(state.error, /disk unavailable/)

    await linux.ready()
    assert.equal(linux.service.supportedAdvisor(), false)
    assert.throws(() => linux.service.startStorageScan('quick'), error => error instanceof ServiceError && error.code === 'unsupported' && error.status === 501)
    await assert.rejects(linux.service.updateAdvisorSettings({ growthGiB: 1 }), error => error instanceof ServiceError && error.code === 'unsupported')
  } finally {
    await Promise.all([h.service.stop(), failed.service.stop(), linux.service.stop()])
  }
})

test('directory watches record samples, raise and recover growth alerts, and can be managed', async () => {
  let bytes = 10 * GIB
  let measurements = 0
  const h = await harness({
    scan: async () => snapshot('quick', 0),
    validatePath: async value => value,
    measure: async () => {
      measurements += 1
      return { allocatedBytes: bytes, logicalBytes: bytes, fileCount: measurements }
    },
  })
  try {
    await h.ready()
    const watch = await h.service.addDirectoryWatch({ path: 'C:\\Data\\Growing', label: '项目缓存', intervalMin: 60 })
    assert.equal(watch.label, '项目缓存')
    assert.equal(watch.lastState, 'pending')
    await assert.rejects(
      h.service.addDirectoryWatch({ path: 'C:\\Data\\Growing', label: '重复' }),
      error => error instanceof ServiceError && error.code === 'watch-duplicate',
    )
    await assert.rejects(
      h.service.addDirectoryWatch({ path: 'C:\\Data\\Other', intervalMin: 30 }),
      error => error instanceof ServiceError && error.code === 'invalid-watch',
    )

    await h.service.updateAdvisorSettings({ growthGiB: 0.5, growthWindowMin: 30 })
    let checked = await h.service.checkDirectoryWatch(watch.id)
    assert.equal(checked.sampleCount, 1)
    assert.equal(checked.lastState, 'ok')
    assert.equal(checked.growth.complete, false)
    assert.equal(h.service.alertHistory().total, 0)

    h.advance(30 * 60_000)
    bytes = 11 * GIB
    checked = await h.service.checkDirectoryWatch(watch.id)
    assert.equal(checked.sampleCount, 2)
    assert.equal(checked.growth.complete, true)
    assert.equal(checked.growth.deltaBytes, GIB)
    let alerts = h.service.alertHistory()
    assert.equal(alerts.total, 1)
    assert.equal(alerts.items[0].kind, 'watch_growth')
    assert.equal(alerts.items[0].status, 'active')
    assert.equal(alerts.items[0].watchId, watch.id)
    assert.equal(alerts.items[0].growthBytes, String(GIB))

    h.advance(30 * 60_000)
    bytes = Math.round(11.1 * GIB)
    checked = await h.service.checkDirectoryWatch(watch.id)
    assert.equal(checked.growth.deltaBytes, Math.round(0.1 * GIB))
    alerts = h.service.alertHistory()
    assert.equal(alerts.items[0].status, 'resolved')
    assert.equal(alerts.items[0].resolution, 'recovered')

    const paused = await h.service.updateDirectoryWatch(watch.id, { enabled: false, intervalMin: 360 })
    assert.equal(paused.enabled, false)
    assert.equal(paused.lastState, 'paused')
    assert.equal(paused.intervalMin, 360)
    const renamed = await h.service.updateDirectoryWatch(watch.id, { label: '新名称' })
    assert.equal(renamed.label, '新名称')
    assert.equal(renamed.enabled, false)
    const removed = await h.service.removeDirectoryWatch(watch.id)
    assert.equal(removed.ok, true)
    assert.equal(h.service.listDirectoryWatches().items.length, 0)
    assert.equal(measurements, 3)
  } finally { await h.service.stop() }
})
