# Contributing

Small, tested changes are welcome.

## Run the checks

```sh
claude plugin validate .
claude plugin test plugins/limit-guard
python -m unittest discover -s tests/codex
```

On Windows, also run the resume scripts' tests. They use stub programs and temporary folders and schedule nothing:

```powershell
pwsh -NoProfile -File tests/Test-Resume.ps1
```

Add `-RealTask` to also register, run and remove one real scheduled task. Run that from a normal (not elevated)
PowerShell window.

No login or API key is needed for any of these.

## Rules

- A change of behaviour comes with a test that fails without it.
- A hook that can refuse something has a `.catch` handler (Claude Code) or a path in `failure()` (Codex), with a test.
- A change of behaviour in one plugin is made in the other too, or the difference is written in `docs/CODEX.md`.
- Never widen permissions, and keep anything unattended off by default.
- No personal data, fixed time zone or project-specific rule in the code; make it a setting.

Where things live: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
