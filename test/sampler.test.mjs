import test from 'node:test'
import assert from 'node:assert/strict'
import { collectCapacity, createSystemSampler } from '../src/host/sampler.js'
import { MAX_CANDIDATES } from '../src/host/schema.js'

const GIB = 1024 ** 3

test('capacity converts filesystem blocks to exact bytes and reports typed failure', () => {
  const capacity = collectCapacity({
    root: 'C:\\',
    statfs: () => ({ blocks: 100n, bsize: 4096n, bfree: 40n, bavail: 35n }),
  })
  assert.deepEqual(capacity, { total: 409600, used: 245760, available: 143360 })
  assert.throws(
    () => collectCapacity({ root: 'C:\\', statfs: () => { throw new Error('denied') } }),
    error => error.code === 'capacity-unavailable' && error.message.includes('C:\\'),
  )
})

test('process writes are disabled on request, absent on other systems, and enriched without inventing publishers', async () => {
  const calls = []
  const run = async (file, args) => {
    calls.push(args)
    if (args.includes('-Command')) {
      return { stdout: JSON.stringify([
        { key: 'path:c:\\app.exe', writeBytes: '1048576', name: 'app.exe', exe: 'app.exe', path: 'C:\\app.exe' },
        { key: 'pid:42', writeBytes: '10', name: 'worker', exe: 'worker', path: 'PID:42' },
        { key: 'bad', writeBytes: '-1', name: 'bad', path: 'C:\\bad.exe' },
      ]) }
    }
    return { stdout: JSON.stringify([{ path: 'C:\\app.exe', publisher: 'CN=Example Publisher, O=Example' }]) }
  }
  const statfs = () => ({ blocks: 100n, bsize: 1024n ** 3n, bfree: 60n, bavail: 50n })
  const sampler = createSystemSampler({ platform: 'win32', root: 'C:\\', statfs, run, now: () => 1234.9 })
  const captured = await sampler.capture({ collectProcesses: true })
  assert.deepEqual(
    { t: captured.t, total: captured.total, used: captured.used, available: captured.available },
    { t: 1234, total: 100 * GIB, used: 40 * GIB, available: 50 * GIB },
  )
  assert.equal(captured.process.state, 'ok')
  assert.equal(captured.process.candidates.length, 2)
  assert.equal(captured.process.candidates[0].publisher, 'Example Publisher')
  assert.equal(captured.process.candidates[0].writeBytes, '1048576')
  assert.match(captured.process.candidates[0].id, /^[a-f0-9]{24}$/)
  assert.equal(captured.process.candidates[1].publisher, '')
  assert.equal(captured.process.candidates[1].path, 'PID:42')

  const disabled = await sampler.capture({ collectProcesses: false })
  assert.deepEqual(disabled.process, { state: 'disabled', candidates: [] })
  assert.equal(calls.length, 2)
  const other = await createSystemSampler({ platform: 'linux', statfs, run }).capture({ collectProcesses: true })
  assert.equal(other.process.state, 'unavailable')
  assert.match(other.process.note, /Windows/)
})

test('sampler surfaces process failure without dropping capacity and caps candidates', async () => {
  const rows = Array.from({ length: MAX_CANDIDATES + 5 }, (_, i) => ({
    key: 'path:c:\\p' + i + '.exe', writeBytes: String(i + 1), name: 'p' + i + '.exe', exe: 'p' + i + '.exe', path: 'C:\\p' + i + '.exe',
  }))
  const run = async (_file, args) => {
    if (args.includes('-Command')) return { stdout: JSON.stringify(rows) }
    throw new Error('signature helper failed')
  }
  const statfs = () => ({ blocks: 10n, bsize: 1024n, bfree: 6n, bavail: 5n })
  const capped = await createSystemSampler({ platform: 'win32', root: 'C:\\', statfs, run }).capture({ collectProcesses: true })
  assert.equal(capped.process.state, 'ok')
  assert.equal(capped.process.candidates.length, MAX_CANDIDATES)
  assert.equal(capped.total, 10240)
  assert.ok(capped.process.candidates.every(p => p.publisher === ''))

  const degraded = await createSystemSampler({
    platform: 'win32', root: 'C:\\', statfs,
    run: async () => { throw new Error('CIM unavailable') },
  }).capture({ collectProcesses: true })
  assert.equal(degraded.process.state, 'degraded')
  assert.match(degraded.process.note, /CIM unavailable/)
  assert.equal(degraded.used, 4096)
})
