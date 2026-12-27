# Security

## Reporting a problem

Use **Security → Report a vulnerability** on this repository (a private GitHub advisory). Please do not open a public
issue for a security problem. This is a volunteer project: expect a first answer within about two weeks.

## What matters here

limit-guard runs inside a coding agent, can refuse tool calls, and can continue a session without you (Claude Code: only
when you turn the background resume on; Codex: the timed resume of a session you left open). Reports about any of these are especially welcome:

- a way to run a command through data the plugin reads (session ids, paths, model names, resume text)
- unattended resume starting when it was not turned on, or with more permission than configured
- two copies of one session writing at the same time
- anything sent off the machine (the plugin itself sends nothing)

## Limits of the design

A plugin hook is a guard rail, not a sandbox. It cannot stop a user, another plugin or a process outside the agent. Use
your agent's permission settings for hard limits.

Codex on Windows runs hooks through your shell, in the project folder. With PowerShell, the default, a `python` file
planted in a project is not run. If you have set Codex to use `cmd.exe`, it would be: set the environment variable
`NoDefaultCurrentDirectoryInExePath` to `1` first.
