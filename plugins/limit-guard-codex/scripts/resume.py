"""One expiring wake-up per checkpoint. Never start a new Codex thread or change permissions."""
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid

from codex_api import HIDDEN, server
from core import PREFIX, RESUME, holds, parse_limits, update
from store import config, log, session, valid_id, workspace

GRACE = 120
LATE = 2 * 3600
EVENTS = {"sessionStart", "userPromptSubmit", "preToolUse", "postToolUse",
          "stop", "interrupt", "sessionEnd"}


def enabled(s, cfg):
    # Only an open session can be continued: Codex reports a closed thread as not loaded.
    return s.opened and cfg["autoResume"]


def arm(s, cfg):
    active = holds(s.marks, time.time())
    if not active or not enabled(s, cfg) or not s.account or not s.directory:
        s.cancel("manual")
        return ""
    s.due = max(w["reset"] for w in active.values()) + GRACE
    s.ticket = str(uuid.uuid4())
    s.phase = "armed"
    return s.ticket


def spawn(root, sid, ticket, program):
    if not valid_id(sid) or not valid_id(ticket):
        raise ValueError("ticket")
    script = Path(__file__).resolve().with_name("guard.py")
    # No shell, project working directory, user text, model arguments or saved command.
    # The Codex program is picked here, where the project folder is known and can be passed over.
    subprocess.Popen([sys.executable, "-I", "-B", str(script), "watch", sid, ticket, program],
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     cwd=root, shell=False, creationflags=HIDDEN, start_new_session=os.name != "nt")


def trusted(reply):
    expected = Path(__file__).resolve().parents[1] / "hooks" / "hooks.json"
    entries = reply.get("data")
    if not isinstance(entries, list) or len(entries) != 1 or entries[0].get("errors") != []:
        return False
    verified = set()
    for hook in entries[0].get("hooks", []):
        if (hook.get("source") == "plugin" and hook.get("pluginId") == "limit-guard-codex@limit-guard"
                and hook.get("enabled") is True and hook.get("trustStatus") in ("trusted", "managed")
                and hook.get("handlerType") == "command" and not hook.get("matcher")
                and not hook.get("async") and hook.get("statusMessage") == "Limit Guard for Codex"
                and Path(hook.get("sourcePath", "")).resolve() == expected):
            verified.add(hook.get("eventName"))
    return EVENTS <= verified


def verify_thread(call, sid, saved):
    """Read metadata and one item-free turn page. Do not open a transcript."""
    target = {"threadId": sid}
    thread = call("thread/read", {**target, "includeTurns": False})["thread"]
    if (thread.get("id") != sid or thread.get("ephemeral") is not False
            or thread.get("parentThreadId") or thread.get("forkedFromId")
            or thread.get("source") not in ("cli", "vscode", "appServer")
            or thread["status"].get("type") != "idle"
            or workspace(thread["cwd"]) != saved.directory):
        return False
    if not trusted(call("hooks/list", target)):
        return False
    if call("thread/queue/list", {**target, "limit": 1}).get("data") != []:
        return False
    turns = call("thread/turns/list", {**target, "limit": 1, "sortDirection": "desc",
                                      "itemsView": "notLoaded"}).get("data")
    return (isinstance(turns, list) and len(turns) == 1 and turns[0].get("id") == saved.checkpoint
            and turns[0].get("status") == "completed")


def verified(s, cfg, reading, now):
    if (reading is None or not s.account or reading.account != s.account or not reading.allowed
            or not reading.covers(s.marks, now) or any(reading.windows[k]["reset"] < w["reset"]
                                                      for k, w in s.marks.items())):
        return False
    marks, _ = update(s.marks, reading, cfg, now)
    return not holds(marks, now)


def fail(root, sid, ticket, code):
    log(root, code)
    with session(root, sid, {"defaultMode": "standard"}) as state:
        if state.ticket == ticket:
            state.cancel("manual")
            state.error = code


def attempt(root, sid, ticket, cfg, call):
    # Never hold a file lock during RPC. A cancel, manual turn or second timer can race us.
    with session(root, sid, cfg) as saved:
        if saved.ticket != ticket or saved.phase != "armed" or time.time() < saved.due:
            return
    if time.time() > saved.due + LATE or not enabled(saved, cfg):
        return fail(root, sid, ticket, "resume_expired_or_disabled")
    if not verify_thread(call, sid, saved):
        return fail(root, sid, ticket, "thread_or_trust_unverified")
    reading = parse_limits(call("account/rateLimits/read"), time.time())
    cfg = config(root)
    with session(root, sid, cfg) as state:
        if state.ticket != ticket or state.phase != "armed":
            return
        if state != saved:
            # This one-shot worker is leaving. Only retire its own unclaimed ticket.
            state.cancel("manual")
            state.error = "resume_state_changed"
            log(root, state.error)
            return
        now = time.time()
        if not (state.due <= now <= state.due + LATE and enabled(state, cfg)
                and verified(state, cfg, reading, now)):
            state.cancel("manual")
            state.error = "reset_unverified"
            log(root, state.error)
            return
        state.phase = "claiming"  # Durable before delivery. Never retry an uncertain submission.
    result = call("turn/start", {"threadId": sid, "input": [
        {"type": "text", "text": PREFIX + ticket + "\n" + RESUME}]})
    if not valid_id(result.get("turn", {}).get("id")):
        return fail(root, sid, ticket, "delivery_unknown")
    log(root, "continuation_submitted")


def watch(root, sid, ticket, program):
    if not valid_id(sid) or not valid_id(ticket):
        raise ValueError("identity")
    try:
        while True:
            if not (root / (sid + ".json")).exists():
                return
            cfg = config(root)
            with session(root, sid, cfg) as saved:
                if saved.ticket != ticket or saved.phase != "armed":
                    return
                if not enabled(saved, cfg):
                    saved.cancel("manual")
                    log(root, "timer_disabled")
                    return
            remaining = saved.due - time.time()
            if remaining <= 0:
                break
            time.sleep(min(60, remaining))
        with server(root, {**cfg, "codexPath": program}, live=True, timeout=30) as call:
            attempt(root, sid, ticket, cfg, call)
    except Exception:
        fail(root, sid, ticket, "resume_failed")
        raise
