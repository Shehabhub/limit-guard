// The background resume: a Windows scheduled task, and the one-writer check for its copy.

import type { EngineInterface } from 'claude-code'
import { pwshArgv, q } from './argv'
import { resumeText } from './text'

const LEASE_WAIT_MS = 5_000
const TIMEOUT_MS = 30_000

export async function isWindows($: EngineInterface): Promise<boolean> {
  return (await $.env.get('OS')) === 'Windows_NT'
}

/** True inside the headless session that the background task started. */
export async function isCopy($: EngineInterface, id: string): Promise<boolean> {
  // A marker that cannot be read is no marker, so the one-writer check still applies to this window.
  const run = await $.env.get('LIMIT_GUARD_RESUME_RUN').catch(() => undefined)
  return run === 'new' || (id !== '' && run === id)
}

export const stopCommand = (pid: number): string => `taskkill /PID ${pid} /T /F`

function script($: EngineInterface, name: string): string {
  return `${$.plugin.root}/resume/${name}`
}

function run($: EngineInterface, command: string) {
  // Run from the plugin's own folder: Windows looks for cmd and pwsh in the working folder first,
  // and the session's folder is a project that may hold a file of that name.
  return $.process.run(pwshArgv(`${command}; exit $LASTEXITCODE`), { cwd: $.plugin.root, timeoutMs: TIMEOUT_MS })
}

/** A background copy of this session that may be writing, or undefined when there is none. */
export async function copyAtWork($: EngineInterface, dir: string, id: string): Promise<{ pid?: number } | undefined> {
  const lease = `${dir}/resume.lease-${id}`
  const claim = `${dir}/resume.running-${id}.json`
  const end = (await $.clock.now()) + LEASE_WAIT_MS
  // The running copy holds the lease open: it exists but cannot be read.
  let held = false
  while ((held = (await $.fs.exists(lease)) && !(await $.fs.read(lease).then(() => true, () => false)))) {
    if ((await $.clock.now()) >= end) break
    await $.clock.sleep(500)
  }
  if (!held) {
    if (!(await $.fs.exists(claim))) return undefined
    const probe = await run($, `& ${q(script($, 'Resume-Session.ps1'))} -Probe -SessionId ${q(id)} -StateDir ${q(dir)}`)
    if (probe.exitCode === 0) return undefined
  }
  const pid = await $.fs
    .read(claim)
    .then(t => Number(JSON.parse(t)?.runnerPid), () => 0)
    .catch(() => 0)
  return Number.isInteger(pid) && pid > 0 ? { pid } : {}
}

let queue: Promise<unknown> = Promise.resolve()

/** Arm and disarm run one at a time, in the order they were asked for. */
const inOrder = (work: () => Promise<string>): Promise<string> => {
  const result = queue.then(work)
  queue = result.catch(() => {})
  return result
}

async function runArm($: EngineInterface, args: string, ok: string, notOk: string): Promise<string> {
  try {
    const r = await run($, `& ${q(script($, 'Arm-Resume.ps1'))}${args}`)
    const lines = `${r.stdout}\n${r.stderr}`.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    const out = lines[lines.length - 1] ?? ''
    return r.exitCode === 0 ? `${ok} (${out})`.slice(0, 300) : `${notOk}, exit ${r.exitCode}: ${lines[0] ?? ''} | ${out}`.slice(0, 300)
  } catch (error) {
    return `${notOk}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300)
  }
}

export function isArmed($: EngineInterface, dir: string, id: string): Promise<boolean> {
  return $.fs.exists(`${dir}/resume-${id}.json`)
}

/** Every session that has a background resume waiting. */
export async function armedSessions($: EngineInterface, dir: string): Promise<string[]> {
  const entries = await $.fs.list(dir).catch(() => [])
  return entries.flatMap(entry => /^resume-([A-Za-z0-9_-]{8,64})\.json$/.exec(entry.name)?.[1] ?? [])
}

export type ArmRequest = {
  dir: string
  id: string
  resetsAt: string
  permissionMode: string
  /** Check everything and schedule nothing. */
  dryRun?: boolean
}

export function arm($: EngineInterface, request: ArmRequest): Promise<string> {
  const { dir, id, resetsAt, permissionMode, dryRun } = request
  return inOrder(async () => {
    try {
      const root = await $.session.root()
      const model = await $.session.model().catch(() => '')
      if (!dryRun) {
        await $.fs.write(
          `${dir}/prompt-${id}.json`,
          JSON.stringify({ standard: resumeText('standard'), afk: resumeText('afk') }),
        )
      }
      const args =
        ` -SessionId ${q(id)} -Root ${q(root)} -ResetUtc ${q(resetsAt)} -StateDir ${q(dir)}` +
        ` -PermissionMode ${q(permissionMode)}${model ? ` -Model ${q(model)}` : ''}${dryRun ? ' -DryRun' : ''}`
      return await runArm($, args, dryRun ? 'dry run ok' : 'armed', 'NOT armed')
    } catch (error) {
      return `NOT armed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300)
    }
  })
}

export function disarm($: EngineInterface, dir: string, id: string): Promise<string> {
  return inOrder(() => runArm($, ` -Disarm -SessionId ${q(id)} -StateDir ${q(dir)}`, 'disarmed', 'NOT disarmed'))
}
