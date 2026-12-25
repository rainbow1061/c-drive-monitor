import { z } from 'zod'

export const DOMAIN_NAME = 'c_drive_monitor'
export const DOMAIN_VERSION = 1

export const SEC = 1000
export const MINUTE = 60 * SEC
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
export const GIB = 1024 ** 3

export const PROCESS_DETAIL_MS = 7 * DAY
export const MAX_CANDIDATES = 12
export const MAX_SAMPLES = 155_000
export const MAX_TREND_POINTS = 400

/** Supported UI/API ranges. `all` means every retained sample. */
export const RANGE_MS = Object.freeze({
  '1h': HOUR,
  '6h': 6 * HOUR,
  '24h': DAY,
  '7d': 7 * DAY,
  '30d': 30 * DAY,
  '90d': 90 * DAY,
  all: null,
})
export const RANGE_IDS = Object.freeze(Object.keys(RANGE_MS))

export function defaultPreferences() {
  return {
    version: DOMAIN_VERSION,
    intervalSec: 60,
    retentionDays: 30,
    collectProcesses: true,
    paused: false,
    alertsEnabled: true,
    lowSpaceEnabled: true,
    rapidEnabled: true,
    warnFreeGiB: 20,
    warnUsedPct: 90,
    critFreeGiB: 8,
    critUsedPct: 95,
    rapidGiB: 5,
    rapidWindowMin: 30,
  }
}

export const preferencesSchema = z.object({
  version: z.literal(DOMAIN_VERSION),
  intervalSec: z.number().int().min(30).max(3600),
  retentionDays: z.number().int().min(1).max(365),
  collectProcesses: z.boolean(),
  paused: z.boolean(),
  alertsEnabled: z.boolean(),
  lowSpaceEnabled: z.boolean(),
  rapidEnabled: z.boolean(),
  warnFreeGiB: z.number().finite().min(0.1).max(1_000_000),
  warnUsedPct: z.number().finite().min(1).max(100),
  critFreeGiB: z.number().finite().min(0.1).max(1_000_000),
  critUsedPct: z.number().finite().min(1).max(100),
  rapidGiB: z.number().finite().min(0.1).max(1_000_000),
  rapidWindowMin: z.number().int().min(5).max(1440),
}).strict()

/** Partial updates accepted by POST /preferences. */
export const preferencesPatchSchema = z.object({
  version: z.literal(DOMAIN_VERSION).optional(),
  intervalSec: z.number().int().min(30).max(3600).optional(),
  retentionDays: z.number().int().min(1).max(365).optional(),
  collectProcesses: z.boolean().optional(),
  paused: z.boolean().optional(),
  alertsEnabled: z.boolean().optional(),
  lowSpaceEnabled: z.boolean().optional(),
  rapidEnabled: z.boolean().optional(),
  warnFreeGiB: z.number().finite().min(0.1).max(1_000_000).optional(),
  warnUsedPct: z.number().finite().min(1).max(100).optional(),
  critFreeGiB: z.number().finite().min(0.1).max(1_000_000).optional(),
  critUsedPct: z.number().finite().min(1).max(100).optional(),
  rapidGiB: z.number().finite().min(0.1).max(1_000_000).optional(),
  rapidWindowMin: z.number().int().min(5).max(1440).optional(),
}).strict()

/** Cross-field checks which a single zod field cannot express. */
export function validatePreferences(prefs) {
  const issues = []
  if (prefs.critFreeGiB > prefs.warnFreeGiB) {
    issues.push({ path: 'critFreeGiB', message: '严重可用空间阈值不能大于提醒阈值' })
  }
  if (prefs.critUsedPct < prefs.warnUsedPct) {
    issues.push({ path: 'critUsedPct', message: '严重使用率阈值不能低于提醒阈值' })
  }
  return issues
}

const byteString = z.string().regex(/^(0|[1-9]\d{0,29})$/, 'expected a non-negative decimal integer')

export const candidateSchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().max(300),
  publisher: z.string().max(300),
  exe: z.string().max(300),
  path: z.string().min(1).max(2048),
  writeBytes: byteString,
}).strict()

export const processStates = ['ok', 'baseline', 'degraded', 'unavailable', 'disabled']

export const processSnapshotSchema = z.object({
  state: z.enum(processStates),
  candidates: z.array(candidateSchema).max(MAX_CANDIDATES),
  observed: z.number().int().min(0).optional(),
  active: z.number().int().min(0).optional(),
  note: z.string().max(400).optional(),
}).strict()

export const sampleSchema = z.object({
  id: z.string().min(1).max(64),
  t: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  used: z.number().int().nonnegative(),
  available: z.number().int().nonnegative(),
  gap: z.boolean(),
  cadenceSec: z.number().int().min(30).max(3600).optional(),
  process: processSnapshotSchema.optional(),
  processExpired: z.boolean().optional(),
}).strict()

export const thresholdSchema = z.object({
  freeGiB: z.number().optional(),
  usedPct: z.number().optional(),
  rapidGiB: z.number().optional(),
  windowMin: z.number().optional(),
}).strict()

export const alertSchema = z.object({
  id: z.string().min(1).max(96),
  kind: z.enum(['low_space', 'rapid_growth']),
  severity: z.enum(['warning', 'critical']),
  status: z.enum(['active', 'resolved']),
  startedAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  resolvedAt: z.number().int().nonnegative().nullable(),
  resolution: z.enum(['recovered', 'escalated', 'downgraded', 'disabled', 'cleared']).optional(),
  peakUsedPct: z.number().nonnegative(),
  peakUsedBytes: z.number().int().nonnegative(),
  minFreeBytes: z.number().int().nonnegative(),
  threshold: thresholdSchema,
  peakDeltaBytes: byteString.optional(),
  currentDeltaBytes: byteString.optional(),
}).strict()

export const runtimeSchema = z.object({
  lastSampleId: z.string().nullable(),
  lowLevel: z.enum(['normal', 'warning', 'critical']),
  rapidActive: z.boolean(),
  updatedAt: z.number().int().nonnegative(),
}).strict()

/**
 * Plain description consumed by ctx.storageDomain.open(). Records are stored
 * one at a time so an ordinary sample never rewrites the full history.
 */
export const domainSpec = {
  name: DOMAIN_NAME,
  version: DOMAIN_VERSION,
  layout: 'per-record',
  tables: {
    samples: { valueSchema: sampleSchema },
    preferences: { valueSchema: preferencesSchema },
    alerts: { valueSchema: alertSchema },
    runtime: { valueSchema: runtimeSchema },
  },
}

export function initialRuntime(now = 0) {
  return { lastSampleId: null, lowLevel: 'normal', rapidActive: false, updatedAt: now }
}
