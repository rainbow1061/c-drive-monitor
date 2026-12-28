/**
 * Attribution is deliberately conservative: a directory name is a clue, not
 * proof of which executable wrote a file. These rules never authorize a move
 * or a delete. They only choose a guide and a disposition for the UI.
 */
export const RULES_VERSION = 'storage-rules-2026.12.1'

const PATH = /^[a-zA-Z]:[\\/]/
const SYSTEM_ROOT_FILES = new Set([
  'pagefile.sys', 'hiberfil.sys', 'swapfile.sys', 'dumpstack.log.tmp',
  'bootmgr', 'bootnxt', 'bootsect.bak',
])
const USER_MIGRATABLE = new Set(['downloads', 'desktop', 'documents', 'pictures', 'music', 'videos'])
const DEV_CACHES = [
  ['npm-cache', 'npm 缓存'],
  ['pnpm\\store', 'pnpm 缓存'],
  ['pip\\cache', 'pip 缓存'],
  ['\\.gradle', 'Gradle 缓存'],
  ['\\.m2', 'Maven 缓存'],
  ['\\.nuget\\packages', 'NuGet 缓存'],
  ['\\.npm', 'npm 缓存'],
]
const BROWSER_PROFILES = [
  '\\microsoft\\edge\\user data',
  '\\google\\chrome\\user data',
  '\\bravesoftware\\brave-browser\\user data',
  '\\mozilla\\firefox\\profiles',
]

export function isWindowsAbsolute(value) {
  return typeof value === 'string' && PATH.test(value) && value.length <= 2048
}

export function normalizeWindowsPath(value) {
  if (typeof value !== 'string') return ''
  let p = value.replace(/\//g, '\\').replace(/\\{2,}/g, '\\')
  if (!/^[a-zA-Z]:\\/.test(p)) return ''
  if (p.length > 3) p = p.replace(/\\+$/, '')
  return p
}

export function canonicalPath(value) {
  const p = normalizeWindowsPath(value)
  return p ? p.toLowerCase() : ''
}

export function samePath(a, b) {
  return canonicalPath(a) === canonicalPath(b)
}

export function isWithin(parent, candidate) {
  const p = canonicalPath(parent)
  const c = canonicalPath(candidate)
  return Boolean(p && c && (c === p || c.startsWith(`${p}\\`)))
}

export function windowsRoot(value) {
  const p = normalizeWindowsPath(value)
  return p ? `${p.slice(0, 2)}\\` : ''
}

function segments(p) {
  return normalizeWindowsPath(p).split('\\').slice(1)
}

function prefix(p, count) {
  const all = normalizeWindowsPath(p).split('\\')
  return all.slice(0, 1 + count).join('\\')
}

function shortPath(p, max = 60) {
  const parts = p.split('\\')
  if (parts.length <= 4) return p
  return `${parts[0]}\\${parts[1]}\\…\\${parts.at(-2)}\\${parts.at(-1)}`
}

/** Stable, compact key that is safe as an API id. */
export function stableId(prefix, value) {
  let hash = 0x811c9dc5
  const text = canonicalPath(value) || String(value)
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${prefix}-${(hash >>> 0).toString(16).padStart(8, '0')}`
}

function result(p, fields) {
  return {
    componentPath: p,
    kind: fields.kind ?? 'data',
    disposition: fields.disposition ?? 'unknown',
    guideId: fields.guideId ?? null,
    confidence: fields.confidence ?? 'likely',
    appId: fields.appId ?? null,
    appName: fields.appName ?? null,
    publisher: '',
    version: '',
    reason: fields.reason ?? '',
  }
}

function appNameFor(folder) {
  const cleaned = folder.replace(/[._-]+/g, ' ').trim()
  return cleaned || folder
}

function makeAppId(root, name) {
  return stableId('app', `${root}|${name}`)
}

function classifyUser(root, all, lower, original) {
  const user = all[2]
  const userPrefix = prefix(original, 2)
  // Keep the leading separator: callers match both the AppData scope and
  // top-level names such as "Documents" against this suffix.
  const rest = lower.slice(root.length + 'users\\'.length + all[2].length)

  if (/^\\ntuser(\.|$)|^\\usrclass\.dat$/i.test(rest) || /^\\appdata\\local\\microsoft\\windows\\usrclass/i.test(rest)) {
    return result(original, {
      componentPath: original, kind: 'system', disposition: 'do_not_move', guideId: 'system-files',
      confidence: 'likely', reason: '属于用户注册表配置单元，由 Windows 管理。',
    })
  }

  if (rest.startsWith('\\appdata')) {
    const appDataRoot = prefix(original, 3)
    const parts = rest.split('\\').filter(Boolean)
    // parts: appdata, Local/Roaming/LocalLow, ...
    const scope = (parts[1] ?? '').toLowerCase()
    const appDataPrefix = parts.slice(0, 2).join('\\')
    const localPrefix = `${userPrefix}\\${all[3] ?? 'AppData'}\\${all[4] ?? ''}`

    const browser = BROWSER_PROFILES.find((part) => lower.includes(part))
    if (browser) {
      const at = lower.indexOf(browser)
      const profileEnd = original.length - (lower.length - at - browser.length)
      const profilePath = original.slice(0, profileEnd)
      const relative = lower.slice(at + browser.length)
      if (/\\(?:cache|cachestorage|code cache|gpucache|service worker\\cachestorage)(?:\\|$)/i.test(relative)) {
        const cacheMatch = relative.match(/\\(?:cache|cachestorage|code cache|gpucache|service worker\\cachestorage)(?:\\|$)/i)
        const end = profilePath.length + (cacheMatch?.index ?? 0) + 1 + (cacheMatch?.[0].split('\\').filter(Boolean)[0]?.length ?? 0)
        return result(original.slice(0, Math.min(end, original.length)), {
          componentPath: original.slice(0, Math.min(end, original.length)), kind: 'cache', disposition: 'cleanup',
          guideId: 'browser-cache', confidence: 'likely',
          reason: '浏览器缓存可重新生成，请在浏览器设置中清理，不要移动配置目录。',
        })
      }
      return result(profilePath, {
        kind: 'data', disposition: 'do_not_move', guideId: 'browser-cache', confidence: 'likely',
        reason: '浏览器用户配置（书签、扩展、登录数据），不要手动剪切；只清理缓存。',
      })
    }

    if (lower.includes('\\appdata\\local\\temp')) {
      const end = original.length - (lower.length - lower.indexOf('\\appdata\\local\\temp') - '\\appdata\\local\\temp'.length)
      return result(original.slice(0, end), {
        kind: 'cache', disposition: 'cleanup', guideId: 'temp-files', confidence: 'likely',
        reason: '用户临时文件，关闭相关应用后通过 Windows 临时文件页面清理。',
      })
    }

    for (const [needle, label] of DEV_CACHES) {
      const at = lower.indexOf(needle)
      if (at >= 0) {
        const end = original.length - (lower.length - at - needle.length)
        return result(original.slice(0, end), {
          kind: 'cache', disposition: 'migrate', guideId: 'dev-caches', confidence: 'likely',
          reason: `${label}可以重新下载；请修改工具自身配置后迁移，不要直接搬 AppData。`,
        })
      }
    }
    if (lower.includes('\\docker\\')) {
      return result(prefix(original, Math.min(all.length - 1, 6)), {
        kind: 'data', disposition: 'conditional', guideId: 'docker-desktop', confidence: 'likely',
        reason: 'Docker 数据可能位于虚拟磁盘中，须使用 Docker 支持的迁移流程。',
      })
    }
    if (scope === 'local' && (parts[2] ?? '').toLowerCase() === 'programs' && parts[3]) {
      const appPath = `${localPrefix}\\Programs\\${parts[3]}`
      const appId = makeAppId(root, parts[3])
      return result(appPath, {
        kind: 'program', disposition: 'conditional', guideId: 'program-reinstall',
        confidence: 'likely', appId, appName: appNameFor(parts[3]),
        reason: '用户安装的应用本体，不建议直接移动；使用官方安装包重装到其他磁盘。',
      })
    }

    const knownCache = /\\(cache|caches|code cache|gpucache|shadercache)(\\|$)/i.test(lower)
    if (knownCache) {
      return result(prefix(original, Math.min(all.length - 1, 5)), {
        kind: 'cache', disposition: 'cleanup', guideId: null, confidence: 'likely',
        reason: '目录名表明它是可再生成的缓存；先关闭对应应用，再优先通过应用设置清理。',
      })
    }
    if (parts.length >= 3) {
      const appFolder = parts[2]
      const appPath = `${localPrefix}\\${appFolder}`
      const appId = makeAppId(root, appFolder)
      return result(appPath, {
        kind: 'data', disposition: 'conditional', guideId: null, confidence: 'likely',
        appId, appName: appNameFor(appFolder),
        reason: '应用数据目录，可能含配置、数据库或缓存；先确认内容，再使用该应用的迁移或备份功能。',
      })
    }
    return result(appDataRoot, {
      kind: 'data', disposition: 'conditional', guideId: null, confidence: 'likely',
      reason: '应用共享的用户数据根目录，只应清理或迁移明确识别的子目录。',
    })
  }

  const userRest = rest.split('\\').filter(Boolean)
  if (userRest.length === 1 && USER_MIGRATABLE.has(userRest[0].toLowerCase())) {
    return result(`${userPrefix}\\${userRest[0]}`, {
      kind: 'data', disposition: 'migrate', guideId: 'user-folders', confidence: 'likely',
      appId: null, appName: null,
      reason: 'Windows 个人文件夹，可由系统“属性 → 位置”整体迁移。',
    })
  }
  const firstUserDir = userRest[0]?.toLowerCase() ?? ''
  if (['tencent files', 'wechat files', 'xwechat_files', 'documents\\wechat files', 'documents\\xwechat_files'].includes(firstUserDir) ||
      lower.includes('\\xwechat_files\\') || lower.includes('\\wechat files\\') || lower.includes('\\tencent files\\')) {
    const isWechat = lower.includes('wechat') || lower.includes('xwechat')
    return result(userPrefix + '\\' + (all[3] ?? firstUserDir), {
      kind: 'data', disposition: 'conditional', guideId: isWechat ? 'wechat-data' : 'qq-data', confidence: 'likely',
      reason: isWechat ? '微信聊天文件通常远大于程序本体，应通过微信的文件管理设置迁移。' : 'QQ 文件应优先通过 QQ 设置或内置文件管理处理，不要移动账号数据库。',
    })
  }
  return result(prefix(original, userRest.length ? 3 : 2), {
    kind: 'data', disposition: 'conditional', guideId: 'user-folders', confidence: 'likely',
    reason: '用户个人目录；先确认具体文件夹用途，重要数据备份后再按指南迁移。',
  })
}

export function classifyPath(value, options = {}) {
  const original = normalizeWindowsPath(value)
  if (!original) {
    return result(String(value ?? ''), {
      kind: 'data', disposition: 'unknown', confidence: 'unassigned', reason: '路径格式无法识别。',
    })
  }
  const all = original.split('\\')
  const root = `${all[0]}\\`
  const top = (all[1] ?? '').toLowerCase()
  const lower = original.toLowerCase()
  const base = (all.at(-1) ?? '').toLowerCase()
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.')) : ''

  if (SYSTEM_ROOT_FILES.has(base) && all.length === 2) {
    return result(original, {
      kind: 'system', disposition: 'do_not_move', guideId: 'system-files', confidence: 'confirmed',
      reason: '系统托管的页面、休眠或启动文件；只能通过 Windows 设置调整，不能剪切。',
    })
  }
  if (all.length === 2 && !['users', 'windows', 'windows.old', 'program files', 'program files (x86)', 'programdata'].includes(top)) {
    return result(original, {
      kind: 'data', disposition: 'conditional', guideId: null, confidence: 'unassigned',
      reason: '磁盘根目录下的文件；请先确认来源和用途，再决定是否移动。',
    })
  }
  if (all.length === 2) {
    return result(original, {
      kind: 'system', disposition: 'do_not_move', guideId: 'system-files', confidence: 'confirmed',
      reason: '已知系统目录的根路径应由 Windows 管理，不要移动。',
    })
  }
  if (base === 'ntuser.dat' || base === 'usrclass.dat' || base.startsWith('ntuser.')) {
    return result(original, {
      kind: 'system', disposition: 'do_not_move', guideId: 'system-files', confidence: 'confirmed',
      reason: '用户注册表配置单元，由 Windows 管理。',
    })
  }
  if (ext === '.vhdx' && !lower.includes('docker')) {
    return result(original.includes('\\wsl\\') ? original : (all.length > 2 ? prefix(original, all.length - 2) : root), {
      kind: 'data', disposition: 'conditional', guideId: 'wsl-disk', confidence: 'likely',
      reason: '虚拟磁盘可能属于 WSL 或其他虚拟机；必须先确认归属并按工具的注册流程移动，不能直接剪切。',
    })
  }

  if (top === 'windows.old') {
    return result(prefix(original, 1), {
      kind: 'system', disposition: 'cleanup', guideId: 'windows-old', confidence: 'confirmed',
      reason: '旧版 Windows 文件，应由“设置 → 存储 → 临时文件”移除，不要手动剪切。',
    })
  }
  if (top === 'windows') {
    if (lower.startsWith(`${root.toLowerCase()}windows\\softwaredistribution\\download`)) {
      return result(`${root}Windows\\SoftwareDistribution\\Download`, {
        kind: 'cache', disposition: 'cleanup', guideId: 'windows-update-cleanup', confidence: 'likely',
        reason: 'Windows 更新下载缓存，使用系统临时文件或更新清理，不要直接停服务删除。',
      })
    }
    if (lower.startsWith(`${root.toLowerCase()}windows\\temp`)) {
      return result(`${root}Windows\\Temp`, {
        kind: 'cache', disposition: 'cleanup', guideId: 'temp-files', confidence: 'likely',
        reason: '系统临时文件，正在被占用的文件应保留，通过系统临时文件页面清理。',
      })
    }
    if (lower.includes('\\winsxs')) {
      return result(`${root}Windows\\WinSxS`, {
        kind: 'system', disposition: 'do_not_move', guideId: 'windows-update-cleanup', confidence: 'confirmed',
        reason: '组件存储由 Windows 更新管理；不要手动清理，使用系统存储清理。',
      })
    }
    return result(`${root}Windows`, {
      kind: 'system', disposition: 'do_not_move', guideId: 'system-files', confidence: 'confirmed',
      reason: 'Windows 系统目录不应移动；只应通过系统工具调整更新缓存等明确项目。',
    })
  }
  if (top === 'program files' || top === 'program files (x86)') {
    const folder = all[2]
    if (!folder) return result(prefix(original, 1), {
      kind: 'program', disposition: 'do_not_move', guideId: 'system-files', confidence: 'confirmed',
      reason: '程序目录根不应整体移动。',
    })
    if (folder.toLowerCase() === 'windowsapps') {
      return result(`${root}${all[1]}\\WindowsApps`, {
        kind: 'program', disposition: 'do_not_move', guideId: null, confidence: 'likely',
        reason: '由 Windows 管理的应用安装目录，应在“设置 → 应用”中移动或卸载支持移动的应用。',
      })
    }
    if (folder.toLowerCase() === 'steam' && lower.includes('\\steamapps')) {
      const appFolder = lower.includes('\\steamapps\\common\\') ? all[all.indexOf(folder) + 3] : null
      return result(`${root}${all[1]}\\Steam\\steamapps`, {
        kind: 'program', disposition: 'conditional', guideId: 'steam-library', confidence: 'likely',
        appId: appFolder ? makeAppId(root, `steam:${appFolder}`) : makeAppId(root, 'steam'),
        appName: appFolder ? appNameFor(appFolder) : 'Steam',
        reason: 'Steam 游戏库应通过“设置 → 存储空间”移动，不要手动剪切游戏文件。',
      })
    }
    if (folder.toLowerCase() === 'docker' && lower.includes('\\docker\\wsl')) {
      return result(`${root}${all[1]}\\Docker\\wsl`, {
        kind: 'data', disposition: 'conditional', guideId: 'docker-desktop', confidence: 'likely',
        reason: 'Docker Desktop 的虚拟机数据，移动需使用 Docker 支持的流程。',
      })
    }
    const appPath = `${root}${all[1]}\\${folder}`
    const appId = makeAppId(root, folder)
    return result(appPath, {
      kind: 'program', disposition: 'conditional', guideId: 'program-reinstall', confidence: 'likely',
      appId, appName: appNameFor(folder),
      reason: '程序安装目录，建议用官方安装包重装到其他磁盘；直接剪切会破坏注册和服务路径。',
    })
  }
  if (top === 'programdata') {
    const folder = all[2]
    if (!folder) return result(prefix(original, 1), {
      kind: 'data', disposition: 'conditional', guideId: null, confidence: 'likely',
      reason: '共享程序数据根目录，只应处理明确识别的应用子目录。',
    })
    if (lower.includes('\\docker') || lower.includes('\\dockerdesktop')) {
      return result(`${root}ProgramData\\${folder}`, {
        kind: 'data', disposition: 'conditional', guideId: 'docker-desktop', confidence: 'likely',
        reason: 'Docker 共享数据，须使用 Docker 支持的迁移或备份流程。',
      })
    }
    if (folder.toLowerCase() === 'package cache') {
      return result(`${root}ProgramData\\Package Cache`, {
        kind: 'cache', disposition: 'conditional', guideId: null, confidence: 'likely',
        reason: '安装程序修复和卸载可能依赖此缓存，不要直接删除；用安装器管理。',
      })
    }
    const appId = makeAppId(root, folder)
    return result(`${root}ProgramData\\${folder}`, {
      kind: 'data', disposition: 'conditional', guideId: null, confidence: 'likely',
      appId, appName: appNameFor(folder),
      reason: '共享应用数据，可能被服务或其他用户使用；先确认用途和依赖，再使用应用的迁移或清理功能。',
    })
  }
  if (top === 'users') {
    return classifyUser(root, all, lower, original)
  }
  if (top === '$recycle.bin') {
    return result(`${root}$Recycle.Bin`, {
      kind: 'cache', disposition: 'cleanup', guideId: null, confidence: 'likely',
      reason: '回收站内容，应由用户在资源管理器中确认并清空。',
    })
  }
  if (top === 'system volume information' || top === 'recovery' || top === 'boot' || top === 'efi') {
    return result(prefix(original, 1), {
      kind: 'system', disposition: 'do_not_move', guideId: 'system-files', confidence: 'confirmed',
      reason: '系统恢复、启动或卷信息目录，不能移动或手动清理。',
    })
  }
  return result(prefix(original, 1), {
    kind: 'data', disposition: 'unknown', guideId: null, confidence: 'unassigned',
    reason: `${shortPath(prefix(original, 1))} 不在已知系统或应用规则内；先确认来源与用途，不自动给出迁移结论。`,
  })
}

/** Exposed for deterministic grouping in scans and tests. */
export function attributionKey(classification) {
  return classification.appId ?? 'unassigned'
}
