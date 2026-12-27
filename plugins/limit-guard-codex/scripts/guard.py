"""Limit Guard hook entry point. Run with isolated Python from the installed plugin.

The guard advises and records; it never locks you out. It refuses only two things: a question tool
while you are away (AFK), and an unattended continuation it cannot verify.
"""
import json
from pathlib import Path
import sys
import time

# -I excludes both the current project and the script directory. Import only our own helpers.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import codex_api
from core import (MODES, PREFIX, QUESTION, RESUME, WINDOWS, holds, mode_text, pause_text,
                  settings, timestamp, update)
import resume
from store import config, data_root, decode, log, prune, session, valid_id, workspace

EVENTS = {"SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse",
          "PostToolUse", "Stop", "Interrupt"}
STALE = "Limit Guard rejected an expired or unclaimed continuation."
UNVERIFIED = "Limit Guard could not reverify the resume. Continue manually after the reset."
ERROR = "Limit Guard hit an internal error and did not check usage this time. See guard.log in its data folder."
METER = "Limit Guard cannot read your usage limits right now, so it is not guarding them."
MAX_INPUT = 2 * 1024 * 1024
RETRY_METER = 60


def context(stage, text="", notice=""):
    result = {}
    if text:
        result["hookSpecificOutput"] = {"hookEventName": stage, "additionalContext": text}
    if notice:
        result["systemMessage"] = notice
    return result


def deny(reason):
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                   "permissionDecisionReason": reason}}


def block(reason):
    """Answer a prompt instead of sending it to the model."""
    return {"continue": False, "stopReason": reason, "systemMessage": reason}


def control(s, prompt, cfg, root):
    words = prompt.strip().lower().removeprefix("/")
    if words in ("mode", "mode status", "mode afk", "mode standard"):
        if words == "mode":
            s.mode = "afk" if s.mode == "standard" else "standard"
        elif words[5:] in MODES:
            s.mode = words[5:]
        return mode_text(s.mode, cfg)
    if words == "guard cancel":
        s.cancel()
        return "Cancelled this session's pending resume. An already running turn must be interrupted separately."
    if words in ("guard", "guard status"):
        values = [f"Limit Guard, {s.mode} mode. Resume state {s.phase}. autoResume={cfg['autoResume']}."]
        for key, (_, label, first, last, _) in WINDOWS.items():
            w = s.marks.get(key)
            reading = f"last {w['used']}%, reset {timestamp(w['reset'], cfg)}" if w else "no reading"
            values.append(f"{label} {reading}. Thresholds {cfg[first]}% and {cfg[last]}%.")
        if s.ticket:
            values.append("Reset check due " + timestamp(s.due, cfg) + ".")
        if s.error:
            values.append("Last issue " + s.error + ".")
        values.append("Settings file " + str(root / "settings.json"))
        return "\n".join(values)
    if words == "guard test" or words.startswith("guard test "):
        raw = words[11:].strip() or str(cfg["fiveHourSave"])
        if not raw.isascii() or not raw.isdigit() or len(raw) > 3 or not 0 <= int(raw) <= 100:
            return "Use guard test with a whole percentage from 0 to 100."
        pct = int(raw)
        action = ("ask for a save in the reply and no more tools" if pct >= cfg["fiveHourStop"] else
                  "ask for a save at a safe point and a stop" if pct >= cfg["fiveHourSave"] else "do nothing")
        return f"Rehearsal only. At {pct}% of the 5-hour limit the guard would {action}. No timer was started."
    return ""


def lifecycle(root, cfg, stage, sid, turn):
    ticket = ""
    if stage == "SessionStart":
        prune(root, time.time())
    with session(root, sid, cfg) as s:
        if stage == "SessionStart":
            s.opened = True
            return context(stage, mode_text(s.mode, cfg))
        if stage == "SessionEnd":
            s.opened = False
            if s.ticket:
                s.cancel("manual")
            return {}
        if stage == "Interrupt":
            if not turn or turn == s.checkpoint:
                s.cancel()
            return {}
        if s.phase != "saving" or s.checkpoint != turn:
            return {}
        ticket = resume.arm(s, cfg)
    if ticket:
        try:
            resume.spawn(root, sid, ticket, codex_api.executable(cfg))
            return context(stage, notice="Limit Guard saved a checkpoint and started a one-time reset check.")
        except Exception:
            resume.fail(root, sid, ticket, "timer_start_failed")
    return context(stage, notice="Limit Guard saved a checkpoint. Resume manually after the reset.")


def automatic(s, prompt):
    return (s.phase == "claiming" and bool(s.ticket)
            and prompt == PREFIX + s.ticket + "\n" + RESUME)


def continuation(prompt):
    """A prompt in the shape the timer sends, not merely one that begins with the same words."""
    return prompt.startswith(PREFIX) and valid_id(prompt[len(PREFIX):].split("\n", 1)[0])


def refusal(s, stage, prompt, tool, cfg):
    if continuation(prompt) and not automatic(s, prompt):
        return block(STALE)
    if stage == "PreToolUse" and s.mode == "afk" and QUESTION.search(tool):
        return deny(mode_text("afk", cfg))
    return None


def hook(root, cfg, event):
    sid, stage, turn = (event.get(k) for k in ("session_id", "hook_event_name", "turn_id"))
    if not valid_id(sid) or stage not in EVENTS:
        raise ValueError("hook")
    if stage not in ("SessionStart", "SessionEnd", "Interrupt") and not valid_id(turn):
        raise ValueError("turn")
    if stage in ("SessionStart", "SessionEnd", "Interrupt", "Stop"):
        return lifecycle(root, cfg, stage, sid, turn)
    prompt = event.get("prompt") if stage == "UserPromptSubmit" else ""
    tool = event.get("tool_name") if stage == "PreToolUse" else ""
    if not isinstance(prompt, str) or not isinstance(tool, str):
        raise ValueError("hook fields")
    directory = workspace(event.get("cwd"))
    with session(root, sid, cfg) as s:
        if stage == "UserPromptSubmit":
            answer = control(s, prompt, cfg, root)
            if answer:
                return block(answer)
        refused = refusal(s, stage, prompt, tool, cfg)
        if refused:
            return refused
        # A live prompt wins over an unattended one. Cancelled now: reading the usage takes a while.
        if stage == "UserPromptSubmit" and s.ticket and not automatic(s, prompt):
            s.cancel("manual")
        # A short per-session cache, so ordinary tool traffic does not start Codex each time.
        now = time.time()
        age = now - s.checked
        near = any(w["used"] >= cfg[WINDOWS[k][2]] - 5 for k, w in s.marks.items())
        if stage == "UserPromptSubmit":
            cached = False
        elif s.error == "meter_unavailable":
            cached = 0 <= age < RETRY_METER
        else:
            cached = (bool(s.marks) and not holds(s.marks, now) and 0 <= age < (3 if near else 15)
                      and all(w["reset"] > now for w in s.marks.values()))
    started = time.time()
    reading = None
    failed = False
    if not cached:
        try:
            reading = codex_api.measure(root, cfg)
        except (OSError, ValueError, codex_api.Unavailable):
            failed = True
    # No external I/O while holding the session lock. Look again at who holds the resume claim.
    with session(root, sid, cfg) as s:
        refused = refusal(s, stage, prompt, tool, cfg)
        if refused:
            return refused
        now = time.time()
        auto = automatic(s, prompt)
        if auto and not (s.directory == directory and s.due <= now <= s.due + resume.LATE
                         and resume.enabled(s, cfg) and resume.verified(s, cfg, reading, now)):
            s.cancel("manual")
            s.error = "resume_recheck_failed"
            log(root, s.error)
            return block(UNVERIFIED)
        changes = []
        notice = ""
        if failed and started >= s.checked:
            if s.error != "meter_unavailable":
                notice = METER
                log(root, "meter_unavailable")
            s.error = "meter_unavailable"
            s.checked = float(started)
        elif reading is not None and started >= s.checked:
            if reading.account and s.account and s.account != reading.account:
                s.cancel("manual")
                s.marks = {}
                log(root, "account_changed")
            s.marks, changes = update(s.marks, reading, cfg, now)
            s.checked = float(started)
            s.account = reading.account
            if s.error == "meter_unavailable":
                s.error = ""

        active = holds(s.marks, now)
        hard = any(w["level"] == 2 for w in active.values())
        text = [mode_text(s.mode, cfg)] if stage == "UserPromptSubmit" else []
        if active:
            if s.phase != "cancelled" or s.checkpoint != turn:
                s.cancel("saving")
                s.checkpoint = turn
                s.directory = directory
            if changes or stage == "UserPromptSubmit":
                text.append(pause_text(s.marks, cfg, hard, now))
        elif stage == "UserPromptSubmit" and s.checkpoint and reading is not None:
            if auto:
                text.append(RESUME)
            elif (cfg["autoResume"] and s.phase != "cancelled" and reading.covers(s.marks, now)
                  and reading.allowed):
                text.append("The paused work is available. If the new request continues it, " + RESUME)
            s.cancel("idle")
            s.checkpoint = ""
            s.due = 0
        if changes:
            notice = " ".join([notice, *changes]).strip()
        return context(stage, " ".join(text), notice)


def failure(event):
    """What to say when the guard itself breaks. It stays out of the way of your work."""
    stage = event.get("hook_event_name")
    prompt, tool = event.get("prompt"), event.get("tool_name")
    if stage == "UserPromptSubmit" and isinstance(prompt, str) and continuation(prompt):
        return block(UNVERIFIED)
    if stage == "PreToolUse" and isinstance(tool, str) and QUESTION.search(tool):
        return deny(ERROR + " Put the question in your reply as text.")
    if stage in ("SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"):
        return {"systemMessage": ERROR}
    return {}


def run(root, event):
    warning = ""
    try:
        cfg = config(root)
    except (ValueError, OSError, RecursionError) as error:
        # Defaults keep the guard working. No unattended resume while the settings are unreadable.
        cfg = settings({"autoResume": False})
        log(root, "settings_invalid")
        warning = f"Limit Guard: settings.json is invalid ({str(error)[:160]}). Defaults are in use."
    result = hook(root, cfg, event)
    if warning and event.get("hook_event_name") in ("SessionStart", "UserPromptSubmit"):
        result["systemMessage"] = " ".join(filter(None, [warning, result.get("systemMessage")]))
    return result


def main(args):
    if args[:1] == ["watch"] and len(args) == 4:
        root = data_root()
        try:
            resume.watch(root, *args[1:])
        except Exception:
            log(root, "worker_failed")
            return 1
        return 0
    root = None
    event = {}
    try:
        if args != ["hook"]:
            raise ValueError("arguments")
        raw = sys.stdin.buffer.read(MAX_INPUT + 1)
        if len(raw) > MAX_INPUT:
            # A huge tool call is still your tool call: note it and let it through.
            raise ValueError("oversize")
        event = decode(raw)
        root = data_root()
        result = run(root, event)
    except Exception:
        log(root, "hook_failed")
        result = failure(event)
    if result:
        print(json.dumps(result, ensure_ascii=True))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
