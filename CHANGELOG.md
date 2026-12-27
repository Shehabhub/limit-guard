# Changelog

## 0.1.0 (2026-12-27)

First public beta.

- Saves the work before the 5-hour and weekly limits run out, and schedules one resume.
- Status line: context measured against the model's own window, each limit and its reset time, session cost.
- AFK and Standard run modes per session (`/mode`), and `/guard` for status and a harmless rehearsal.
- Optional background resume on Windows, off by default.
- Settings for thresholds, time zone, save instructions, mode rules and resume behaviour.
- A Codex plugin with the same thresholds and run modes: usage warnings and save instructions, `mode` and `guard`
  messages, and an experimental timed resume through the Codex app-server daemon.
