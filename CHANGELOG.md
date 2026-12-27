# Changelog

## 0.1.2 (2026-12-27)

- Privacy: the background resume no longer writes anything Claude prints into `resume.log`, also when a run fails. It
  records the exit code and the number of output lines.
- The README says what the thresholds do: they ask the agent, and cannot make sure it saved.
- Resume messages say the reset was expected, since a timer does not prove the limit is available.

## 0.1.1 (2026-12-27)

- Fixed: a limit that reset early while the background resume was still being scheduled could leave the resume waiting.
- Fixed: cancelling a background resume now removes the appointment even when Task Scheduler is unavailable.
- Fixed (Codex): a mode change while a timed resume was being checked could leave it shown as armed with nothing waiting.
- Fixed (Codex): an edit made inside a saved value was not written back.

## 0.1.0 (2026-12-27)

First public beta.

- Saves the work before the 5-hour and weekly limits run out, and schedules one resume.
- Status line: context measured against the model's own window, each limit and its reset time, session cost.
- AFK and Standard run modes per session (`/mode`), and `/guard` for status and a harmless rehearsal.
- Optional background resume on Windows, off by default.
- Settings for thresholds, time zone, save instructions, mode rules and resume behaviour.
- A Codex plugin with the same thresholds and run modes: usage warnings and save instructions, `mode` and `guard`
  messages, and an experimental timed resume through the Codex app-server daemon.
