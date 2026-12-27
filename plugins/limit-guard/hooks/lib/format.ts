// Pure helpers: the status line, reset times and the thresholds' bookkeeping.

import type { Settings } from './settings'

export type Limit = { kind: string; percentUsed: number; resetsAt?: string }
export type Context = { tokens?: number; window: number; breakdown?: { rawMaxTokens?: number } }

/** What was handled, per step: the reset it belongs to and the threshold then in force. */
export type Marks = Record<string, { reset: string; at: number }>

/** Resume this long after a reset, so the new window is surely open. */
export const RESUME_DELAY_MS = 120_000

const LABEL: Record<string, string> = { five_hour: '5h', seven_day: '7d', spend_limit: 'spend' }
const NB = '\u00a0'
/** The last space is the only place the line may wrap. */
export const GROUP = `${NB}${NB}│${NB} `
export const nowrap = (s: string): string => s.replace(/ /g, NB)

export const kTokens = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`)
export const light = (pct: number): string => (pct >= 90 ? '🔴' : pct >= 50 ? '🟡' : '🟢')
export const bar = (pct: number): string => {
  const full = Math.max(0, Math.min(4, Math.round(pct / 25)))
  return '▰'.repeat(full) + '▱'.repeat(4 - full)
}

export const untilReset = (iso: string | undefined, now: number): string => {
  if (iso === undefined) return ''
  const ms = Date.parse(iso) - now
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const mins = Math.round(ms / 60_000)
  const d = Math.floor(mins / 1440)
  const h = Math.floor((mins % 1440) / 60)
  const m = mins % 60
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`
}

const formatted = (ms: number, timeZone: string, options: Intl.DateTimeFormatOptions): string => {
  try {
    return new Intl.DateTimeFormat('en-GB', { ...options, ...(timeZone ? { timeZone } : {}) }).format(ms)
  } catch {
    return `${new Date(ms).toISOString().slice(11, 16)}Z`
  }
}

export const clockTime = (ms: number, now: number, timeZone: string): string =>
  formatted(ms, timeZone, {
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
    ...(ms - now > 86_400_000 ? { weekday: 'short' } : {}),
  })

/**
 * When to resume after a reset. `label` is for people, in the chosen zone;
 * `cron` is in the machine's local time, which is what CronCreate reads.
 */
export const resumeAt = (resetMs: number, timeZone: string): { label: string; cron: string } => {
  const ms = resetMs + RESUME_DELAY_MS
  const local = new Date(ms)
  const cron = `${local.getMinutes()} ${local.getHours()} ${local.getDate()} ${local.getMonth() + 1} *`
  const label = formatted(ms, timeZone, {
    hourCycle: 'h23',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  })
  return { label, cron }
}

export const markPoints = (s: Settings): Record<string, { kind: string; min: number }> => ({
  five_hour: { kind: 'five_hour', min: s.fiveHourSave },
  five_hour_hard: { kind: 'five_hour', min: s.fiveHourStop },
  seven_day: { kind: 'seven_day', min: s.weeklyWarn },
  seven_day_pause: { kind: 'seven_day', min: s.weeklyPause },
})

export const budgetOf = (c: Context): number => c.breakdown?.rawMaxTokens || c.window

export function statusLine(input: {
  context: Context
  limits: readonly Limit[]
  now: number
  usd?: number
  marks?: Marks
  timeZone?: string
  /** True once a reply has been measured, so missing limits are worth saying. */
  measured?: boolean
}): { full: string; pausedUntil?: number } {
  const { context, limits, now, usd, marks = {}, timeZone = '', measured = false } = input
  const budget = budgetOf(context)
  const groups: string[] = []
  if (context.tokens !== undefined) {
    const pct = budget > 0 ? Math.min(100, Math.round((context.tokens / budget) * 100)) : 0
    groups.push(`Context ${light(pct)} ${bar(pct)} ${pct}% · ${kTokens(context.tokens)}`)
  } else {
    groups.push(`Context – of ${kTokens(budget)}`)
  }
  let pausedUntil: number | undefined
  for (const l of limits) {
    const parts = [`${LABEL[l.kind] ?? l.kind} ${light(l.percentUsed)} ${bar(l.percentUsed)} ${l.percentUsed}%`]
    const mark = l.resetsAt ? marks[l.kind === 'seven_day' ? 'seven_day_pause' : l.kind] : undefined
    const resumes = l.resetsAt ? Date.parse(l.resetsAt) + RESUME_DELAY_MS : NaN
    if (mark && mark.reset === l.resetsAt && l.percentUsed >= mark.at && resumes > now) {
      parts.push(`🟠 paused, resumes ${clockTime(resumes, now, timeZone)}`)
      pausedUntil = pausedUntil === undefined ? resumes : Math.min(pausedUntil, resumes)
    } else {
      const left = untilReset(l.resetsAt, now)
      if (left) parts.push(`↻ ${left}`)
    }
    groups.push(parts.join(' · '))
  }
  if (limits.length === 0 && measured) groups.push('⚠️ limits n/a')
  if (usd !== undefined) groups.push(`Session $${usd.toFixed(2)}`)
  return { full: groups.map(nowrap).join(GROUP), pausedUntil }
}
