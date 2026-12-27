// The guard's decisions, with no side effects: what a fresh usage reading calls for.

import { markPoints, type Limit, type Marks } from './format'
import type { Settings } from './settings'

/** A limit that falls this far under the handled threshold was reset early. */
export const EARLY_RESET_DROP = 5

export type Step =
  | { type: 'early-reset'; what: '5-hour' | '7-day'; pct: number }
  | {
      type: 'weekly-warn' | 'weekly-pause' | 'five-save' | 'five-stop'
      pct: number
      reset: string
      resetMs: number
      /** A 5-hour step inside a weekly pause: recorded, nothing is sent. */
      silent?: boolean
    }

const future = (iso: string | undefined, now: number): number | undefined => {
  if (iso === undefined) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) && ms > now ? ms : undefined
}

export function decide(
  limits: readonly Limit[],
  marks: Marks,
  now: number,
  s: Settings,
): { marks: Marks; steps: Step[]; changed: boolean } {
  const next: Marks = { ...marks }
  const steps: Step[] = []
  let changed = false

  // Early reset first, so a later climb in the same window is guarded again.
  const cleared = Object.entries(markPoints(s))
    .filter(([key, point]) => {
      const mark = next[key]
      const limit = limits.find(l => l.kind === point.kind)
      return (
        mark !== undefined &&
        limit !== undefined &&
        future(mark.reset, now) !== undefined &&
        limit.percentUsed <= mark.at - EARLY_RESET_DROP
      )
    })
    .map(([key]) => key)
  if (cleared.length > 0) {
    changed = true
    for (const key of cleared) delete next[key]
    const weekly = cleared.includes('seven_day_pause')
    // The weekly pause silenced the 5-hour guard, so that one starts over too.
    if (weekly) {
      delete next.five_hour
      delete next.five_hour_hard
    }
    const weekStillPaused = future(next.seven_day_pause?.reset, now) !== undefined
    if (weekly || (cleared.includes('five_hour') && !weekStillPaused)) {
      const kind = weekly ? 'seven_day' : 'five_hour'
      const pct = limits.find(l => l.kind === kind)!.percentUsed
      steps.push({ type: 'early-reset', what: weekly ? '7-day' : '5-hour', pct })
    }
  }

  const weekPaused = limits.some(
    l => l.kind === 'seven_day' && l.percentUsed >= s.weeklyPause && future(l.resetsAt, now) !== undefined,
  )
  const put = (key: string, reset: string, at: number) => {
    next[key] = { reset, at }
    changed = true
  }

  const five = limits.find(l => l.kind === 'five_hour')
  const fiveMs = future(five?.resetsAt, now)

  // The weekly limit comes first: a 5-hour resume would only wake into a spent week.
  const week = limits.find(l => l.kind === 'seven_day')
  const weekMs = future(week?.resetsAt, now)
  if (week && weekMs !== undefined && week.percentUsed >= s.weeklyWarn) {
    const reset = week.resetsAt!
    const pause = week.percentUsed >= s.weeklyPause
    const key = pause ? 'seven_day_pause' : 'seven_day'
    if (next[key]?.reset !== reset) {
      put(key, reset, pause ? s.weeklyPause : s.weeklyWarn)
      // A pause lasts until every limit that is over its threshold has reset.
      const later = pause && five && fiveMs !== undefined && five.percentUsed >= s.fiveHourSave && fiveMs > weekMs
      steps.push({
        type: pause ? 'weekly-pause' : 'weekly-warn',
        pct: week.percentUsed,
        reset: later ? five.resetsAt! : reset,
        resetMs: later ? fiveMs : weekMs,
      })
    }
  }

  // A 5-hour window that outlasts the weekly pause is left unmarked, so it is guarded once the week resets.
  const outlasts = weekPaused && fiveMs !== undefined && fiveMs > weekMs!
  if (five && fiveMs !== undefined && !outlasts && five.percentUsed >= s.fiveHourSave) {
    const reset = five.resetsAt!
    const save = next.five_hour?.reset !== reset
    const stop = five.percentUsed >= s.fiveHourStop && next.five_hour_hard?.reset !== reset
    if (save || stop) {
      if (save) put('five_hour', reset, s.fiveHourSave)
      if (stop) put('five_hour_hard', reset, s.fiveHourStop)
      steps.push({
        type: save ? 'five-save' : 'five-stop',
        pct: five.percentUsed,
        reset,
        resetMs: fiveMs,
        ...(weekPaused ? { silent: true } : {}),
      })
    }
  }

  return { marks: next, steps, changed }
}
