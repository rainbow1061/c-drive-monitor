import { lstat, readdir } from 'node:fs/promises'
import { classifyPath, RULES_VERSION, normalizeWindowsPath, stableId } from './rules.js'

export const SCAN_MODES = Object.freeze(['quick', 'deep'])
const QUICK_RELATIVE_ROOTS = [
  'Users', 'Program Files', 'Program Files (x86)', 'ProgramData', 'Windows', 'Windows.old',
]
const QUICK_ROOT_FILES = ['pagefile.sys', 'hiberfil.sys', 'swapfile.sys']

export class ScanAbortError extends Error {
  constructor() {
    super('扫描已取消')
    this.name = 'AbortError'
    this.code = 'SCAN_ABORTED'
  }
}

function checkAbort(signal) {
  if (signal?.aborted) throw new ScanAbortError()
}

function addPath(parent, name) {
  return parent.endsWith('\\') ? `${parent}${name}` : `${parent}\\${name}`
}

class TopK {
  constructor(limit) {
    this.limit = limit
    this.heap = []
  }

  #siftDown(index) {
    const heap = this.heap
    while (true) {
      let smallest = index
      const left = index * 2 + 1
      const right = left + 1
      if (left < heap.length && heap[left].score < heap[smallest].score) smallest = left
      if (right < heap.length && heap[right].score < heap[smallest].score) smallest = right
      if (smallest === index) return
      ;[heap[index], heap[smallest]] = [heap[smallest], heap[index]]
      index = smallest
    }
  }

  consider(score, item) {
    if (this.heap.length < this.limit) {
      this.heap.push({ score, item })
      let i = this.heap.length - 1
      while (i > 0) {
        const parent = (i - 1) >> 1
        if (this.heap[parent].score <= this.heap[i].score) break
        ;[this.heap[parent], this.heap[i]] = [this.heap[i], this.heap[parent]]
        i = parent
      }
      return
    }
    if (this.heap.length === 0 || score <= this.heap[0].score) return
    this.heap[0] = { score, item }
    this.#siftDown(0)
  }

  values() {
    return this.heap.sort((a, b) => b.score - a.score).map((entry) => entry.item)
  }
}

/**
 * Read-only C: inventory. It uses lstat metadata only: it never opens file
 * contents, renames, deletes or changes ACLs. Reparse points are never
 * followed. Cancellation rejects, leaving persistence to the caller.
 */
export async function scanStorage(options = {}) {
  const root = normalizeWindowsPath(options.root ?? 'C:\\')
  if (!root) throw new TypeError('root 必须是 Windows 盘符路径')
  const mode = options.mode ?? 'quick'
  if (!SCAN_MODES.includes(mode)) throw new TypeError('不支持的扫描模式')
  const signal = options.signal
  const now = options.now ?? Date.now
  const maxDepth = mode === 'deep' ? Number.POSITIVE_INFINITY : options.maxDepth ?? Number.POSITIVE_INFINITY
  const fs = options.fs ?? { lstat, readdir }
  const concurrency = Math.max(1, Math.min(24, options.concurrency ?? 12))
  const onProgress = options.onProgress
  const warn = options.onWarning ?? (() => {})
  const startedAt = now()
  const t0 = Date.now()

  checkAbort(signal)
  const totals = {
    allocatedBytes: 0, logicalBytes: 0, fileCount: 0, dirCount: 0,
    inaccessibleCount: 0, skippedLinks: 0, hardlinksDeduped: 0, estimatedFiles: 0,
  }
  const components = new Map()
  const apps = new Map()
  const dirTotals = new Map()
  const seenInodes = new Set()
  const topFiles = new TopK(200)
  const queue = []
  const presentRoots = []
  let finished = false
  let nextDir = 0
  let active = 0
  let firstError = null
  let lastProgress = 0

  function progress(force = false) {
    if (!onProgress) return
    const at = Date.now()
    if (!force && at - lastProgress < 160) return
    lastProgress = at
    onProgress({
      files: totals.fileCount,
      dirs: totals.dirCount,
      allocatedBytes: totals.allocatedBytes,
      logicalBytes: totals.logicalBytes,
      currentPath: queue[Math.max(0, nextDir - 1)] ?? root,
    })
  }

  function addComponent(cls, allocated, logical) {
    const key = `${cls.componentPath.toLowerCase()}|${cls.kind}|${cls.disposition}|${cls.guideId ?? ''}`
    let entry = components.get(key)
    if (!entry) {
      entry = {
        path: cls.componentPath,
        kind: cls.kind,
        disposition: cls.disposition,
        guideId: cls.guideId,
        allocatedBytes: 0,
        logicalBytes: 0,
        fileCount: 0,
        confidence: cls.confidence,
        _reason: cls.reason,
        _appId: cls.appId,
        _appName: cls.appName,
        _key: key,
      }
      components.set(key, entry)
    }
    entry.allocatedBytes += allocated
    entry.logicalBytes += logical
    entry.fileCount += 1
    if (cls.appId) {
      let app = apps.get(cls.appId)
      if (!app) {
        app = {
          id: cls.appId,
          name: cls.appName || '未知应用',
          publisher: cls.publisher || '',
          version: cls.version || '',
          confidence: cls.confidence,
          allocatedBytes: 0,
          logicalBytes: 0,
          fileCount: 0,
          _components: new Map(),
        }
        apps.set(cls.appId, app)
      }
      app.allocatedBytes += allocated
      app.logicalBytes += logical
      app.fileCount += 1
      let appComponent = app._components.get(key)
      if (!appComponent) {
        appComponent = {
          path: cls.componentPath,
          kind: cls.kind,
          disposition: cls.disposition,
          guideId: cls.guideId,
          allocatedBytes: 0,
          logicalBytes: 0,
          fileCount: 0,
          confidence: cls.confidence,
        }
        app._components.set(key, appComponent)
      }
      appComponent.allocatedBytes += allocated
      appComponent.logicalBytes += logical
      appComponent.fileCount += 1
    }
  }

  function addDirectoryTotals(filePath, allocated, logical) {
    const parts = filePath.split('\\')
    // Top-level summaries need enough context to show AppData and nested apps,
    // but retaining every directory on a multi-million-file drive wastes RAM.
    // Aggregate actual parent directories only. The last component is a file.
    const deepest = Math.min(parts.length - 2, 7)
    for (let count = 1; count <= deepest; count++) {
      const path = parts.slice(0, count + 1).join('\\')
      const key = path.toLowerCase()
      let entry = dirTotals.get(key)
      if (!entry) {
        entry = { path, allocatedBytes: 0, logicalBytes: 0, fileCount: 0 }
        dirTotals.set(key, entry)
      }
      entry.allocatedBytes += allocated
      entry.logicalBytes += logical
      entry.fileCount += 1
    }
  }

  function countFile(path, stats, estimated = false) {
    let allocated
    if (stats.blocks === undefined || stats.blocks === null) {
      allocated = Number(stats.size)
      estimated = true
    } else {
      allocated = Number(stats.blocks) * 512
    }
    const logical = Number(stats.size)
    if (!Number.isSafeInteger(allocated) || !Number.isSafeInteger(logical) || allocated < 0 || logical < 0) {
      totals.inaccessibleCount += 1
      warn({ code: 'FILE_SIZE_INVALID', path })
      return null
    }
    const nlink = Number(stats.nlink ?? 1n)
    if (nlink > 1) {
      const inode = `${stats.dev ?? ''}:${stats.ino ?? ''}`
      if (inode !== ':' && seenInodes.has(inode)) {
        totals.hardlinksDeduped += 1
        return null
      }
      if (inode !== ':') seenInodes.add(inode)
    }
    totals.allocatedBytes += allocated
    totals.logicalBytes += logical
    totals.fileCount += 1
    if (estimated) totals.estimatedFiles += 1
    const cls = classifyPath(path)
    addComponent(cls, allocated, logical)
    addDirectoryTotals(path, allocated, logical)
    const mtime = Number(stats.mtimeMs ?? 0)
    topFiles.consider(allocated, {
      path,
      allocatedBytes: allocated,
      logicalBytes: logical,
      estimated,
      mtime: Number.isFinite(mtime) && mtime > 0 ? Math.trunc(mtime) : 0,
      ownerId: cls.appId,
    })
    return cls
  }

  async function readRootStat(path) {
    try {
      return await fs.lstat(path, { bigint: true })
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
      totals.inaccessibleCount += 1
      warn({ code: 'ROOT_FAILED', path, codeName: error?.code })
      return null
    }
  }

  const candidates = mode === 'deep'
    ? [root]
    : QUICK_RELATIVE_ROOTS.map((relative) => `${root}${relative}`)
  for (const candidate of candidates) {
    checkAbort(signal)
    const stats = await readRootStat(candidate)
    if (stats?.isDirectory() && !stats.isSymbolicLink()) {
      queue.push({ path: candidate, depth: 0 })
      presentRoots.push(candidate)
      totals.dirCount += 1
    }
  }
  if (mode === 'quick') {
    for (const name of QUICK_ROOT_FILES) {
      checkAbort(signal)
      const path = addPath(root, name)
      const stats = await readRootStat(path)
      if (stats?.isFile() && !stats.isSymbolicLink()) countFile(path, stats)
    }
  }
  progress(true)

  await new Promise((resolve, reject) => {
    const fail = (error) => {
      if (finished) return
      finished = true
      firstError = error
      reject(error)
    }
    const pump = () => {
      if (finished || firstError) return
      try {
        checkAbort(signal)
      } catch (error) {
        fail(error)
        return
      }
      while (active < concurrency && nextDir < queue.length) {
        const { path, depth } = queue[nextDir++]
        active += 1
        Promise.resolve()
          .then(() => listDirectoryAt(path, depth))
          .then(() => {
            active -= 1
            if (!finished) pump()
          }, (error) => {
            active -= 1
            fail(error)
          })
      }
      if (active === 0 && nextDir >= queue.length) {
        if (!finished) {
          finished = true
          resolve()
        }
      }
    }
    pump()
  })
  if (firstError) throw firstError
  checkAbort(signal)

  queue.length = 0
  const finishAt = now()
  const appList = [...apps.values()].sort((a, b) => b.allocatedBytes - a.allocatedBytes).slice(0, 100).map((app) => ({
    id: app.id,
    name: app.name,
    publisher: app.publisher,
    version: app.version,
    confidence: app.confidence,
    allocatedBytes: app.allocatedBytes,
    logicalBytes: app.logicalBytes,
    fileCount: app.fileCount,
    components: [...app._components.values()].sort((a, b) => b.allocatedBytes - a.allocatedBytes).slice(0, 24),
  }))
  const findings = [...components.values()]
    .filter((component) => component.disposition !== 'unknown' || component.fileCount > 0)
    .sort((a, b) => b.allocatedBytes - a.allocatedBytes)
    .slice(0, 200)
    .map((component) => ({
      id: stableId('finding', component._key),
      path: component.path,
      kind: component.kind,
      disposition: component.disposition,
      guideId: component.guideId,
      allocatedBytes: component.allocatedBytes,
      logicalBytes: component.logicalBytes,
      fileCount: component.fileCount,
      confidence: component.confidence,
      appId: component._appId ?? null,
      appName: component._appName ?? null,
      reason: component._reason || '尚未确认归属，先查看路径和来源。',
    }))
  const topDirs = [...dirTotals.values()]
    .sort((a, b) => b.allocatedBytes - a.allocatedBytes)
    .slice(0, 200)
  progress(true)
  return {
    schemaVersion: 1,
    mode,
    startedAt,
    finishedAt: finishAt,
    durationMs: Math.max(0, finishAt - startedAt),
    roots: presentRoots,
    totals,
    apps: appList,
    topFiles: topFiles.values(),
    topDirs,
    findings,
    rulesVersion: RULES_VERSION,
  }

  async function listDirectoryAt(dir, depth) {
    if (finished) return
    checkAbort(signal)
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return
      totals.inaccessibleCount += 1
      warn({ code: 'READDIR_FAILED', path: dir, codeName: error?.code })
      return
    }
    for (const entry of entries) {
      if (finished) return
      checkAbort(signal)
      const path = addPath(dir, entry.name)
      let stats
      try {
        stats = await fs.lstat(path, { bigint: true })
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        totals.inaccessibleCount += 1
        warn({ code: 'LSTAT_FAILED', path, codeName: error?.code })
        continue
      }
      if (stats.isSymbolicLink()) {
        totals.skippedLinks += 1
        continue
      }
      if (stats.isDirectory()) {
        totals.dirCount += 1
        if (depth + 1 <= maxDepth) queue.push({ path, depth: depth + 1 })
      } else if (stats.isFile()) {
        const beforeFiles = totals.fileCount
        countFile(path, stats)
        if (totals.fileCount !== beforeFiles && totals.fileCount % 250 === 0) progress()
      }
    }
  }
}
