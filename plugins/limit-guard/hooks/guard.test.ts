import { expect, mock, test } from 'claude-code/testing'

// Every test runs against a faked world: files, environment, processes and the clock. Nothing touches the real machine.

const NOW = '2026-11-21T10:00:00Z'
const RESET = '2026-11-21T13:40:00Z'
const WEEK_RESET = '2026-11-25T08:00:00Z'
const SID = 'sess-1234'
const DIR = 'C:/state/limit-guard'

const five = (percentUsed: number, resetsAt = RESET) => ({ kind: 'five_hour' as const, percentUsed, resetsAt })
const week = (percentUsed: number, resetsAt = WEEK_RESET) => ({ kind: 'seven_day' as const, percentUsed, resetsAt })

const AFK = '{"mode":"afk"}'
const STANDARD = '{"mode":"standard"}'
const UTC = { options: { timeZone: 'UTC' } }
const BACKGROUND = { options: { timeZone: 'UTC', backgroundResume: true } }

type Setup = {
  mode?: string | null
  sid?: string
  env?: Record<string, string | Error>
  appendDenied?: boolean
  store?: Record<string, unknown>
  files?: Record<string, string> // extra files, by name under the state folder
  held?: string[] // files that exist and cannot be read (an open lease)
  probe?: number
  armExit?: number
  armGate?: Promise<void> // holds the arm script, as a slow PowerShell start does
}

const world = ($: any, on: any, setup: Setup = {}) => {
  const sid = setup.sid ?? SID
  const env: Record<string, string | Error | undefined> = { OS: 'Windows_NT', LOCALAPPDATA: 'C:/state', ...setup.env }
  const files: Record<string, string> = {}
  for (const [name, text] of Object.entries(setup.files ?? {})) files[`${DIR}/${name}`] = text
  if (setup.mode !== null) files[`${DIR}/modes/${sid}.json`] = setup.mode ?? STANDARD
  const held = new Set((setup.held ?? []).map(name => `${DIR}/${name}`))

  const sent: string[] = []
  const via: string[] = []
  const toasts: string[] = []
  const status: string[] = []
  const scripts: string[] = []
  const argvs: string[][] = []
  const cwds: string[] = []
  const writes: string[] = []
  const limits: any[] = []
  const usage = { context: { window: 1_000_000, tokens: 100_000, percent: 10 } as any, rateLimits: limits }

  const clock = mock.clock(on, { now: Date.parse(NOW) })
  const store: Record<string, any> = setup.store ?? {}
  on('store.get', (_: any, e: any) => ({ value: store[e.key] }))
  on('store.set', (_: any, e: any) => ((store[e.key] = JSON.parse(JSON.stringify(e.value))), { value: undefined }))
  on('store.delete', (_: any, e: any) => (delete store[e.key], { value: undefined }))
  on('store.keys', () => ({ value: Object.keys(store) }))

  on('env.get', (_: any, e: any) => {
    const v = env[e.name]
    return v instanceof Error ? { deny: v.message } : { value: v }
  })
  // Outside Windows `C:/state` is a relative path, so the engine puts the working folder in front of it.
  const path = (p: string) => p.replace(/\\/g, '/').replace(/^.*\/(?=C:\/state\/)/, '')
  on('fs.exists', (_: any, e: any) => ({ value: path(e.path) in files || held.has(path(e.path)) }))
  on('fs.read', (_: any, e: any) => {
    const p = path(e.path)
    if (p.endsWith('.claude-plugin/plugin.json')) return { value: '{"version":"9.9.9"}' }
    return held.has(p) || !(p in files) ? { deny: 'ENOENT' } : { value: files[p] }
  })
  on('fs.list', (_: any, e: any) => {
    const under = `${path(e.path)}/`
    const names = Object.keys(files).filter(p => p.startsWith(under) && !p.slice(under.length).includes('/'))
    return { value: names.map(p => ({ name: p.slice(under.length), kind: 'file', size: 1, mtimeMs: 0, isLink: false })) }
  })
  on('fs.write', (_: any, e: any) => {
    files[path(e.path)] = e.text
    writes.push(path(e.path))
    return { value: undefined }
  })
  on('process.run', async (_: any, e: any) => {
    argvs.push([...e.argv])
    cwds.push(String(e.init?.cwd ?? e.cwd ?? ''))
    const script = decode(e.argv)
    scripts.push(script)
    const probe = script.includes(' -Probe ')
    if (setup.armGate && !probe && !script.includes(' -Disarm ')) await setup.armGate
    const exitCode = probe ? (setup.probe ?? 0) : (setup.armExit ?? 0)
    if (!probe && exitCode === 0 && script.includes('Arm-Resume.ps1')) {
      if (script.includes(' -Disarm ')) delete files[`${DIR}/resume-${/-SessionId '([^']+)'/.exec(script)![1]}.json`]
      else if (!script.includes(' -DryRun')) files[`${DIR}/resume-${sid}.json`] = '{}'
    }
    return { value: { exitCode, stdout: exitCode === 0 ? 'ARMED test' : 'ARM_FAILED: test', stderr: '' } }
  })

  on('session.usage', () => ({ value: usage }))
  on('session.measure', (_: any, e: any) => ({ changed: e.changed }))
  on('session.id', () => ({ value: sid }))
  on('session.root', () => ({ value: "C:/Work/It's A Project" }))
  on('session.model', () => ({ value: 'some-model' }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: undefined }))
  on('session.append', (_: any, e: any, next: any) =>
    setup.appendDenied ? { deny: 'refused' } : (sent.push(e.message.content[0].text), via.push('append'), next(e)),
  )
  on('prompt.submit', (_: any, e: any) => (sent.push(e.text), via.push('prompt'), { text: e.text }))
  on('prompt.context', (_: any, e: any) => ({ blocks: e.blocks }))
  on('turn.start', () => ({ turnId: 't1' }))
  on('tool.check', () => ({ decision: 'ask' }))
  on('ui.toast', (_: any, e: any) => (toasts.push(e.text), { value: undefined }))
  on('ui.status', (_: any, e: any) => {
    status.push((typeof e === 'string' ? e : JSON.stringify(e)).replace(/\u00a0/g, ' '))
    return { value: undefined }
  })

  const log = () => files[`${DIR}/guard.log`] ?? ''
  return { sent, via, toasts, status, scripts, argvs, cwds, writes, files, store, usage, limits, clock, log }
}

const decode = (argv: readonly string[]) => {
  const bin = atob(argv[argv.indexOf('-EncodedCommand') + 1]!)
  return Array.from({ length: bin.length / 2 }, (_, i) =>
    String.fromCharCode(bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)),
  ).join('')
}

const settle = () => new Promise(r => (globalThis as any).setTimeout(r, 30)) // arming and messages run in the background

const measure = async ($: any, rateLimits: any[], context: any = { window: 1_000_000, tokens: 100_000, percent: 10 }) => {
  await $.session.measure({ context, rateLimits, changed: ['rateLimits'] })
  await settle()
}

// ---- The 5-hour limit -------------------------------------------------------------------------------------------------------

test('below the save point nothing is sent, armed or said', BACKGROUND, async ($, on) => {
  const w = world($, on)
  await measure($, [five(94)])
  expect(w.sent).toHaveLength(0)
  expect(w.scripts).toHaveLength(0)
  expect(w.toasts).toHaveLength(0)
})

test('95% asks for a save and one resume just after the reset, once per window', UTC, async ($, on) => {
  const w = world($, on, { mode: AFK })
  await measure($, [five(95)])
  await measure($, [five(96)])
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]).toContain('5-hour limit is at 95%')
  expect(w.sent[0]).toContain('13:42')
  expect(w.sent[0]).toContain('CronCreate')
  expect(w.sent[0]).toMatch(/"\d+ \d+ \d+ \d+ \*"/)
  expect(w.sent[0]).toContain('AFK Mode')
  expect(w.sent[0]).toContain('Carry on through the following steps')
  expect(w.toasts).toHaveLength(1)
})

test('Standard Mode saves too, and resumes one step only', UTC, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95)])
  expect(w.sent[0]).toContain('Standard Mode')
  expect(w.sent[0]).toContain('Do the next step only')
  expect(w.sent[0]).not.toContain('Carry on through')
})

test('97% gives a second warning once, and jumping straight past it gives only the first', UTC, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95)])
  await measure($, [five(97)])
  await measure($, [five(98)])
  expect(w.sent).toHaveLength(2)
  expect(w.sent[1]).toContain('second warning')
  expect(w.sent[1]).toContain('Start no new step')
})

test('a first reading above the stop point sends one save message', UTC, async ($, on) => {
  const w = world($, on)
  await measure($, [five(99)])
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]).not.toContain('second warning')
})

test('a new window is handled again', UTC, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95)])
  await measure($, [five(95, '2026-11-21T18:40:00Z')])
  expect(w.sent).toHaveLength(2)
})

test('the thresholds come from the settings', { options: { fiveHourSave: 80, fiveHourStop: 85 } }, async ($, on) => {
  const w = world($, on)
  await measure($, [five(80)])
  await measure($, [five(85)])
  expect(w.sent).toHaveLength(2)
})

test('raising a threshold in the middle of a window does not fake an early reset', { options: { fiveHourSave: 98, fiveHourStop: 99 } }, async ($, on) => {
  const w = world($, on, { store: { [`guard:${SID}`]: { five_hour: { reset: RESET, at: 95 } } } })
  await measure($, [five(96)])
  expect(w.sent).toHaveLength(0)
})

test('autoResume off asks for a save and no resume', { options: { autoResume: false } }, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95)])
  expect(w.sent[0]).toContain('In-session auto-resume is off')
  expect(w.sent[0]).not.toContain('create ONE one-shot')
})

test('your own save instructions replace the default ones', { options: { saveInstructions: 'RUN THE SAVE SCRIPT' } }, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95)])
  expect(w.sent[0]).toContain('RUN THE SAVE SCRIPT')
})

test('a refused append falls back to a prompt, so the message is never lost', UTC, async ($, on) => {
  const w = world($, on, { appendDenied: true })
  await measure($, [five(95)])
  expect(w.via).toEqual(['prompt'])
  expect(w.sent[0]).toContain('USAGE GUARD')
})

test('decisions are logged, and one crossing keeps every line', BACKGROUND, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95)])
  expect(w.log()).toContain('five-save at 95%')
  expect(w.log()).toContain('background resume armed')
  expect(w.log()).toContain('message appended')
})

// ---- The background resume --------------------------------------------------------------------------------------------------

test('the background resume is off unless the user turns it on', UTC, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95)])
  expect(w.scripts).toHaveLength(0)
  expect(w.sent[0]).toContain('No background resume is set up')
})

test('turned on, it arms once per window with safe arguments', BACKGROUND, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95)])
  await measure($, [five(97)])
  expect(w.scripts).toHaveLength(1)
  const argv = w.argvs[0]!
  expect(argv.filter(a => /\s/.test(a))).toEqual([]) // the host does not quote arguments
  expect(argv.slice(0, 3)).toEqual(['cmd', '/c', 'pwsh'])
  // Not the project's folder, where Windows would look for cmd and pwsh first.
  expect(w.cwds[0]).toContain('limit-guard')
  expect(w.cwds[0]).not.toContain('Project')
  const script = w.scripts[0]!
  expect(script).toContain('Arm-Resume.ps1')
  expect(script).toContain(`-SessionId '${SID}'`)
  expect(script).toContain(`-ResetUtc '${RESET}'`)
  expect(script).toContain("-Root 'C:/Work/It''s A Project'") // a quote cannot break out of the string
  expect(script).toContain("-PermissionMode 'auto'")
  expect(script).not.toMatch(/dangerously|bypass/i)
  expect(w.files[`${DIR}/prompt-${SID}.json`]).toContain('AFK Mode')
  // The background copy writes START itself, so its own text must not tell it to stop on one.
  expect(w.files[`${DIR}/prompt-${SID}.json`]).not.toContain('START')
  expect(w.sent[0]).toContain('The background resume is armed')
})

test('the permission mode setting reaches the script', { options: { backgroundResume: true, permissionMode: 'default' } }, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95)])
  expect(w.scripts[0]).toContain("-PermissionMode 'default'")
})

test('a failed arm is said and logged, never reported as armed', BACKGROUND, async ($, on) => {
  const w = world($, on, { armExit: 1 })
  await measure($, [five(95)])
  expect(w.sent[0]).toContain('The background resume failed')
  expect(w.sent[0]).not.toContain('The background resume is armed')
  expect(w.toasts.join(' ')).toContain('Background resume failed')
  expect(w.log()).toContain('ERROR background resume NOT armed')
})

test('nothing is armed on a system that is not Windows', BACKGROUND, async ($, on) => {
  const w = world($, on, { env: { OS: 'linux' } })
  await measure($, [five(95)])
  expect(w.scripts).toHaveLength(0)
  expect(w.sent).toHaveLength(1)
})

test('an unusable session id arms nothing', BACKGROUND, async ($, on) => {
  const w = world($, on, { sid: '../x' })
  await measure($, [five(95)])
  expect(w.scripts).toHaveLength(0)
})

test('the background copy arms nothing and makes no trigger of its own', BACKGROUND, async ($, on) => {
  const w = world($, on, { env: { LIMIT_GUARD_RESUME_RUN: SID } })
  await measure($, [five(95)])
  expect(w.scripts).toHaveLength(0)
  expect(w.sent[0]).toContain('Create no CronCreate trigger')
  expect(w.sent[0]).not.toContain('create ONE one-shot')
})

test('a session that runs again after the reset disarms the background resume', BACKGROUND, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95)])
  await w.clock.advance(4 * 3_600_000)
  await ($ as any).turn.start({ turnId: 't1' })
  await settle()
  expect(w.scripts.at(-1)).toContain(' -Disarm ')
  expect(w.store[`guard:${SID}`].armed).toBe(undefined)
})

test('turning the background resume off disarms what was left armed', UTC, async ($, on) => {
  const w = world($, on, { files: { [`resume-${SID}.json`]: '{}' } })
  await ($ as any).session.start({ cwd: 'C:/Work' })
  await settle()
  expect(w.scripts.at(-1)).toContain(' -Disarm ')
  expect(w.log()).toContain('background resume turned off')
})

test('turning background resume off removes the waiting task of every session', UTC, async ($, on) => {
  const w = world($, on, { files: { 'resume-other-session-9.json': '{}', 'resume-sess-1234.json': '{}', 'resume.log': '' } })
  await ($ as any).session.start({ cwd: 'C:/Work' })
  await settle()
  const disarms = w.scripts.filter(s => s.includes(' -Disarm '))
  expect(disarms).toHaveLength(2)
  expect(disarms.join('\n')).toContain("'other-session-9'")
  expect(disarms.join('\n')).toContain("'sess-1234'")
})

// ---- Early resets and the weekly limit --------------------------------------------------------------------------------------

test('an early 5-hour reset clears the pause once and says so', BACKGROUND, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95)])
  await measure($, [five(10)])
  await measure($, [five(11)])
  expect(w.sent).toHaveLength(2)
  expect(w.sent[1]).toContain('early reset')
  expect(w.sent[1]).toContain('CronDelete')
  expect(w.scripts.at(-1)).toContain(' -Disarm ')
})

test('an early reset while the resume is still being armed cancels it', BACKGROUND, async ($, on) => {
  let release!: () => void
  const w = world($, on, { armGate: new Promise<void>(resolve => (release = resolve)) })
  await measure($, [five(95)])
  await measure($, [five(10)])
  release()
  await settle()
  expect(w.files[`${DIR}/resume-${SID}.json`]).toBe(undefined)
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]).toContain('early reset')
  expect(w.store[`guard:${SID}`].armed).toBe(undefined)
})

test('after an early reset the guard can fire again', UTC, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95)])
  await measure($, [five(10)])
  await measure($, [five(95)])
  expect(w.sent).toHaveLength(3)
})

test('with autoResume off an early reset sends nothing that could start work', { options: { autoResume: false } }, async ($, on) => {
  const w = world($, on, { appendDenied: true })
  await measure($, [five(95)])
  await measure($, [five(10)])
  expect(w.sent).toHaveLength(1) // only the request to save
  expect(w.log()).toContain('nothing sent: autoResume is off')
})

test('a weekly pause lasts until a later 5-hour reset', BACKGROUND, async ($, on) => {
  const early = '2026-11-21T12:00:00Z'
  const w = world($, on)
  await measure($, [five(97), week(99, early)])
  expect(w.scripts).toHaveLength(1)
  expect(w.scripts[0]).toContain(`-ResetUtc '${RESET}'`)
})

test('a 5-hour limit that outlasts the weekly pause is guarded after it', UTC, async ($, on) => {
  const early = '2026-11-21T12:00:00Z'
  const w = world($, on)
  await measure($, [five(10), week(99, early)])
  await measure($, [five(97), week(99, early)])
  expect(w.sent).toHaveLength(1)
  await w.clock.advance(3 * 3_600_000) // the week has reset, the 5-hour window has not
  await measure($, [five(97), week(2, '2026-11-28T08:00:00Z')])
  expect(w.sent.some(t => t.includes('5-hour limit is at 97%'))).toBe(true)
})

test('90% of the week only warns', UTC, async ($, on) => {
  const w = world($, on)
  await measure($, [five(10), week(90)])
  await measure($, [five(10), week(91)])
  expect(w.sent).toHaveLength(0)
  expect(w.toasts).toHaveLength(1)
  expect(w.toasts[0]).toContain('pause starts at 99%')
})

test('99% of the week pauses and keeps the 5-hour guard quiet', UTC, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95), week(99)])
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]).toContain('weekly pause')
  expect(w.log()).toContain('inside the weekly pause')
})

test('an early weekly reset with the 5-hour limit still high guards at once', UTC, async ($, on) => {
  const w = world($, on)
  await measure($, [five(95), week(99)])
  await measure($, [five(96), week(5)])
  expect(w.sent.some(t => t.includes('early reset'))).toBe(true)
  expect(w.sent.some(t => t.includes('5-hour limit is at 96%'))).toBe(true)
})

test('marks older than eight days are removed, recent ones are kept', UTC, async ($, on) => {
  const w = world($, on, {
    store: {
      'guard:old-session-1': { five_hour: { reset: '2026-11-01T00:00:00Z', at: 95 } },
      'guard:new-session-1': { five_hour: { reset: '2026-11-20T00:00:00Z', at: 95 } },
    },
  })
  await measure($, [five(95)])
  expect(Object.keys(w.store).sort()).toEqual(['guard:new-session-1', `guard:${SID}`])
})

// ---- Run modes --------------------------------------------------------------------------------------------------------------

const ask = ($: any) => $.tool.check({ tool: 'AskUserQuestion', input: {} } as any) as Promise<any>

test('AFK Mode refuses questions', async ($, on) => {
  world($, on, { mode: AFK })
  const r = await ask($)
  expect(r.decision).toBe('deny')
  expect(r.reason).toContain('AFK Mode')
})

test('Standard Mode, or no choice yet, lets questions through', async ($, on) => {
  world($, on, { mode: null })
  expect((await ask($)).decision).toBe('ask')
})

test('the default mode setting applies when the session has made no choice', { options: { defaultMode: 'afk' } }, async ($, on) => {
  world($, on, { mode: null })
  expect((await ask($)).decision).toBe('deny')
})

test("another session's AFK does not reach this one", async ($, on) => {
  world($, on, { mode: null, files: { 'modes/other-session-1.json': AFK } })
  expect((await ask($)).decision).toBe('ask')
})

const context = ($: any) => $.prompt.context({ blocks: [{ name: 'currentDate', text: 'x' }], files: [] } as any) as Promise<any>

test('the context says the mode, its rules and the session file', async ($, on) => {
  world($, on, { mode: AFK })
  const r = await context($)
  expect(r.blocks.map((b: any) => b.name)).toEqual(['currentDate', 'runMode'])
  expect(r.blocks[1].text).toContain('AFK Mode: the user is away')
  expect(r.blocks[1].text).toContain('Usage guard, both modes')
  expect(r.blocks[1].text).toContain(`${DIR}/modes/${SID}.json`)
})

test('your own mode rules replace the default ones', { options: { standardRules: 'MY OWN RULES' } }, async ($, on) => {
  world($, on)
  const text = (await context($)).blocks[1].text
  expect(text).toContain('MY OWN RULES')
  expect(text).toContain('This grants no new authority')
  expect(text.includes('Standard Mode: the user is present')).toBe(false)
})

const run = async ($: any, command: string, args = '') => {
  const r: any = await $.command.run({ command, args })
  await settle()
  return String(r?.text ?? JSON.stringify(r))
}

test("/mode toggles and writes only this session's file", async ($, on) => {
  const w = world($, on)
  expect(await run($, 'mode')).toContain('AFK Mode')
  expect(w.writes).toEqual([`${DIR}/modes/${SID}.json`])
  expect(await run($, 'mode', 'afk')).toContain('unchanged')
  expect(await run($, 'mode')).toContain('Standard Mode')
  expect(w.writes).toHaveLength(2)
})

test('/mode with an unusable session id writes nothing', async ($, on) => {
  const w = world($, on, { sid: '../x' })
  expect(await run($, 'mode', 'afk')).toContain('unchanged')
  expect(w.writes).toHaveLength(0)
})

test('/mode with an unknown word changes nothing', async ($, on) => {
  const w = world($, on)
  expect(await run($, 'mode', 'party')).toContain('Unknown')
  expect(w.writes).toHaveLength(0)
})

test('a mode changed by /mode reaches the model at the next turn', async ($, on) => {
  const w = world($, on)
  await context($)
  w.files[`${DIR}/modes/${SID}.json`] = AFK
  await ($ as any).turn.start({ turnId: 't1' })
  await settle()
  expect(w.sent[0]).toContain('RUN MODE CHANGED')
  expect(w.sent[0]).toContain('AFK Mode')
})

// ---- /guard -----------------------------------------------------------------------------------------------------------------

test('/guard reports the mode, the limits and the background resume', UTC, async ($, on) => {
  const w = world($, on)
  w.limits.push(five(40))
  const text = await run($, 'guard')
  expect(text).toContain('limit-guard 9.9.9 (beta)')
  expect(text).toContain('Standard Mode')
  expect(text).toContain('5-hour: 40% used')
  expect(text).toContain('7-day: not reported')
  expect(text).toContain('Background resume: off')
  expect(text).toContain('Last error: none')
})

test('/guard test describes the steps and changes nothing', UTC, async ($, on) => {
  const w = world($, on)
  const text = await run($, 'guard', 'test')
  expect(text).toContain('Rehearsal at 95%')
  expect(text).toContain('off (setting backgroundResume)')
  expect(w.sent).toHaveLength(0)
  expect(w.writes).toHaveLength(0)
  expect(w.scripts).toHaveLength(0)
  expect(Object.keys(w.store)).toHaveLength(0)
})

test('/guard test with the background resume on runs the script as a dry run', BACKGROUND, async ($, on) => {
  const w = world($, on)
  expect(await run($, 'guard', 'test')).toContain('dry run ok')
  expect(w.scripts).toHaveLength(1)
  expect(w.scripts[0]).toContain(' -DryRun')
  expect(w.writes).toHaveLength(0)
  expect(w.sent).toHaveLength(0)
})

test('/guard test below the first step, or with a bad number, says so', UTC, async ($, on) => {
  world($, on)
  expect(await run($, 'guard', 'test 50')).toContain('Nothing would happen')
  expect(await run($, 'guard', 'test abc')).toContain('from 1 to 100')
  expect(await run($, 'guard', 'nonsense')).toContain('Unknown')
})

// ---- The status line --------------------------------------------------------------------------------------------------------

test('the status line leads with the mode and shows each limit with its reset', UTC, async ($, on) => {
  const w = world($, on, { mode: AFK })
  await measure($, [five(10), week(20)])
  const line = w.status.at(-1)!
  expect(line).toContain('AFK')
  expect(line).toContain('5h')
  expect(line).toContain('10%')
  expect(line).toContain('3h 40m')
  expect(line).toContain('7d')
  expect(line).not.toContain('paused')
})

test('the context figure uses the window of the current model, not a fixed number', UTC, async ($, on) => {
  const w = world($, on)
  const at = (rawMaxTokens: number) => ({ window: 1_000_000, tokens: 100_000, percent: 10, breakdown: { rawMaxTokens } })
  await measure($, [five(10)], at(250_000))
  expect(w.status.at(-1)).toContain('40% · 100k')
  await measure($, [five(11)], at(125_000))
  expect(w.status.at(-1)).toContain('80% · 100k')
})

test('a pause shows on the line and leaves it by itself', UTC, async ($, on) => {
  const w = world($, on)
  w.limits.push(five(95))
  await measure($, [five(95)])
  expect(w.status.at(-1)).toContain('paused, resumes 13:42')
  await w.clock.advance(3 * 3_600_000 + 43 * 60_000)
  await settle()
  expect(w.status.at(-1)).not.toContain('paused')
})

// ---- One writer while a background copy works -------------------------------------------------------------------------------

const check = async ($: any, w: ReturnType<typeof world>, tool: string, input: unknown = {}) => {
  const asked = $.tool.check({ tool, input } as any)
  for (let i = 0; i < 14; i++) {
    await new Promise(r => (globalThis as any).setTimeout(r, 2))
    await w.clock.advance(500)
  }
  return (await asked) as any
}

const CLAIM = { [`resume.running-${SID}.json`]: '{"runnerPid":4242}' }
const STOP = 'taskkill /PID 4242 /T /F'

test('with no background copy, tools pass and no process is started', async ($, on) => {
  const w = world($, on)
  expect((await check($, w, 'Bash')).decision).toBe('ask')
  expect(w.scripts).toHaveLength(0)
})

test('while a copy works this window may read but not act', async ($, on) => {
  const w = world($, on, { files: CLAIM, probe: 3 })
  expect((await check($, w, 'Read')).decision).toBe('ask')
  const r = await check($, w, 'Bash', { command: 'ls' })
  expect(r.decision).toBe('deny')
  expect(r.reason).toContain(STOP)
})

test('a held lease alone refuses too', async ($, on) => {
  const w = world($, on, { held: [`resume.lease-${SID}`] })
  expect((await check($, w, 'Bash')).decision).toBe('deny')
})

test('only the exact stop command passes', async ($, on) => {
  const w = world($, on, { files: CLAIM, probe: 3 })
  expect((await check($, w, 'PowerShell', { command: STOP })).decision).toBe('ask')
  expect((await check($, w, 'PowerShell', { command: `${STOP}; del x` })).decision).toBe('deny')
  expect((await check($, w, 'PowerShell', { command: 'taskkill /PID 1 /T /F' })).decision).toBe('deny')
})

test('a claim left by a copy that has ended refuses nothing', async ($, on) => {
  const w = world($, on, { files: CLAIM, probe: 0 })
  expect((await check($, w, 'Bash')).decision).toBe('ask')
})

test('an unreadable claim refuses', async ($, on) => {
  const w = world($, on, { held: [`resume.running-${SID}.json`], probe: 3 })
  expect((await check($, w, 'Bash')).decision).toBe('deny')
})

test('the background copy itself is never refused', async ($, on) => {
  const w = world($, on, { files: CLAIM, probe: 3, env: { LIMIT_GUARD_RESUME_RUN: SID } })
  expect((await check($, w, 'Bash')).decision).toBe('ask')
})

test("another session's copy marker is no pass", async ($, on) => {
  const w = world($, on, { files: CLAIM, probe: 3, env: { LIMIT_GUARD_RESUME_RUN: 'other-session-1' } })
  expect((await check($, w, 'Bash')).decision).toBe('deny')
})

test('a marker that cannot be read is no pass', async ($, on) => {
  const w = world($, on, { files: CLAIM, probe: 3, env: { LIMIT_GUARD_RESUME_RUN: new Error('no access') } })
  expect((await check($, w, 'Bash')).decision).toBe('deny')
})

// ---- A hook that can refuse fails: it must not let through what it guards --------------------------------------------------

const broken = (name: string) => ({ [name]: new Error('no access') })

test('a failed mode check refuses the question', async ($, on) => {
  world($, on, { env: broken('LOCALAPPDATA') })
  const r = await ask($)
  expect(r.decision).toBe('deny')
  expect(r.reason).toContain('could not check the run mode')
})

test('a failed one-writer check refuses actions while the background resume is on', BACKGROUND, async ($, on) => {
  const w = world($, on, { env: broken('OS') })
  const r = await check($, w, 'Bash', { command: 'ls' })
  expect(r.decision).toBe('deny')
  expect(r.reason).toContain('backgroundResume')
  expect((await check($, w, 'Read')).decision).toBe('ask')
  expect(w.log()).toContain('ERROR one-writer check')
})

test('a failed one-writer check does not lock a session that has no background resume', UTC, async ($, on) => {
  const w = world($, on, { env: broken('OS') })
  expect((await check($, w, 'Bash', { command: 'ls' })).decision).toBe('ask')
  expect(w.log()).toContain('ERROR one-writer check')
})

test('a failed /mode says so instead of claiming a change', async ($, on) => {
  const w = world($, on, { env: broken('LOCALAPPDATA') })
  const text = await run($, 'mode', 'afk')
  expect(text).toContain('/mode did not finish')
  expect(text).not.toContain('this session only.')
  expect(w.writes).toHaveLength(0)
})

test('a failed /guard says so, and the error is kept for the next report', async ($, on) => {
  const w = world($, on, { env: broken('OS') })
  expect(await run($, 'guard')).toContain('/guard failed')
  expect(w.log()).toContain('ERROR /guard')
})
