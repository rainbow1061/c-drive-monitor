import test from 'node:test'
import assert from 'node:assert/strict'
import { MonitorService, ServiceError } from '../src/host/service.js'
import { DOMAIN_VERSION, GIB, MAX_CANDIDATES, defaultPreferences } from '../src/host/schema.js'

function memoryDomain() {
  const tables = new Map()
  let closed = false
  const hooks = { runtimePut: null }
  function table(name) {
    let records = tables.get(name)
    if (!records) tables.set(name, records = new Map())
    return {
      entries: () => [...records.entries()].map(([k, v]) => [k, structuredClone(v)]),
      get: key => records.has(key) ? structuredClone(records.get(key)) : undefined,
      put: async (key, value) => {
        if (hookFor(name)) hookFor(name)(key, value)
        if (closed) throw new Error('domain closed')
        records.set(key, structuredClone(value))
      },
      deleteMany: async keys => { for (const k of keys) records.delete(k) },
    }
  }
  const hookFor = name => name === 'runtime' && name ? hooks.runtimePut : null
  return {
    hooks, tables,
    get closed() { return closed },
    open: async () => ({
      table,
      close: async () => { closed = true },
    }),
  }
}

function harness({ initialUsed = 60 } = {}) {
  let now = 1_700_000_000_000
  const state = { used: initialUsed * GIB, name: 'alpha', bytes: '2048', processState: 'ok' }
  const sampler = {
    now,
    async capture() {
      return {
        t: now,
        total: 100 * GIB,
        used: Math.round(state.used),
        available: 100 * GIB - Math.round(state.used),
        process: state.processState === 'disabled' ? { state: 'disabled', candidates: [] } : {
          state: state.processState,
          candidates: state.name ? [{
            id: 'sha-alpha', name: state.name, publisher: 'Example Co', exe: state.name + '.exe',
            path: 'C:\\Apps\\' + state.name + '.exe', writeBytes: state.bytes,
          }] : [],
        },
      }
    },
  }
  const domain = memoryDomain()
  const ctx = {
    storageDomain: domain,
    logger: { info() {}, warn() {} },
  }
  let serial = 0
  const service = new MonitorService(ctx, {
    sampler, clock: () => now,
    sampleId: () => 's' + String(++serial).padStart(4, '0'),
    alertId: (kind, severity) => `${kind}-${severity}-${serial}`,
  })
  return {
    service, domain, state,
    advance(ms) { now += ms },
    setNow(t) { now = t },
    async ready() {
      await service.start()
      await service.updatePreferences({ paused: true })
    },
  }
}

test('service persists readings, exposes read models and debounces manual sampling', async () => {
  const h = harness()
  try {
    await h.ready()
    const first = await h.service.sampleNow()
    assert.equal(first.sampled, true)
    assert.equal(first.source, 'manual')
    assert.equal(h.service.health().sampleCount, 1)
    assert.equal(h.service.health().state, 'ok')
    const debounced = await h.service.sampleNow()
    assert.equal(debounced.sampled, false)
    assert.equal(debounced.reason, 'debounced')
    h.state.used = 61 * GIB
    h.state.name = 'beta'
    h.state.bytes = '4096'
    h.advance(61_000)
    const second = await h.service.sampleNow()
    assert.equal(second.sampled, true)
    const overview = h.service.overview('24h')
    assert.equal(overview.health.state, 'ok')
    assert.equal(overview.latest.used, 61 * GIB)
    assert.equal(overview.latestDelta, GIB)
    assert.equal(overview.todayChange.state, 'ready')
    assert.equal(overview.todayChange.delta, GIB)
    assert.equal(overview.todayChange.baselineUsed, 60 * GIB)
    assert.equal(overview.todayChange.latestUsed, 61 * GIB)
    assert.equal(overview.todayChange.sampleCount, 2)
    assert.equal(h.service.overview('1h').todayChange.delta, GIB)
    assert.equal(h.service.overview('7d').todayChange.delta, GIB)
    assert.equal(overview.stats.count, 2)
    assert.equal(overview.points.at(-1).used, 61 * GIB)
    assert.equal(h.service.history({ limit: 10 }).items.length, 2)
    assert.equal(h.service.history({ limit: 10 }).items[0].delta, GIB)
    assert.equal(h.service.trend('24h').range, '24h')
    assert.equal(h.service.alertHistory().total, 0)
    const sources = h.service.sources('24h')
    assert.equal(sources.software[0].name, 'beta')
    assert.equal(sources.software[0].writeBytes, String(2048n + 4096n))
    assert.equal(sources.currentProcess.state, 'ok')
  } finally { await h.service.stop() }
})

test('service validates settings atomically and retains them across restart', async () => {
  const h = harness()
  await h.ready()
  const before = h.service.getPreferences()
  await assert.rejects(h.service.updatePreferences({ intervalSec: 1 }), error =>
    error instanceof ServiceError && error.code === 'invalid-settings')
  await assert.rejects(h.service.updatePreferences({ warnFreeGiB: 5 }), error =>
    error instanceof ServiceError && error.code === 'invalid-settings')
  assert.deepEqual(h.service.getPreferences(), before)
  const next = await h.service.updatePreferences({ intervalSec: 120, warnFreeGiB: 25 })
  assert.equal(next.intervalSec, 120)
  assert.equal(next.warnFreeGiB, 25)
  assert.equal(h.domain.tables.get('preferences').get('current').intervalSec, 120)
  await h.service.stop()
  // Reusing a closed domain is not allowed by the real provider; open a fresh handle over the same records.
  const reopened = new MonitorService({
    storageDomain: {
      open: async () => ({
        table: name => ({
          entries: () => [...h.domain.tables.get(name).entries()].map(([k, v]) => [k, structuredClone(v)]),
          get: key => structuredClone(h.domain.tables.get(name).get(key)),
          put: async () => { throw new Error('read only') },
          deleteMany: async () => {},
        }),
        close: async () => {},
      }),
    },
    logger: { warn() {} },
  }, { sampler: { capture: async () => { throw new Error('not used') } }, clock: () => 1_800_000_000_000 })
  await reopened.start()
  try {
    assert.equal(reopened.getPreferences().intervalSec, 120)
    assert.equal(reopened.getPreferences().warnFreeGiB, 25)
  } finally { await reopened.stop() }
})

test('service keeps sample continuity when persisting the runtime cursor fails', async () => {
  const h = harness()
  try {
    await h.ready()
    await h.service.sampleNow()
    h.advance(61_000)
    h.state.used = 62 * GIB
    let failOnce = true
    h.domain.hooks.runtimePut = () => {
      if (failOnce) { failOnce = false; throw new Error('injected runtime write failure') }
    }
    const failed = await h.service.sampleNow()
    assert.equal(failed.sampled, false)
    assert.equal(failed.reason, 'storage-failed')
    assert.equal(h.service.health().sampleCount, 2)
    assert.equal(h.service.health().state, 'degraded')
    assert.equal(h.domain.tables.get('samples').size, 2)
    h.advance(61_000)
    h.state.used = 63 * GIB
    const third = await h.service.sampleNow()
    assert.equal(third.sampled, true)
    assert.equal(h.service.health().sampleCount, 3)
    assert.equal(h.service.health().state, 'ok')
    const newest = h.domain.tables.get('samples').get(third.sampleId)
    assert.equal(newest.gap, false)
    assert.equal(h.domain.tables.get('runtime').get('current').lastSampleId, third.sampleId)
  } finally { await h.service.stop() }
})

test('service stores alert transitions and resolves them when alerting is disabled', async () => {
  const h = harness({ initialUsed: 75 })
  try {
    await h.ready()
    await h.service.sampleNow()
    assert.equal(h.service.alertHistory().total, 0)
    h.advance(61_000)
    h.state.used = 91 * GIB
    await h.service.sampleNow()
    let alerts = h.service.alertHistory()
    assert.equal(alerts.total, 1)
    assert.equal(alerts.items[0].kind, 'low_space')
    assert.equal(alerts.items[0].severity, 'warning')
    assert.equal(h.service.overview('24h').activeAlerts.length, 1)
    await h.service.updatePreferences({ alertsEnabled: false })
    h.advance(61_000)
    h.state.used = 99 * GIB
    await h.service.sampleNow()
    alerts = h.service.alertHistory()
    assert.equal(alerts.total, 1)
    assert.equal(alerts.items[0].status, 'resolved')
    assert.equal(alerts.items[0].resolution, 'disabled')
    assert.equal(h.service.overview('24h').activeAlerts.length, 0)
    assert.equal(h.service.overview('24h').latest.used, 99 * GIB)
  } finally { await h.service.stop() }
})

test('service applies retention, strips only old process detail and bounds candidates', async () => {
  const h = harness()
  try {
    await h.ready()
    await h.service.sampleNow()
    await h.service.updatePreferences({ retentionDays: 1 })
    const day = 24 * 60 * 60 * 1000
    h.advance(2 * day)
    await h.service.sampleNow()
    const ids = [...h.domain.tables.get('samples').keys()]
    assert.deepEqual(ids, ['s0002'])
    assert.equal(h.service.history({ limit: 10 }).items.length, 1)
    // Keep samples for 30 days; after eight more days s0002 is retained but
    // its process detail is past the independent seven-day cutoff.
    await h.service.updatePreferences({ retentionDays: 30 })
    h.advance(8 * day)
    h.state.used = 64 * GIB
    await h.service.sampleNow()
    assert.equal(h.domain.tables.get('samples').size, 2)
    const stripped = h.domain.tables.get('samples').get('s0002')
    assert.equal(stripped.process, undefined)
    assert.equal(stripped.processExpired, true)
    assert.equal(stripped.used, 60 * GIB)
    // The current sample keeps its detail.
    assert.equal(h.domain.tables.get('samples').get('s0003').process.state, 'ok')
    // Capping process candidates is enforced even for a misbehaving sampler.
    const tooMany = {
      state: 'ok',
      candidates: Array.from({ length: MAX_CANDIDATES + 3 }, (_, i) => ({
        id: 'p' + i, name: 'p', publisher: '', exe: 'p', path: 'C:\\p', writeBytes: '1',
      })),
    }
    assert.equal(h.service._normalizeProcess(tooMany).candidates.length, MAX_CANDIDATES)
    // Three consecutive process failures surface an unavailable state rather
    // than repeatedly claiming the last good process list is current.
    h.state.processState = 'degraded'
    h.advance(60_000)
    await h.service.sampleNow()
    h.advance(60_000)
    await h.service.sampleNow()
    h.advance(60_000)
    await h.service.sampleNow()
    assert.equal(h.service.health().processState, 'unavailable')
  } finally { await h.service.stop() }
})
