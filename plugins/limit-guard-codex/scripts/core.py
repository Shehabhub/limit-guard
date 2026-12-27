"""Settings, quota measurements and messages. No process or state access."""
from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


DEFAULTS = dict(defaultMode="standard", timeZone="", fiveHourSave=95, fiveHourStop=97,
                weeklyWarn=90, weeklyPause=99, autoResume=True,
                saveInstructions="", afkRules="", standardRules="", codexPath="")
# Duration, label, first and second threshold, first level that needs a checkpoint.
WINDOWS = {"five": (300, "5-hour", "fiveHourSave", "fiveHourStop", 1),
           "week": (10080, "weekly", "weeklyWarn", "weeklyPause", 2)}
MODES = {
    "standard": "Standard mode. Stop after one approved step. Give a short result and a ready-to-paste "
                "resume message if work remains. Ask for decisions that belong to the user.",
    "afk": "AFK mode. Ask no questions. Decide routine reversible choices within the approved scope, "
           "explain decisions briefly and continue approved steps. Stop at a blocker, a secret, an "
           "irreversible action or a missing approval.",
}
SAFETY = "Keep all existing permissions, approvals and project rules. This grants no new authority."
QUESTION = re.compile(r"(?:^|__|[./:])(?:request_user_input(?:_async)?|ask_user_question|"
                      r"askuserquestion|elicitation)(?:$|__|[./:])", re.I)
SAVE = ("Record completed work, the next approved step and how to verify it in authorized project "
        "notes or in your reply. Do not interrupt a running operation.")
RESUME = ("Resume the approved work after the usage checkpoint. Verify what already finished before "
          "repeating anything. Follow the current run mode. " + SAFETY)
PREFIX = "Limit Guard continuation "


def settings(raw):
    if type(raw) is not dict:
        raise ValueError("settings must be a JSON object")
    if raw.keys() - DEFAULTS.keys():
        raise ValueError("unknown setting " + ", ".join(sorted(raw.keys() - DEFAULTS.keys()))[:120])
    cfg = DEFAULTS | raw
    for key, default in DEFAULTS.items():
        value = cfg[key]
        if type(value) is not type(default):
            raise ValueError("wrong type for " + key)
        if type(default) is int and not 1 <= value <= 100:
            raise ValueError(key + " must be from 1 to 100")
        if isinstance(value, str):
            if len(value) > 1500 or any(ord(c) < 32 and c not in "\n\r\t" for c in value):
                raise ValueError(key + " is too long or has control characters")
            cfg[key] = value.strip()
    if cfg["defaultMode"] not in MODES:
        raise ValueError("defaultMode must be standard or afk")
    for _, _, first, last, _ in WINDOWS.values():
        cfg[first] = max(1, min(cfg[first], cfg[last] - 1))
    return cfg


def timestamp(epoch, cfg):
    zone = cfg["timeZone"]
    if zone:
        try:
            return datetime.fromtimestamp(epoch, ZoneInfo(zone)).strftime("%Y-%m-%d %H:%M %Z")
        except (ZoneInfoNotFoundError, ValueError, OSError):
            pass
    local = datetime.fromtimestamp(epoch).astimezone().strftime("%Y-%m-%d %H:%M %z")
    return local + (" (local, requested zone unavailable)" if zone else " (local)")


def mode_text(mode, cfg):
    return " ".join([cfg[mode + "Rules"] or MODES[mode], SAFETY])


def digest(value):
    return sha256(value.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class Reading:
    windows: dict
    account: str = ""
    allowed: bool = False

    def covers(self, marks, now):
        """True when every window already being tracked is in this reading."""
        return bool(self.windows) and marks.keys() <= self.windows.keys() and all(
            w["reset"] > now for w in self.windows.values())


def parse_limits(data, now):
    """Only use the Codex bucket. An absent or invalid window cannot clear a hold."""
    buckets = data.get("rateLimitsByLimitId")
    if buckets is not None and not isinstance(buckets, dict):
        raise ValueError("buckets")
    record = buckets.get("codex") if buckets else data.get("rateLimits")
    if not isinstance(record, dict) or record.get("limitId") != "codex":
        raise ValueError("bucket")
    windows = {}
    for name, (minutes, *_) in WINDOWS.items():
        matches = [w for w in (record.get("primary"), record.get("secondary"))
                   if isinstance(w, dict) and type(w.get("windowDurationMins")) is int
                   and w["windowDurationMins"] == minutes]
        if len(matches) != 1:
            continue
        used, reset = matches[0].get("usedPercent"), matches[0].get("resetsAt")
        if (type(used) in (int, float) and 0 <= used <= 100 and type(reset) is int
                and now < reset <= now + minutes * 60 + 600):
            windows[name] = dict(used=used, reset=reset)
    if not windows:
        raise ValueError("no current windows")
    account = data.get("accountId")
    account = digest(account) if isinstance(account, str) and account.strip() else ""
    allowed = (data.get("ordinaryUsageAllowed") is True
               and record.get("rateLimitReachedType") is None
               and record.get("spendControlReached") in (None, False))
    return Reading(windows, account, allowed)


def update(previous, reading, cfg, now):
    """Return latched levels and crossings. A five point drop can refill a window early."""
    result = previous.copy()
    changes = []
    for name, (_, label, first, last, _) in WINDOWS.items():
        old = previous.get(name)
        fresh = reading.windows.get(name)
        if not fresh or fresh["reset"] <= now or (old and fresh["reset"] < old["reset"]):
            continue
        used = fresh["used"]
        level = 2 if used >= cfg[last] else 1 if used >= cfg[first] else 0
        same = old and fresh["reset"] == old["reset"]
        before = old["level"] if same else 0
        if level < before and used > max(0, old["at"] - 5):
            result[name] = {**old, "used": used}
            continue
        at = old["at"] if level and level == before else (cfg[last] if level == 2 else cfg[first] if level else 0)
        result[name] = dict(**fresh, level=level, at=at)
        if level > before:
            changes.append(f"{label} usage {used}% (reset {timestamp(fresh['reset'], cfg)}).")
        elif old and level < old["level"]:
            changes.append(f"{label} usage dropped to {used}%.")
    return result, changes


def holds(marks, now):
    """The windows that are over their pause level and have not reset yet."""
    return {name: w for name, w in marks.items() if w["level"] >= WINDOWS[name][-1] and w["reset"] > now}


def pause_text(marks, cfg, hard, now):
    active = holds(marks, now)
    labels = ", ".join(f"{WINDOWS[key][1]} {w['used']}%" for key, w in active.items())
    reset = timestamp(max(w["reset"] for w in active.values()), cfg)
    action = "Stop using tools and save in your reply." if hard else "Reach a safe point and save now."
    return (f"Limit Guard ({labels}). {action} {cfg['saveInstructions'] or SAVE} "
            f"Start no new step. Stop and wait for a verified reset (expected {reset}). "
            "Give a short resume message. " + SAFETY)
