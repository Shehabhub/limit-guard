# limit-guard

**limit-guard asks your coding agent to save progress near a usage limit and helps it resume later.**

[![CI](https://github.com/Shehabhub/limit-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/Shehabhub/limit-guard/actions/workflows/ci.yml)
· MIT · beta · Windows first

A long task that hits the 5-hour or weekly limit often stops in the middle: notes unwritten, next step forgotten.
limit-guard asks for a checkpoint. It cannot verify that the agent saved the work or guarantee a scheduled resume will run.

Its two plugins share the thresholds, the two run modes and the setting names.

| Plugin | Status line | Resume |
| --- | --- | --- |
| Claude Code | Yes | Open session or optional Windows background task. The expected reset time does not confirm availability. |
| [Codex](#codex) | No | Advisory guard. Experimental timed resume requires an open daemon-backed session and confirmed usage permission. Untested end to end. |

## Claude Code

### Install

Type this at the prompt of a terminal session:

```text
/plugin install limit-guard --marketplace Shehabhub/limit-guard
```

Answer `y` to add the marketplace, pick a scope, then set the options (the defaults are fine). From a shell:

```sh
claude plugin install limit-guard --marketplace Shehabhub/limit-guard
```

It needs a Claude Code version with function-hook plugins (tested on 2.1.354) and a plan whose usage limits Claude Code
reports. Where no limits are reported, the status line says `limits n/a` and the guard does nothing.

### What you get

**A status line** that shows how full the context is against the window your current model really uses (it follows your
auto-compact setting), each usage limit with its reset time, and the session cost.

**A guard** with four thresholds, all adjustable:

| At | What happens |
| --- | --- |
| 5-hour 95% | asks the agent to save and schedule one resume if enabled |
| 5-hour 97% | asks the agent to start no new step |
| weekly 90% | a warning |
| weekly 99% | asks the agent to save and pause until the weekly reset |

If a limit is reset early, the pause is cleared and the planned resume is removed.

**Two run modes**, per session:

| Mode | For when | The agent |
| --- | --- | --- |
| Standard (default) | you are at the keyboard | stops after each step with a ready-to-paste resume message, and asks you to decide what is yours to decide |
| AFK | you are away | does not ask questions, decides by your project's instructions and carries on through approved steps |

AFK mode gives the agent **no extra permission**. It only blocks question popups and changes its instructions.

**Commands**

| Command | Does |
| --- | --- |
| `/mode` | switches this session between AFK and Standard (`/mode afk`, `/mode standard`) |
| `/guard` | shows thresholds, current usage, resume status and the last error |
| `/guard test 97` | says what would happen at 97%, without saving, sending or scheduling anything |

### Resuming

1. **In the open session (on by default).** The agent schedules one continuation for two minutes after the reset. The
   session has to stay open.
2. **In the background (off by default, Windows only).** A scheduled task continues the session with `claude` in
   headless mode even if the editor is closed. It fires ten minutes after the reset and does nothing if the session
   already continued.

Read this before turning the background resume on:

- An agent then works while you are not watching, with the `permissionMode` you chose (`auto`, `acceptEdits` or
  `default`; bypassing permissions is not offered).
- It uses your usage allowance as soon as it is back.
- While it runs, the open window of that session may only read, so two copies never write at once.
- The computer must be on and you must be signed in to Windows.
- If the editor was started with administrator rights, a finished task is removed by Windows when it expires instead
  of at once.

### Settings

Change them any time with `/plugin configure limit-guard@limit-guard`.

| Setting | Default | |
| --- | --- | --- |
| `defaultMode` | `standard` | run mode of new sessions |
| `timeZone` | this computer's | IANA name such as `Europe/London`, used to show times |
| `fiveHourSave`, `fiveHourStop` | 95, 97 | percent |
| `weeklyWarn`, `weeklyPause` | 90, 99 | percent |
| `autoResume` | on | schedule the resume in the open session |
| `backgroundResume` | **off** | the Windows scheduled task |
| `permissionMode` | `auto` | used by the background resume only |
| `saveInstructions` | generic | your project's own way to save, added to the guard's message |
| `afkRules`, `standardRules` | built in | replace the built-in text of a mode, on both Claude Code and Codex |

## Codex

Needs Codex CLI with plugin support (tried with 0.173.0) and Python 3.9 or newer, available as `python` on Windows and
`python3` elsewhere.

```sh
codex plugin marketplace add Shehabhub/limit-guard
codex plugin add limit-guard-codex@limit-guard
```

Then start Codex, open `/hooks` and trust the Limit Guard hooks. **Codex does not run them until you do**, and asks
again after an update. Details, settings and limits: [docs/CODEX.md](docs/CODEX.md).

## Privacy and safety

- The plugins send nothing anywhere of their own and need no third-party packages. The Codex one asks your local Codex
  program for your usage limits.
- They keep run modes, a log and resume files on your computer (a `limit-guard` folder in your local app data for
  Claude Code, the plugin data folder for Codex).
- They read no credential files.
- A hook is a guard rail, not a sandbox; see [SECURITY.md](SECURITY.md).

## What has been tested

| | |
| --- | --- |
| Claude Code: guard, modes, status text, failure handling | automated tests with a simulated Claude Code |
| Resume scripts, including hostile input | Windows 11, PowerShell 7, stub programs and a real scheduled task |
| Claude Code: install from a marketplace | 2.1.354 on Windows, clean profile |
| A real unattended `claude` resume after a real limit reset | **not yet** |
| Codex: guard, modes, claim checks, failure handling | automated tests with a fake meter and app server |
| Codex: the hook command through PowerShell on Windows | Windows PowerShell and PowerShell 7 |
| Codex: install, hook listing, a real usage reading | codex-cli 0.173.0 on Windows |
| Codex: the hooks inside a live session, and the timed resume | **not yet** |
| macOS and Linux | tests run in CI; not tried by hand |

This is a beta. Please [open an issue](https://github.com/Shehabhub/limit-guard/issues) with what you find.

## Update and uninstall

Codex, to update (then trust the hooks again in `/hooks`):

```sh
codex plugin marketplace upgrade limit-guard
codex plugin add limit-guard-codex@limit-guard
```

To uninstall:

```sh
codex plugin remove limit-guard-codex@limit-guard
codex plugin marketplace remove limit-guard
```

Claude Code:

Updates from third-party marketplaces are not automatic unless you turn that on in `/plugin`. To update by hand:

```sh
claude plugin marketplace update limit-guard
claude plugin update limit-guard@limit-guard
```

If you used the background resume, turn `backgroundResume` off and start a session once: this removes every waiting
task. Then:

```sh
claude plugin uninstall limit-guard@limit-guard
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## License

[MIT](LICENSE) © shehabhub. Not affiliated with Anthropic or OpenAI.
