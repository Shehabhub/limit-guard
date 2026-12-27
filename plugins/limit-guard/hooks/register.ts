// limit-guard: watches the usage limits, saves the work before they run out, and resumes it.
// This file only wires Claude Code events to the parts under lib/.

import type { EngineInterface, Register, SessionContextUsage, SessionRateLimit } from 'claude-code'
import { GROUP,markPoints, nowrap, resumeAt, statusLine, untilReset } from './lib/format'
import { decide, type Step } from './lib/guard'
import { arm, armedSessions, copyAtWork, disarm, isArmed, isCopy, isWindows, stopCommand } from './lib/resume'
import { readSettings, type Mode, type Settings } from './lib/settings'
import { lastError, log, marksKey, modeFile, pruneMarks, readMarks, readMode, sessionId, stateDir, writeMode } from './lib/state'
import {
  AFK_DENY,
  copyDeny,
  guardPrompt,
  hardPrompt,
  modeBlock,
  modeName,
  resetPrompt,
  weeklyPrompt,
  type ResumePlan,
} from './lib/text'

const READ_ONLY = new Set(['Read', 'Grep', 'Glob'])

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** What one load of the module remembers. Everything that must last is in files or $.store. */
type Ctx = {
  settings: Settings
  body: string
  line: string
  repaint?: { cancel(): void }
  seenMode?: Mode
  guardQueue: Promise<void>
}

const currentMode = async ($: EngineInterface,
  ctx: Ctx,
): Promise<Mode> =>
  readMode($, await stateDir($), await sessionId($), ctx.settings.defaultMode)

const paint = async ($: EngineInterface,
  ctx: Ctx,
): Promise<void> => {
  if (ctx.body === '') return
  const next = `${nowrap((await currentMode($, ctx)) === 'afk' ? '🟢 AFK' : '🔴 Standard')}${GROUP}${ctx.body}`
  if (next === ctx.line) return
  ctx.line = next
  $.ui.status(ctx.line)
}

const refresh = async (
  $: EngineInterface,
  ctx: Ctx,
  context: SessionContextUsage,
  limits: readonly SessionRateLimit[],
): Promise<void> => {
  const usd = await $.session.usage().then(u => u.cost?.usd, () => undefined)
  const marks = await readMarks($, await sessionId($)).catch(() => ({}))
  const now = await $.clock.now()
  // The window that the model's own setting gives, not a fixed number.
  const breakdown =
    context.breakdown ??
    (await $.session.usage({ breakdown: 'summary' }).then(u => u.context.breakdown, () => undefined))
  const shown = statusLine({
    context: { ...context, breakdown },
    limits,
    now,
    usd,
    marks,
    timeZone: ctx.settings.timeZone,
    measured: context.tokens !== undefined,
  })
  ctx.body = shown.full
  await paint($, ctx)
  ctx.repaint?.cancel()
  if (shown.pausedUntil !== undefined) {
    ctx.repaint = $.clock.after(shown.pausedUntil - now, () => void refresh($, ctx, context, limits).catch(() => {}))
  }
}

/** A hook that can refuse failed: record it, so /guard shows it. Never throws. */
const noteFailure = async ($: EngineInterface, where: string, why: string): Promise<void> => {
  try {
    await log($, await stateDir($), `ERROR ${where}: ${why}`)
  } catch {
    // The state folder itself may be what failed.
  }
}

/** Put a message in front of the model, now or as the next prompt. */
const tellAgent = async ($: EngineInterface, text: string): Promise<string> => {
  try {
    const appended = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
    if (!appended?.deny) return 'appended'
  } catch {
    // Fall through to a prompt.
  }
  void $.prompt.submit({ text })
  return 'submitted as a prompt (append refused)'
}

const disarmIfArmed = async ($: EngineInterface, dir: string, id: string, why: string): Promise<void> => {
  if (!id || !(await isWindows($)) || !(await isArmed($, dir, id))) return
  const result = await disarm($, dir, id)
  await log($, dir, `${result.startsWith('disarmed') ? '' : 'ERROR '}${why}: background resume ${result}`)
}

const runStep = async ($: EngineInterface,
  ctx: Ctx,
  step: Step, dir: string, id: string): Promise<void> => {
  const mode = await readMode($, dir, id, ctx.settings.defaultMode)
  if (step.type === 'early-reset') {
    await disarmIfArmed($, dir, id, `${step.what} limit reset early`)
    $.ui.toast(`Usage limit reset early (${step.what} now ${step.pct}%): the pause is cleared.`)
    // The message can start a turn by itself, which the user turned off.
    if (!ctx.settings.autoResume) {
      await log($, dir, `early reset of the ${step.what} limit at ${step.pct}%, nothing sent: autoResume is off`)
      return
    }
    const how = await tellAgent($, resetPrompt(mode, step.what, step.pct))
    await log($, dir, `early reset of the ${step.what} limit at ${step.pct}%, message ${how}`)
    return
  }
  const at = resumeAt(step.resetMs, ctx.settings.timeZone)
  if (step.type === 'weekly-warn') {
    $.ui.toast(`7-day limit at ${step.pct}%: the pause starts at ${ctx.settings.weeklyPause}%. It resets about ${at.label}.`)
    await log($, dir, `weekly warning at ${step.pct}%`)
    return
  }
  if (step.silent) {
    await log($, dir, `${step.type} at ${step.pct}% inside the weekly pause: nothing sent`)
    return
  }
  const copy = await isCopy($, id)
  const plan: ResumePlan = { mode, at, copy, logPath: `${dir}/resume.log` }
  const send = async (armed?: string): Promise<void> => {
    const build = step.type === 'weekly-pause' ? weeklyPrompt : step.type === 'five-save' ? guardPrompt : hardPrompt
    const how = await tellAgent($, build(ctx.settings, { ...plan, armed }, step.pct))
    await log($, dir, `${step.type} at ${step.pct}%, message ${how}`)
  }
  const label = step.type === 'weekly-pause' ? '7-day' : '5-hour'
  $.ui.toast(`${label} limit at ${step.pct}%: saving the work. It resets about ${at.label}.`)
  // The second 5-hour warning keeps the task that the first one armed.
  const wanted = step.type !== 'five-stop' && ctx.settings.backgroundResume && !copy && id !== '' && (await isWindows($))
  if (!wanted) return send()
  // Not awaited: starting PowerShell takes seconds, and the message must carry the real result.
  void arm($, { dir, id, resetsAt: step.reset, permissionMode: ctx.settings.permissionMode })
    .then(async result => {
      const ok = result.startsWith('armed')
      const marks = await readMarks($, id)
      // The limit reset early while the task was being scheduled, so the cancel found nothing to remove.
      if (!marks[step.type === 'weekly-pause' ? 'seven_day_pause' : 'five_hour']) {
        await disarmIfArmed($, dir, id, 'the limit reset while the resume was being armed')
        return
      }
      if (ok) {
        await $.store.set(marksKey(id), { ...marks, armed: { reset: step.reset, at: 0 } })
      } else {
        $.ui.toast(`Background resume failed: ${result}`)
      }
      await log($, dir, `${ok ? '' : 'ERROR '}background resume ${result}`)
      await send(result)
    })
    .catch(error => log($, dir, `ERROR after arming: ${message(error)}`))
}

const guard = async ($: EngineInterface,
  ctx: Ctx,
  limits: readonly SessionRateLimit[]): Promise<void> => {
  const dir = await stateDir($)
  const id = await sessionId($)
  const marks = await readMarks($, id)
  const result = decide(limits, marks, await $.clock.now(), ctx.settings)
  if (result.changed) {
    // Recorded before any effect, so a second reading cannot repeat a step.
    await $.store.set(marksKey(id), result.marks)
    await pruneMarks($, marksKey(id)).catch(() => {})
  }
  for (const step of result.steps) {
    await runStep($, ctx, step, dir, id).catch(error => log($, dir, `ERROR ${step.type}: ${message(error)}`))
  }
}

const version = async ($: EngineInterface): Promise<string> =>
  $.fs
    .read(`${$.plugin.root}/.claude-plugin/plugin.json`)
    .then(t => String(JSON.parse(t).version), () => 'unknown')

const report = async ($: EngineInterface,
  ctx: Ctx,
): Promise<string> => {
  const dir = await stateDir($)
  const id = await sessionId($)
  const usage = await $.session.usage().catch(() => undefined)
  const now = await $.clock.now()
  const windows = await isWindows($)
  const limit = (kind: string, label: string, first: string): string => {
    const l = usage?.rateLimits.find(x => x.kind === kind)
    if (!l) return `${label}: not reported, so the guard cannot act on it`
    const left = untilReset(l.resetsAt, now)
    return `${label}: ${l.percentUsed}% used · ${first}${left ? ` · resets in ${left}` : ''}`
  }
  const background = !windows
    ? 'not available on this system (Windows only for now)'
    : !ctx.settings.backgroundResume
      ? 'off (setting backgroundResume)'
      : (await isArmed($, dir, id))
        ? `on, armed for this session, permission mode ${ctx.settings.permissionMode}`
        : `on, not armed yet, permission mode ${ctx.settings.permissionMode}`
  const error = await lastError($, dir)
  return [
    `limit-guard ${await version($)} (beta)`,
    `Mode: ${modeName(await readMode($, dir, id, ctx.settings.defaultMode))} (this session)`,
    limit('five_hour', '5-hour', `save at ${ctx.settings.fiveHourSave}%, stop at ${ctx.settings.fiveHourStop}%`),
    limit('seven_day', '7-day', `warn at ${ctx.settings.weeklyWarn}%, pause at ${ctx.settings.weeklyPause}%`),
    `Resume in this window: ${ctx.settings.autoResume ? 'on' : 'off'}`,
    `Background resume: ${background}`,
    `Last error: ${error || 'none'}`,
    `Files: ${dir}`,
  ].join('\n')
}

const rehearse = async ($: EngineInterface,
  ctx: Ctx,
  percent: number): Promise<string> => {
  const points = markPoints(ctx.settings)
  const head = `Rehearsal at ${percent}% of the 5-hour limit. This is a description only: nothing is saved, sent or scheduled.`
  if (percent < points.five_hour!.min) return `${head}\nNothing would happen: the first step is at ${points.five_hour!.min}%.`
  const dir = await stateDir($)
  const id = await sessionId($)
  const resets = (await $.clock.now()) + 3_600_000
  const at = resumeAt(resets, ctx.settings.timeZone)
  const script =
    !(await isWindows($)) || !id
      ? 'not available here'
      : !ctx.settings.backgroundResume
        ? 'off (setting backgroundResume)'
        : await arm($, { dir, id, resetsAt: new Date(resets).toISOString(), permissionMode: ctx.settings.permissionMode, dryRun: true })
  return [
    head,
    '1. Claude is told to reach a safe point and save the work.',
    ctx.settings.autoResume
      ? `2. Claude is told to schedule one resume in this window (for a real reset at this time: ${at.label}).`
      : '2. No resume in this window (autoResume is off).',
    `3. Background resume script: ${script}`,
    '4. Claude stops and waits.',
  ].join('\n')
}

export const register: Register = (on, options) => {
  const ctx: Ctx = { settings: readSettings(options), body: '', line: '', guardQueue: Promise.resolve() }

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    const dir = await stateDir($)
    try {
      const usage = await $.session.usage()
      await refresh($, ctx, usage.context, usage.rateLimits)
    } catch (error) {
      await log($, dir, `ERROR status at start: ${message(error)}`)
    }
    try {
      ctx.seenMode ??= await currentMode($, ctx)
      // Off means no unattended run at all, so the tasks of other sessions go too.
      if (!ctx.settings.backgroundResume) {
        for (const id of await armedSessions($, dir)) await disarmIfArmed($, dir, id, 'background resume turned off')
      }
    } catch (error) {
      await log($, dir, `ERROR at start: ${message(error)}`)
    }
    for (const command of [
      { name: 'mode', description: 'Switch this session between AFK and Standard Mode', argumentHint: '[afk|standard]' },
      { name: 'guard', description: 'Show the usage guard, or rehearse it without changing anything', argumentHint: '[test [percent]]' },
    ]) {
      await $.command.register(command).catch(error => log($, dir, `ERROR /${command.name} not registered: ${message(error)}`))
    }
    return result
  })

  on('command.run', { command: 'mode' }, async ($, e) => {
    const id = await sessionId($)
    if (!id) return { text: 'Run mode unchanged: this session has no usable id.' }
    const dir = await stateDir($)
    const current = await readMode($, dir, id, ctx.settings.defaultMode)
    const arg = String(e.args ?? '').trim().toLowerCase()
    if (arg && arg !== 'afk' && arg !== 'standard') {
      return { text: `Unknown "${arg}". Use /mode afk, /mode standard, or /mode to toggle.` }
    }
    const want: Mode = arg ? (arg as Mode) : current === 'afk' ? 'standard' : 'afk'
    if (want === current) return { text: `Run mode: ${modeName(current)} (this session only), unchanged.` }
    await writeMode($, dir, id, want)
    await paint($, ctx)
    const effect = want === 'afk' ? 'No questions; works through approved steps.' : 'Stops after each step; asks when a decision is yours.'
    return { text: `Run mode: ${modeName(want)}, this session only. ${effect}` }
  }).catch(($, e, next) => {
    if (next.called) return next(e)
    const why = next.error.message ?? next.error.kind
    void noteFailure($, '/mode', why)
    return { text: `/mode did not finish (${why}). Run /guard to see the mode in force.` }
  })

  on('command.run', { command: 'guard' }, async ($, e) => {
    const [word = '', value] = String(e.args ?? '').trim().toLowerCase().split(/\s+/)
    if (word === '' || word === 'status') return { text: await report($, ctx) }
    if (word === 'test') {
      const percent = value === undefined ? ctx.settings.fiveHourSave : Number(value)
      if (!(percent >= 1 && percent <= 100)) return { text: 'Use /guard test with a percentage from 1 to 100.' }
      return { text: await rehearse($, ctx, percent) }
    }
    return { text: `Unknown "${word}". Use /guard, or /guard test [percent].` }
  }).catch(($, e, next) => {
    if (next.called) return next(e)
    const why = next.error.message ?? next.error.kind
    void noteFailure($, '/guard', why)
    return { text: `/guard failed (${why}).` }
  })

  on('session.measure', async ($, e, next) => {
    // Guard first, so a pause it starts shows on the line at once.
    ctx.guardQueue = ctx.guardQueue
      .then(() => guard($, ctx, e.rateLimits))
      .catch(async error => log($, await stateDir($), `ERROR guard: ${message(error)}`))
    await ctx.guardQueue
    await refresh($, ctx, e.context, e.rateLimits).catch(async error =>
      log($, await stateDir($), `ERROR status: ${message(error)}`),
    )
    return next(e)
  })

  on('prompt.context', async ($, e, next) => {
    const result = await next(e)
    const dir = await stateDir($)
    const id = await sessionId($)
    ctx.seenMode = await readMode($, dir, id, ctx.settings.defaultMode)
    const text = modeBlock(ctx.seenMode, ctx.settings, id, modeFile(dir, id))
    return { ...result, blocks: [...result.blocks, { name: 'runMode', text }] }
  })

  on('turn.start', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    await paint($, ctx).catch(() => {})
    const dir = await stateDir($)
    const id = await sessionId($)
    // The session is running again after the reset, so the background task must not resume it too.
    try {
      const { armed, ...rest } = await readMarks($, id)
      if (armed && (await $.clock.now()) >= Date.parse(armed.reset) && !(await isCopy($, id))) {
        await $.store.set(marksKey(id), rest)
        await disarmIfArmed($, dir, id, 'the session resumed by itself')
      }
    } catch (error) {
      await log($, dir, `ERROR disarm: ${message(error)}`)
    }
    // /mode typed by hand reaches the model with the next turn.
    if (ctx.seenMode === undefined) return result
    const mode = await readMode($, dir, id, ctx.settings.defaultMode)
    if (mode !== ctx.seenMode) {
      ctx.seenMode = mode
      void tellAgent($, `RUN MODE CHANGED by /mode: ${modeBlock(mode, ctx.settings, id, modeFile(dir, id))}`)
    }
    return result
  })

  on('tool.check', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    if ((await currentMode($, ctx)) !== 'afk') return next(e)
    return { decision: 'deny', reason: AFK_DENY }
  }).catch(($, e, next) => {
    if (next.called) return next(e)
    const why = next.error.message ?? next.error.kind
    void noteFailure($, 'question check', why)
    // The mode is unknown, so the user may be away: a question in the reply still reaches them.
    return { decision: 'deny', reason: `limit-guard could not check the run mode (${why}). Put the question in your reply as text.` }
  })

  // One writer: while a background copy of this session is at work, this window only reads.
  on('tool.check', async ($, e, next) => {
    const id = await sessionId($)
    if (!id || READ_ONLY.has(e.tool) || !(await isWindows($)) || (await isCopy($, id))) return next(e)
    const dir = await stateDir($)
    // A check that fails counts as a copy at work.
    const copy = await copyAtWork($, dir, id).catch((): { pid?: number } => ({}))
    if (copy === undefined) return next(e)
    const stop = copy.pid ? stopCommand(copy.pid) : undefined
    const command = String((e.input as { command?: unknown } | undefined)?.command ?? '').trim()
    if (stop && e.tool === 'PowerShell' && command === stop) return next(e)
    return { decision: 'deny', reason: copyDeny(stop) }
  }).catch(($, e, next) => {
    if (next.called) return next(e)
    const why = next.error.message ?? next.error.kind
    void noteFailure($, 'one-writer check', why)
    // A background copy exists only when the user turned it on. Without one, a fault here must not lock the session.
    if (!ctx.settings.backgroundResume || READ_ONLY.has(e.tool)) return next(e)
    return {
      decision: 'deny',
      reason: `limit-guard could not check for a background copy of this session (${why}), so only Read, Grep and Glob are allowed. Turning off the backgroundResume setting lifts this.`,
    }
  })

  on('ui.render', { component: 'PromptHint' }, ($, e, next) =>
    ctx.line === '' ? next(e) : next({ ...e, props: { ...e.props, tail: `  ${ctx.line}` } }),
  )
}
