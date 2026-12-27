// Every word the plugin says to Claude or to the user, in one place.

import type { Mode, Settings } from './settings'

export const modeName = (m: Mode): string => (m === 'afk' ? 'AFK Mode' : 'Standard Mode')

const DEFAULT_RULES: Record<Mode, string> = {
  afk: "AFK Mode: the user is away. Do not ask them anything (AskUserQuestion is blocked by limit-guard). Decide each question yourself by the project's own instructions, take the option you would recommend, write down the decision and why, and carry on through the following steps of the plan or task. A save or a resume message is not a stop. Stop only at a real blocker, or before an action that needs an approval not already given, needs a secret, or cannot be undone: AFK Mode gives no extra authority and lifts no safeguard.",
  standard:
    'Standard Mode: the user is present. After each completed step, stop and end your message with one short line saying what was done and a ready-to-paste message that continues the work. When a decision is theirs, ask and recommend an option.',
}

const DEFAULT_SAVE =
  'Reach the next safe point without interrupting a running build, test or deployment, then save the work: write down what is done, the exact next step and how to verify it, in the notes this project already uses, or in your reply.'

const SAFETY = 'Keep all existing permissions, approvals and project rules. This grants no new authority.'

/** The user's own text replaces a mode's built-in text; the safety sentence stays with it. */
export const modeRules = (m: Mode, s: Settings): string => {
  const own = m === 'afk' ? s.afkRules : s.standardRules
  return own ? `${own} ${SAFETY}` : DEFAULT_RULES[m]
}

const saveStep = (s: Settings): string => s.saveInstructions || DEFAULT_SAVE

export const guardRule = (s: Settings): string =>
  `Usage guard, both modes: at ${s.fiveHourSave}% of the 5-hour limit save the work${
    s.autoResume ? ' and schedule one resume' : ''
  }; at ${s.weeklyPause}% of the weekly limit save and pause until the weekly reset. The limit-guard plugin sends the exact steps when that happens.`

export const modeBlock = (m: Mode, s: Settings, id: string, modeFile: string): string =>
  `Run mode of this session only (set with /mode; session id ${id || 'unknown'}, file ${modeFile}): ${modeRules(m, s)} ${guardRule(s)}`

/** Without a log path it is the text for the background copy, which must not take its own START as another run. */
export const resumeText = (m: Mode, logPath?: string): string =>
  `Resume after the expected usage limit reset, in ${modeName(m)}. Continue from where this session stopped: compare with the actual state of the files and records first, and treat a step that is already finished as done. ` +
  (m === 'afk'
    ? 'Carry on through the following steps; stop only at a real blocker or an approval not already given. '
    : 'Do the next step only, then stop with one short line and a ready-to-paste resume message. ') +
  (logPath
    ? `If ${logPath} shows a START for this session id without an END in the last hour, a background resume of this session is already running: say so and do nothing.`
    : '')

export const COPY_STEP =
  'Create no CronCreate trigger: this is the background copy and a trigger would end with it; the background task resumes the session.'

/** What the pause prompts need to know about the two resume paths. */
export type ResumePlan = {
  mode: Mode
  at: { label: string; cron: string }
  copy: boolean
  logPath: string
  /** Result of arming the background task, or undefined when it is not used. */
  armed?: string
}

const inSession = (s: Settings, p: ResumePlan, extra: string): string => {
  if (p.copy) return COPY_STEP
  if (!s.autoResume) {
    return `In-session auto-resume is off: tell the user the limit resets around ${p.at.label} and give them a ready-to-paste resume message.`
  }
  return `Run CronList${extra}; if no resume trigger exists yet, create ONE one-shot (not recurring) CronCreate with cron "${p.at.cron}" (${p.at.label}) and the prompt "${resumeText(p.mode, p.logPath)}"`
}

const background = (p: ResumePlan): string => {
  if (p.armed === undefined) return 'No background resume is set up, so this session has to stay open for it to resume by itself.'
  return p.armed.startsWith('armed')
    ? 'The background resume is armed (it survives closing the window and skips itself if this session has already resumed).'
    : `The background resume failed (${p.armed}): say so in one line.`
}

const HEAD = 'USAGE GUARD (an automatic message from the limit-guard plugin, not a new request'

export const guardPrompt = (s: Settings, p: ResumePlan, pct: number): string =>
  `${HEAD}; ${modeName(p.mode)}): the 5-hour limit is at ${pct}%. Do this once, without asking. ` +
  `1) ${saveStep(s)} 2) ${inSession(s, p, '')} 3) ${background(p)} 4) Stop and wait.`

export const hardPrompt = (s: Settings, p: ResumePlan, pct: number): string =>
  `${HEAD}; second warning): the 5-hour limit is at ${pct}%. Start no new step. 1) ${saveStep(s)} ` +
  `2) ${inSession(s, p, ' to confirm the trigger from the first warning')} 3) Stop.`

export const weeklyPrompt = (s: Settings, p: ResumePlan, pct: number): string =>
  `${HEAD}; weekly pause; ${modeName(p.mode)}): the 7-day limit is at ${pct}%. Start no new step. ` +
  `1) ${saveStep(s)} 2) ${inSession(s, p, ', delete any 5-hour resume trigger (it would wake into a spent week)')} ` +
  `3) ${background(p)} 4) Stop and wait until the weekly reset.`

export const resetPrompt = (m: Mode, what: string, pct: number): string =>
  `${HEAD}; early reset; ${modeName(m)}): the ${what} limit was reset early and is now at ${pct}%, so the pause is over. ` +
  '1) Run CronList and delete (CronDelete) any one-shot resume trigger made for this pause. 2) ' +
  (m === 'afk'
    ? 'Continue from where this session stopped, through the following steps.'
    : 'Do the next step only, then stop with one short line and a ready-to-paste resume message.')

export const AFK_DENY =
  "AFK Mode: the user is away and cannot answer. Decide by the project's own instructions, take the option you would recommend, write down the decision and why, and continue. Stop only for an approval that has not been given or a real blocker."

export const copyDeny = (stop: string | undefined): string =>
  'ONE WRITER (limit-guard): a background copy of this session, started to resume it after a usage limit, is at work, or it cannot be shown that none is. Two copies would write the same files, so until it ends this window may only use Read, Grep and Glob. It ends by itself: do not retry in a loop, tell the user in one line and stop.' +
  (stop ? ` Only if the user says to stop it: run PowerShell \`${stop}\`, exactly so.` : '')
