// Everything the plugin keeps: the state folder, run modes, handled marks and the log.

import type { EngineInterface } from 'claude-code'
import type { Marks } from './format'
import type { Mode } from './settings'

const SESSION_ID = /^[A-Za-z0-9_-]{8,64}$/
const MARK_TTL_MS = 8 * 86_400_000
const LOG_LINES = 200

export async function stateDir($: EngineInterface): Promise<string> {
  const slash = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '')
  const local = await $.env.get('LOCALAPPDATA')
  if (local) return `${slash(local)}/limit-guard`
  const xdg = await $.env.get('XDG_STATE_HOME')
  if (xdg) return `${slash(xdg)}/limit-guard`
  const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || '.'
  return `${slash(home)}/.local/state/limit-guard`
}

/** The session id when it is safe to use in a file or task name, else ''. */
export async function sessionId($: EngineInterface): Promise<string> {
  const id = String((await $.session.id()) ?? '')
  return SESSION_ID.test(id) ? id : ''
}

export const modeFile = (dir: string, id: string): string => `${dir}/modes/${id || 'unknown'}.json`

export async function readMode($: EngineInterface, dir: string, id: string, fallback: Mode): Promise<Mode> {
  if (!id) return fallback
  try {
    const mode = JSON.parse(await $.fs.read(modeFile(dir, id)))?.mode
    return mode === 'afk' || mode === 'standard' ? mode : fallback
  } catch {
    return fallback
  }
}

export async function writeMode($: EngineInterface, dir: string, id: string, mode: Mode): Promise<void> {
  const setAt = new Date(await $.clock.now()).toISOString()
  await $.fs.write(modeFile(dir, id), JSON.stringify({ mode, setAt }))
}

export const marksKey = (id: string): string => (id ? `guard:${id}` : 'guard')

export async function readMarks($: EngineInterface, id: string): Promise<Marks> {
  const stored = (await $.store.get(marksKey(id))) as Record<string, unknown> | undefined
  const marks: Marks = {}
  for (const [key, value] of Object.entries(stored ?? {})) {
    const mark = value as { reset?: unknown; at?: unknown } | null
    if (typeof mark?.reset === 'string' && typeof mark.at === 'number') marks[key] = { reset: mark.reset, at: mark.at }
  }
  return marks
}

/** Drop other sessions' marks once every window they name is long over. */
export async function pruneMarks($: EngineInterface, keep: string): Promise<void> {
  const now = await $.clock.now()
  for (const key of await $.store.keys()) {
    if (key === keep || !key.startsWith('guard:')) continue
    const marks = Object.values(((await $.store.get(key)) ?? {}) as Record<string, { reset?: string }>)
    if (marks.every(m => !(Date.parse(m?.reset ?? '') > now - MARK_TTL_MS))) await $.store.delete(key)
  }
}

let logQueue: Promise<void> = Promise.resolve()

/** Append one line to guard.log, keeping the newest lines. Never throws. */
export function log($: EngineInterface, dir: string, line: string): Promise<void> {
  logQueue = logQueue.then(async () => {
    try {
      const file = `${dir}/guard.log`
      const old = await $.fs.read(file).catch(() => '')
      const at = new Date(await $.clock.now()).toISOString()
      const kept = old.split('\n').filter(Boolean).slice(-LOG_LINES)
      await $.fs.write(file, [...kept, `${at} ${line.replace(/\s+/g, ' ')}`].join('\n') + '\n')
    } catch {
      // A log that cannot be written must not stop the guard.
    }
  })
  return logQueue
}

export async function lastError($: EngineInterface, dir: string): Promise<string> {
  const text = await $.fs.read(`${dir}/guard.log`).catch(() => '')
  return text.split('\n').filter(l => l.includes(' ERROR ')).pop() ?? ''
}
