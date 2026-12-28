import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, link, stat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanStorage, ScanAbortError } from '../src/host/scanner.js'
import { classifyPath } from '../src/host/rules.js'
import { GUIDES, publicGuide } from '../src/host/guides.js'
import { domainSpec } from '../src/host/schema.js'

test('storage rules recognise system files, apps, user data and honest uncertainty', () => {
  let value = classifyPath('C:\\pagefile.sys')
  assert.equal(value.kind, 'system')
  assert.equal(value.disposition, 'do_not_move')

  value = classifyPath('C:\\README.txt')
  assert.equal(value.kind, 'data')
  assert.equal(value.disposition, 'conditional')
  assert.equal(value.confidence, 'unassigned')
  assert.equal(value.guideId, null)

  value = classifyPath('C:\\MyCustomRoot\\README.txt')
  assert.equal(value.disposition, 'unknown')

  value = classifyPath('C:\\Program Files\\Example App\\example.exe')
  assert.equal(value.kind, 'program')
  assert.equal(value.disposition, 'conditional')
  assert.equal(value.guideId, 'program-reinstall')
  assert.match(value.appId, /^[a-z0-9:_-]+$/)

  value = classifyPath('C:\\Users\\demo\\Downloads\\movie.mp4')
  assert.equal(value.disposition, 'conditional')
  assert.equal(value.guideId, 'user-folders')

  value = classifyPath('C:\\Users\\demo\\Downloads')
  assert.equal(value.disposition, 'migrate')
  assert.equal(value.guideId, 'user-folders')

  value = classifyPath('C:\\Users\\demo\\AppData\\Local\\Temp\\cache.tmp')
  assert.equal(value.kind, 'cache')
  assert.equal(value.disposition, 'cleanup')

  value = classifyPath('D:\\Somewhere\\unrecognised.bin')
  assert.equal(value.disposition, 'unknown')
  assert.equal(value.confidence, 'unassigned')

  value = classifyPath('relative/path')
  assert.equal(value.disposition, 'unknown')
})

test('every classified guide exists and is complete', () => {
  for (const [id, guide] of Object.entries(GUIDES)) {
    assert.ok(guide.title.length > 0)
    assert.ok(guide.summary.length > 0)
    assert.ok(Array.isArray(guide.steps) && guide.steps.length > 0)
    assert.ok(Array.isArray(guide.verification) && guide.verification.length > 0)
    assert.ok(Array.isArray(guide.rollback) && guide.rollback.length > 0)
    assert.deepEqual(publicGuide(id), { id, ...guide })
  }
  assert.equal(publicGuide('missing'), null)
})

test('a pre-aborted scan stops before touching the filesystem', async () => {
  const abort = new AbortController()
  abort.abort()
  await assert.rejects(
    scanStorage({ root: 'C:\\', signal: abort.signal, fs: {
      lstat() { throw new Error('filesystem should not be read') },
      readdir() { throw new Error('filesystem should not be read') },
    } }),
    error => error instanceof ScanAbortError && error.code === 'SCAN_ABORTED',
  )
})

test('all storage domain table names use the lowercase names accepted by DSH', () => {
  // The mock storage used by the service tests accepts any key. DSH's real
  // per-record domain rejects camelCase, so keep this small contract test.
  const tables = Object.keys(domainSpec.tables)
  assert.ok(tables.length > 0)
  assert.equal(new Set(tables).size, tables.length)
  for (const name of tables) assert.match(name, /^[a-z][a-z0-9_]*$/, `invalid DSH table name: ${name}`)
})

test('scanner reads metadata, skips links and unreadable branches, and deduplicates hard links', async () => {
  const root = 'C:\\AuditRoot'
  const file = (size, blocks, nlink = 1n, ino = 1n) => ({
    size: BigInt(size), blocks: BigInt(blocks), nlink, ino, dev: 7n, mtimeMs: 1234,
    isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false,
  })
  const directory = () => ({
    size: 0n, blocks: 0n, nlink: 1n, ino: 0n, dev: 7n, mtimeMs: 1234,
    isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false,
  })
  const linkStat = { ...file(0, 0), isFile: () => false, isSymbolicLink: () => true }
  const types = {
    [root]: directory(),
    [`${root}\\nested`]: directory(),
    [`${root}\\linked`]: linkStat,
    [`${root}\\secret`]: directory(),
    [`${root}\\nested\\first.bin`]: file(1000, 8, 2n, 9n),
    [`${root}\\nested\\same-file.bin`]: file(1000, 8, 2n, 9n),
  }
  const warnings = []
  const result = await scanStorage({
    root, mode: 'deep', now: () => 1_000_000, onWarning: warning => warnings.push(warning),
    fs: {
      async lstat(path) {
        if (!types[path]) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        return types[path]
      },
      async readdir(path) {
        if (path === root) return [{ name: 'nested' }, { name: 'linked' }, { name: 'secret' }]
        if (path === `${root}\\nested`) return [{ name: 'first.bin' }, { name: 'same-file.bin' }]
        if (path === `${root}\\secret`) throw Object.assign(new Error('no access'), { code: 'EACCES' })
        throw new Error(`unexpected readdir: ${path}`)
      },
    },
  })
  assert.equal(result.mode, 'deep')
  assert.equal(result.totals.fileCount, 1)
  assert.equal(result.totals.logicalBytes, 1000)
  assert.equal(result.totals.allocatedBytes, 4096)
  assert.equal(result.totals.hardlinksDeduped, 1)
  assert.equal(result.totals.skippedLinks, 1)
  assert.equal(result.totals.inaccessibleCount, 1)
  assert.deepEqual(warnings.map(warning => warning.code), ['READDIR_FAILED'])
  assert.ok(result.topDirs.some(entry => entry.path === `${root}\\nested`))
  assert.ok(result.topDirs.some(entry => entry.path === root))
  assert.ok(result.topFiles[0].path.endsWith('first.bin') || result.topFiles[0].path.endsWith('same-file.bin'))
  assert.equal(result.apps.length, 0)
})

test('scanner performs a real read-only inventory of a temporary directory', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'c-drive-monitor-scan-'))
  try {
    const nested = join(root, 'nested')
    await mkdir(nested)
    await writeFile(join(root, 'root.bin'), Buffer.alloc(5000, 1))
    await writeFile(join(nested, 'child.bin'), Buffer.alloc(7000, 2))
    const before = await stat(join(root, 'root.bin'), { bigint: true })
    await link(join(root, 'root.bin'), join(nested, 'hardlink.bin'))

    const result = await scanStorage({ root, mode: 'deep', now: () => 2_000_000_000 })
    const after = await stat(join(root, 'root.bin'), { bigint: true })
    assert.equal(before.size, after.size)
    assert.equal(before.mtimeNs, after.mtimeNs)
    assert.equal(result.mode, 'deep')
    assert.equal(result.totals.fileCount, 2)
    assert.equal(result.totals.logicalBytes, 12_000)
    assert.ok(result.totals.allocatedBytes >= result.totals.logicalBytes)
    assert.equal(result.totals.hardlinksDeduped, 1)
    assert.ok(result.topDirs.some(entry => entry.path === nested))
    assert.ok(result.topDirs.some(entry => entry.path.toLowerCase() === 'c:\\users'))
    assert.ok(result.topFiles.some(entry => entry.path === join(root, 'root.bin')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
