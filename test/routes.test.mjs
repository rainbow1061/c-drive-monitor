import test from 'node:test'
import assert from 'node:assert/strict'
import { registerRoutes } from '../src/host/routes.js'
import { ServiceError } from '../src/host/service.js'

function routesFixture() {
  const entries = []
  const calls = []
  const service = {
    overview: range => ({ route: 'overview', range }),
    trend: range => ({ route: 'trend', range }),
    sources: range => ({ route: 'sources', range }),
    history: input => ({ route: 'history', ...input }),
    alertHistory: input => ({ route: 'alerts', ...input }),
    getPreferences: () => ({ route: 'getPreferences' }),
    updatePreferences: patch => {
      calls.push(['updatePreferences', patch])
      if (patch.intervalSec === 1) throw new ServiceError('invalid-preferences', 'interval too small', 400, { intervalSec: 'too small' })
      return { ...patch }
    },
    sampleNow: async () => { calls.push(['sampleNow']); return { sampled: true, sampleId: 's0001' } },
  }
  const disposed = []
  const dispose = registerRoutes({}, service, {
    register: options => {
      entries.push(options)
      return () => disposed.push(options.path + ':' + options.methods.join(','))
    },
  })
  const get = path => entries.find(entry => entry.path === path && entry.methods.includes('GET'))
  return { entries, calls, disposed, dispose, get }
}

test('routes register exact owner-authenticated paths and validate queries', async () => {
  const fixture = routesFixture()
  assert.equal(fixture.entries.length, 18)
  assert.equal(new Set(fixture.entries.map(entry => entry.path)).size, 18)
  assert.ok(fixture.entries.every(entry => entry.path.startsWith('/api/cdrive-monitor/')))
  assert.ok(fixture.entries.every(entry => entry.requestBody === 'buffered'))
  assert.deepEqual(
    fixture.entries.find(entry => entry.path === '/api/cdrive-monitor/preferences').methods,
    ['GET', 'POST'],
  )
  const overview = await fixture.get('/api/cdrive-monitor/overview').fetch(new Request('http://local/api/cdrive-monitor/overview?range=7d'))
  assert.equal(overview.status, 200)
  assert.equal(overview.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await overview.json(), { route: 'overview', range: '7d' })
  const history = await fixture.get('/api/cdrive-monitor/history').fetch(new Request('http://local/api/cdrive-monitor/history?limit=5&changesOnly=1&before=c001'))
  assert.deepEqual(await history.json(), { route: 'history', before: 'c001', limit: 5, changesOnly: true })
  const invalid = await fixture.get('/api/cdrive-monitor/history').fetch(new Request('http://local/api/cdrive-monitor/history?limit=-1'))
  assert.equal(invalid.status, 400)
  assert.equal((await invalid.json()).error.code, 'invalid-query')
  const invalidCursor = await fixture.get('/api/cdrive-monitor/history').fetch(new Request('http://local/api/cdrive-monitor/history?before=a%0Ab'))
  assert.equal(invalidCursor.status, 400)
  const preferences = await fixture.get('/api/cdrive-monitor/preferences').fetch(new Request('http://local/api/cdrive-monitor/preferences'))
  assert.deepEqual(await preferences.json(), { route: 'getPreferences' })
  await fixture.dispose()
  assert.equal(fixture.disposed.length, 18)
})

test('preference and sampling routes return structured success and errors', async () => {
  const fixture = routesFixture()
  const post = path => fixture.entries.find(entry => entry.path === path && entry.methods.includes('POST'))
  const ok = await post('/api/cdrive-monitor/preferences').fetch(new Request('http://local/api/cdrive-monitor/preferences', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ intervalSec: 60 }),
  }))
  assert.deepEqual(await ok.json(), { intervalSec: 60 })
  const invalid = await post('/api/cdrive-monitor/preferences').fetch(new Request('http://local/api/cdrive-monitor/preferences', { method: 'POST', body: '{oops' }))
  assert.equal(invalid.status, 400)
  assert.equal((await invalid.json()).error.code, 'invalid-json')
  const domain = await post('/api/cdrive-monitor/preferences').fetch(new Request('http://local/api/cdrive-monitor/preferences', {
    method: 'POST', body: JSON.stringify({ intervalSec: 1 }),
  }))
  assert.equal(domain.status, 400)
  assert.deepEqual((await domain.json()).error.details, { intervalSec: 'too small' })
  const sampled = await post('/api/cdrive-monitor/sample').fetch(new Request('http://local/api/cdrive-monitor/sample', { method: 'POST' }))
  assert.deepEqual(await sampled.json(), { ok: true, sampled: true, sampleId: 's0001' })
  assert.ok(fixture.calls.some(call => call[0] === 'sampleNow'))
  await fixture.dispose()
})

test('a registration failure rolls back every route already registered', () => {
  const disposed = []
  let attempts = 0
  assert.throws(() => registerRoutes({}, {}, {
    register: (options) => {
      attempts += 1
      if (attempts === 3) throw new Error('duplicate route')
      return () => disposed.push(options.path)
    },
  }), /duplicate route/)
  assert.equal(attempts, 3)
  assert.deepEqual(disposed, ['/api/cdrive-monitor/overview', '/api/cdrive-monitor/trend'])
})
