# How limit-guard is put together

## Claude Code plugin (`plugins/limit-guard`)

A TypeScript hooks module with no runtime dependencies.

| File | What it holds |
| --- | --- |
| `hooks/register.ts` | wires Claude Code events to the parts below; no rules of its own |
| `hooks/lib/settings.ts` | reads and validates every setting once |
| `hooks/lib/guard.ts` | `decide()`: a pure function from a usage reading to the steps to take |
| `hooks/lib/format.ts` | pure helpers for the status line and reset times |
| `hooks/lib/state.ts` | run mode, handled marks and the log |
| `hooks/lib/resume.ts` | background resume and the one-writer check |
| `hooks/lib/argv.ts` | the only place a PowerShell command line is built |
| `hooks/lib/text.ts` | every message sent to Claude or the user |
| `resume/*.ps1` | the Windows scheduled task and the runner it starts |

## Flow

1. Claude Code reports usage (`session.measure`).
2. `decide()` compares it with the thresholds and with what was already handled for this reset window.
3. The handled mark is stored **before** any effect, so the same step cannot run twice.
4. A step tells Claude to save, asks it to schedule one resume inside the session, and, if turned on, arms the
   background task.
5. A limit that drops well under a handled threshold before its reset time clears the pause.

## Extending it

- **A new limit window:** add its kind to `markPoints()` in `format.ts` and the rule to `decide()` in `guard.ts`.
- **A new setting:** declare it in `.claude-plugin/plugin.json`, then read it in `settings.ts`.
- **Another resume back end** (launchd, systemd timers): the seam is `arm()` and `disarm()` in `resume.ts`; the runner
  must keep the checks of `Resume-Session.ps1` (skip if already resumed, one writer, no added permission).
- **Other wording or language:** `text.ts`.

## Codex plugin (`plugins/limit-guard-codex`)

Python, standard library only. Codex runs `scripts/guard.py` for each hook.

| File | What it holds |
| --- | --- |
| `scripts/core.py` | settings, the thresholds, reading a usage reply; no process or file access |
| `scripts/store.py` | one locked JSON file per session, and the log |
| `scripts/codex_api.py` | the only place a process is started: a short-lived `codex app-server` |
| `scripts/guard.py` | the hook entry point |
| `scripts/resume.py` | the one-time timer and the checks before it sends anything |

Both plugins follow one rule: **advise, do not lock out**. A fault or a threshold never refuses your prompt. The two
refusals are a question tool while you are away (AFK) and an unattended continuation that cannot be verified. The
Claude Code plugin adds one more, only when background resume is on: an open window reads only while a background copy
of its session is at work.

## State on disk

Codex keeps its files in the plugin data folder Codex provides. Claude Code:

`%LOCALAPPDATA%\limit-guard` on Windows, otherwise `$XDG_STATE_HOME/limit-guard` or `~/.local/state/limit-guard`:
`modes/`, `guard.log`, and for background resume `resume-*.json`, `prompt-*.json`, a lease, a claim and `resume.log`.
`resume.log` records start and end times, the exit code and how many lines Claude printed, never the lines themselves,
also when a run fails. The session transcript holds what Claude answered.
