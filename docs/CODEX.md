# Limit Guard for Codex

## Install

Python 3.9 or newer must run as `python` on Windows and `python3` elsewhere. If your Codex shell on Windows is
`cmd.exe` rather than PowerShell, read [SECURITY.md](../SECURITY.md) first.

```sh
codex plugin marketplace add Shehabhub/limit-guard
codex plugin add limit-guard-codex@limit-guard
```

Start Codex, open `/hooks`, review the Limit Guard hooks and trust them. Untrusted hooks do not run. After an update
Codex asks again.

## What it does

It reads your 5-hour and weekly usage from your local Codex program and acts on the same thresholds as the Claude Code
plugin:

| At | What happens |
| --- | --- |
| 5-hour 95% | the agent is told to reach a safe point, save and stop |
| 5-hour 97% | the agent is told to stop using tools and save in its reply |
| weekly 90% | a warning |
| weekly 99% | the agent is told to save and pause until the weekly reset |

These are instructions to the agent. The guard never refuses your prompt or your tools because of usage: you stay in
charge.

## Talking to it

Send these as ordinary messages, without a slash. They are answered by the guard and do not reach the model.

| Message | Does |
| --- | --- |
| `mode`, `mode afk`, `mode standard` | switch or set the run mode of this session |
| `guard` | thresholds, last readings, resume state, settings file path |
| `guard test 97` | what would happen at 97%, without doing it |
| `guard cancel` | cancel a pending timed resume |

In AFK mode, question tools are refused so the agent does not wait for an absent person. It gets no extra permission.

## Settings

Create `settings.json` in the plugin data folder (the path is shown by `guard`). All keys are optional:

```json
{
  "defaultMode": "standard",
  "timeZone": "Europe/London",
  "fiveHourSave": 95,
  "fiveHourStop": 97,
  "weeklyWarn": 90,
  "weeklyPause": 99,
  "autoResume": true,
  "saveInstructions": "",
  "afkRules": "",
  "standardRules": "",
  "codexPath": ""
}
```

- `timeZone` on Windows needs the time zone database: `python -m pip install tzdata`. Without it, times are local.
- `afkRules` and `standardRules` replace the built-in text of that mode; the sentence that keeps your permissions and
  approvals is always added.
- `codexPath` is the full path of the Codex program, for when it is not found on `PATH`.
- A file with a mistake is reported at the start of a session and on your next prompt; the defaults apply meanwhile,
  without timed resume.

## Timed resume (experimental)

With `autoResume` on, the guard can send one "resume the approved work" message into the same session two minutes after
the reset. It works only when the session stays open **and** is served by the Codex app-server daemon
(`codex app-server daemon start`; on Windows from a terminal that is not elevated). This path has **not been tried end
to end**.

Before sending, it checks that the session is idle and unchanged since the checkpoint, that nothing is queued, that the
hooks are still trusted, and that the same account has usage again. It changes no model or permission setting. If any
check fails, nothing is sent, and your next prompt after the reset carries a reminder instead.

## How it differs from the Claude Code plugin

- No status line.
- No background resume with the session closed: Codex offers no safe way to do it from a hook.
- The mode and guard commands are plain messages, not slash commands.
- When a turn dies before it ends (for example at 100%), no timed resume is set up.

## Uninstall

```sh
codex plugin remove limit-guard-codex@limit-guard
codex plugin marketplace remove limit-guard
```
