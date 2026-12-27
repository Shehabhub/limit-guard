// Typed view of the plugin's userConfig. Every value is validated here, once.

export type Mode = 'afk' | 'standard'
export type PermissionMode = 'auto' | 'acceptEdits' | 'default'

export type Settings = {
  defaultMode: Mode
  /** IANA zone used to show times; '' means the machine's own zone. */
  timeZone: string
  fiveHourSave: number
  fiveHourStop: number
  weeklyWarn: number
  weeklyPause: number
  autoResume: boolean
  backgroundResume: boolean
  permissionMode: PermissionMode
  saveInstructions: string
  afkRules: string
  standardRules: string
}

type Options = Readonly<Record<string, unknown>>

const percent = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(100, Math.max(1, Math.round(v))) : fallback

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

const zone = (v: unknown): string => {
  const z = text(v)
  if (z === '') return ''
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: z })
    return z
  } catch {
    return ''
  }
}

export function readSettings(options: Options = {}): Settings {
  // The later threshold wins when the two cross: an earlier step is lowered to
  // fit, so nothing ever triggers later than the user asked.
  const fiveHourStop = percent(options.fiveHourStop, 97)
  const fiveHourSave = Math.max(1, Math.min(percent(options.fiveHourSave, 95), fiveHourStop - 1))
  const weeklyPause = percent(options.weeklyPause, 99)
  const weeklyWarn = Math.max(1, Math.min(percent(options.weeklyWarn, 90), weeklyPause - 1))
  const permission = text(options.permissionMode)
  return {
    defaultMode: options.defaultMode === 'afk' ? 'afk' : 'standard',
    timeZone: zone(options.timeZone),
    fiveHourSave,
    fiveHourStop,
    weeklyWarn,
    weeklyPause,
    autoResume: options.autoResume !== false,
    backgroundResume: options.backgroundResume === true,
    // bypassPermissions is deliberately not a choice.
    permissionMode: permission === 'acceptEdits' || permission === 'default' ? permission : 'auto',
    saveInstructions: text(options.saveInstructions),
    afkRules: text(options.afkRules),
    standardRules: text(options.standardRules),
  }
}
