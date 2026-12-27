"""Tests for the Codex plugin. No Codex install or account is needed: the meter and app server are faked.

Run from the repository root:  python -m unittest discover -s tests/codex -v
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock
import uuid

REPO = Path(__file__).resolve().parents[2]
PLUGIN = REPO / "plugins" / "limit-guard-codex"
sys.path.insert(0, str(PLUGIN / "scripts"))

import codex_api  # noqa: E402
import core  # noqa: E402
import guard  # noqa: E402
import resume  # noqa: E402
import store  # noqa: E402


PROGRAM = os.path.abspath("native-codex")


def uid():
    return str(uuid.uuid4())


def reading(five=10, week=10, account="acct", allowed=True, resets=None, only=None):
    now = int(time.time())
    reset5, reset7 = resets or (now + 3600, now + 5 * 86400)
    windows = {"five": dict(used=five, reset=reset5), "week": dict(used=week, reset=reset7)}
    if only:
        windows = {only: windows[only]}
    return core.Reading(windows, core.digest(account), allowed)


class ModeText(unittest.TestCase):
    def test_own_mode_rules_replace_the_built_in_text(self):
        own = core.mode_text("afk", core.settings({"afkRules": "MY OWN RULES"}))
        self.assertEqual(own, "MY OWN RULES " + core.SAFETY)
        self.assertEqual(core.mode_text("standard", core.settings({})), core.MODES["standard"] + " " + core.SAFETY)


class Case(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.sid = uid()
        self.cwd = str(self.root)
        self.cfg = core.settings({})
        self.now_reading = reading()
        self.calls = 0

        def measure(root, cfg):
            self.calls += 1
            if isinstance(self.now_reading, Exception):
                raise self.now_reading
            return self.now_reading

        patcher = mock.patch.object(codex_api, "measure", measure)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.spawned = []
        self.programs = []

        def spawn(root, sid, ticket, program):
            self.spawned.append(ticket)
            self.programs.append(program)

        for target, name, fake in ((resume, "spawn", spawn), (codex_api, "executable", lambda cfg: PROGRAM)):
            patcher = mock.patch.object(target, name, fake)
            patcher.start()
            self.addCleanup(patcher.stop)

    def event(self, stage, turn=None, **fields):
        event = dict(session_id=self.sid, hook_event_name=stage, turn_id=turn or uid(), cwd=self.cwd)
        return guard.hook(self.root, self.cfg, {**event, **fields})

    def prompt(self, text="continue the work", turn=None):
        return self.event("UserPromptSubmit", turn, prompt=text)

    def tool(self, name="Bash", turn=None):
        return self.event("PreToolUse", turn, tool_name=name)

    def state(self):
        with store.session(self.root, self.sid, self.cfg) as s:
            return s

    def context(self, result):
        return result.get("hookSpecificOutput", {}).get("additionalContext", "")

    def assert_passes(self, result):
        self.assertNotEqual(result.get("continue"), False, result)
        self.assertNotIn("permissionDecision", result.get("hookSpecificOutput", {}), result)


class Settings(unittest.TestCase):
    def test_defaults_match_the_claude_plugin(self):
        manifest = json.loads((REPO / "plugins/limit-guard/.claude-plugin/plugin.json").read_text("utf-8"))
        claude = {key: option.get("default") for key, option in manifest["userConfig"].items()}
        for key in ("defaultMode", "fiveHourSave", "fiveHourStop", "weeklyWarn", "weeklyPause", "autoResume"):
            self.assertEqual(core.DEFAULTS[key], claude[key], key)

    def test_first_threshold_stays_below_the_second(self):
        cfg = core.settings({"fiveHourSave": 99, "fiveHourStop": 80, "weeklyWarn": 99, "weeklyPause": 99})
        self.assertEqual((cfg["fiveHourSave"], cfg["weeklyWarn"]), (79, 98))

    def test_bad_values_are_named(self):
        for raw, name in (({"nope": 1}, "nope"), ({"fiveHourSave": "95"}, "fiveHourSave"),
                          ({"weeklyPause": 0}, "weeklyPause"), ({"defaultMode": "x"}, "defaultMode")):
            with self.assertRaisesRegex(ValueError, name):
                core.settings(raw)


class Levels(unittest.TestCase):
    def setUp(self):
        self.cfg = core.settings({})
        self.now = time.time()

    def test_crossings_are_reported_once(self):
        marks, first = core.update({}, reading(five=95), self.cfg, self.now)
        marks, again = core.update(marks, reading(five=96, resets=(marks["five"]["reset"],
                                                                  marks["week"]["reset"])),
                                   self.cfg, self.now)
        self.assertEqual((len(first), again), (1, []))
        self.assertIn("five", core.holds(marks, self.now))

    def test_weekly_warning_does_not_hold(self):
        marks, changes = core.update({}, reading(week=92), self.cfg, self.now)
        self.assertEqual(len(changes), 1)
        self.assertEqual(core.holds(marks, self.now), {})
        marks, _ = core.update(marks, reading(week=99), self.cfg, self.now)
        self.assertIn("week", core.holds(marks, self.now))

    def test_a_hold_ends_when_its_window_resets(self):
        marks, _ = core.update({}, reading(five=98), self.cfg, self.now)
        self.assertEqual(core.holds(marks, marks["five"]["reset"] + 1), {})

    def test_an_early_reset_clears_the_hold_but_noise_does_not(self):
        marks, _ = core.update({}, reading(five=96), self.cfg, self.now)
        resets = (marks["five"]["reset"], marks["week"]["reset"])
        same, _ = core.update(marks, reading(five=93, resets=resets), self.cfg, self.now)
        self.assertIn("five", core.holds(same, self.now))
        cleared, _ = core.update(marks, reading(five=2, resets=resets), self.cfg, self.now)
        self.assertEqual(core.holds(cleared, self.now), {})

    def test_reading_needs_the_codex_bucket(self):
        window = {"usedPercent": 5, "windowDurationMins": 300, "resetsAt": int(self.now) + 60}
        good = {"rateLimits": {"limitId": "codex", "primary": window}, "accountId": "a"}
        self.assertEqual(list(core.parse_limits(good, self.now).windows), ["five"])
        for bad in ({}, {"rateLimits": {"limitId": "other", "primary": window}},
                    {"rateLimits": {"limitId": "codex"}}):
            with self.assertRaises(ValueError):
                core.parse_limits(bad, self.now)


class Modes(Case):
    def test_session_starts_in_the_default_mode(self):
        self.assertIn("Standard mode", self.context(self.event("SessionStart")))

    def test_mode_is_switched_without_reaching_the_model(self):
        result = self.prompt("mode afk")
        self.assertFalse(result["continue"])
        self.assertIn("AFK mode", result["stopReason"])
        self.assertEqual(self.state().mode, "afk")
        self.prompt("mode")
        self.assertEqual(self.state().mode, "standard")

    def test_questions_are_refused_only_when_away(self):
        self.assert_passes(self.tool("request_user_input"))
        self.prompt("mode afk")
        for name in ("request_user_input", "mcp__x__elicitation", "AskUserQuestion"):
            self.assertEqual(self.tool(name)["hookSpecificOutput"]["permissionDecision"], "deny", name)
        self.assert_passes(self.tool("Bash"))

    def test_status_and_rehearsal_start_nothing(self):
        self.assertIn("Thresholds 95% and 97%", self.prompt("guard")["stopReason"])
        self.assertIn("No timer was started", self.prompt("guard test 98")["stopReason"])
        self.assertEqual(self.spawned, [])


class Pausing(Case):
    def test_the_guard_advises_and_never_locks_you_out(self):
        self.now_reading = reading(five=99)
        for _ in range(3):
            result = self.prompt()
            self.assert_passes(result)
            self.assertIn("save in your reply", self.context(result))
        self.assert_passes(self.tool())

    def test_a_crashed_turn_does_not_block_the_next_one(self):
        self.prompt(turn=uid())  # No Stop or Interrupt ever arrives for this turn.
        self.assert_passes(self.prompt())
        self.assert_passes(self.tool(turn=uid()))  # A subagent has its own turn id.

    def test_a_checkpoint_is_armed_once_when_the_turn_ends(self):
        self.event("SessionStart")
        self.now_reading = reading(five=95)
        turn = uid()
        self.prompt(turn=turn)
        result = self.event("Stop", turn)
        self.assertIn("one-time reset check", result["systemMessage"])
        self.event("Stop", turn)
        self.assertEqual(len(self.spawned), 1)
        self.assertEqual(self.state().phase, "armed")

    def test_a_live_prompt_cancels_the_timer_before_usage_is_read(self):
        self.event("SessionStart")
        self.now_reading = reading(five=95)
        turn = uid()
        self.prompt(turn=turn)
        self.event("Stop", turn)
        while_reading = []

        def slow_meter(root, cfg):
            while_reading.append(self.state().ticket)
            return self.now_reading

        with mock.patch.object(codex_api, "measure", slow_meter):
            self.prompt("stop the work")
        self.assertEqual(while_reading, [""])

    def test_a_question_that_only_starts_like_a_continuation_passes(self):
        self.assert_passes(self.prompt("Limit Guard continuation failed. Why?"))
        stale = self.prompt(core.PREFIX + uid() + "\n" + core.RESUME)
        self.assertFalse(stale["continue"])

    def test_no_timer_when_auto_resume_is_off(self):
        self.cfg = core.settings({"autoResume": False})
        self.event("SessionStart")
        self.now_reading = reading(five=95)
        turn = uid()
        self.prompt(turn=turn)
        self.assertIn("manually", self.event("Stop", turn)["systemMessage"])
        self.assertEqual(self.spawned, [])

    def test_closing_the_session_cancels_the_timer(self):
        self.event("SessionStart")
        self.now_reading = reading(five=95)
        turn = uid()
        self.prompt(turn=turn)
        self.event("Stop", turn)
        self.event("SessionEnd")
        self.assertEqual((self.state().phase, self.state().ticket), ("manual", ""))

    def test_the_first_prompt_after_the_reset_is_reminded(self):
        self.now_reading = reading(five=96)
        self.prompt()
        with store.session(self.root, self.sid, self.cfg) as s:
            s.marks["five"]["reset"] = int(time.time()) - 1
        self.now_reading = reading(five=1)
        self.assertIn("paused work is available", self.context(self.prompt()))
        self.assertNotIn("paused work", self.context(self.prompt()))


class Meter(Case):
    def test_tool_traffic_is_cached(self):
        self.prompt()
        self.tool()
        self.tool()
        self.assertEqual(self.calls, 1)

    def test_a_failing_meter_is_reported_once_and_not_retried_each_tool(self):
        self.now_reading = codex_api.Unavailable("native_codex_missing")
        first = self.tool()
        self.assertIn("cannot read your usage limits", first["systemMessage"])
        for _ in range(4):
            self.assertNotIn("systemMessage", self.tool())
        self.assertEqual(self.calls, 1)

    def test_an_account_with_one_window_still_works(self):
        self.now_reading = reading(week=99, only="week")
        self.assertIn("weekly 99%", self.context(self.prompt()))

    def test_another_account_starts_over(self):
        self.now_reading = reading(five=98)
        self.prompt()
        self.now_reading = reading(five=1, account="other")
        self.prompt()
        self.assertEqual(core.holds(self.state().marks, time.time()), {})


class Claim(Case):
    """The unattended continuation: the only thing the guard is strict about."""

    def claim(self):
        self.event("SessionStart")
        self.now_reading = reading(five=96)
        turn = uid()
        self.prompt(turn=turn)
        self.event("Stop", turn)
        with store.session(self.root, self.sid, self.cfg) as s:
            s.due = int(time.time()) - 1
            s.marks["five"]["reset"] = int(time.time()) - 5
            s.phase = "claiming"
            ticket = s.ticket
        self.now_reading = reading(five=1)
        return core.PREFIX + ticket + "\n" + core.RESUME

    def test_a_verified_continuation_runs(self):
        result = self.prompt(self.claim())
        self.assert_passes(result)
        self.assertIn(core.RESUME, self.context(result))
        self.assertEqual(self.state().phase, "idle")

    def test_it_runs_only_once(self):
        text = self.claim()
        self.prompt(text)
        self.assertEqual(self.prompt(text)["stopReason"], guard.STALE)

    def test_it_is_refused_while_usage_is_not_clear(self):
        text = self.claim()
        for bad in (reading(five=1, allowed=False), reading(five=1, account="other"),
                    codex_api.Unavailable("rpc_timeout")):
            self.now_reading = bad
            with store.session(self.root, self.sid, self.cfg) as s:
                ticket = text[len(core.PREFIX):].split("\n")[0]
                s.phase, s.ticket, s.checkpoint, s.due = "claiming", ticket, s.checkpoint or uid(), int(time.time()) - 1
                s.directory = store.workspace(self.cwd)
                s.account = core.digest("acct")
            self.assertEqual(self.prompt(text)["stopReason"], guard.UNVERIFIED)

    def test_your_own_prompt_wins_over_a_pending_one(self):
        text = self.claim()
        self.assert_passes(self.prompt("I am back"))
        self.assertEqual(self.prompt(text)["stopReason"], guard.STALE)

    def test_a_forged_continuation_is_refused(self):
        self.assertEqual(self.prompt(core.PREFIX + uid() + "\n" + core.RESUME)["stopReason"], guard.STALE)


class Delivery(Case):
    """The watcher's side, against a fake app server."""

    def arm(self):
        self.event("SessionStart")
        self.now_reading = reading(five=96)
        self.turn = uid()
        self.prompt(turn=self.turn)
        self.event("Stop", self.turn)
        with store.session(self.root, self.sid, self.cfg) as s:
            s.due = int(time.time()) - 1
            s.marks["five"]["reset"] = int(time.time()) - 5
            return s.ticket

    def server(self, status="idle", trust="trusted"):
        sent = []
        hooks = [dict(source="plugin", pluginId="limit-guard-codex@limit-guard", enabled=True,
                      trustStatus=trust, handlerType="command", matcher=None,
                      statusMessage="Limit Guard for Codex", eventName=name,
                      sourcePath=str(PLUGIN / "hooks" / "hooks.json")) for name in resume.EVENTS]
        now = int(time.time())
        limits = {"limitId": "codex",
                  "primary": {"usedPercent": 1, "windowDurationMins": 300, "resetsAt": now + 18000},
                  "secondary": {"usedPercent": 10, "windowDurationMins": 10080, "resetsAt": now + 6 * 86400}}

        def call(method, params=None):
            if method == "thread/read":
                return {"thread": {"id": self.sid, "ephemeral": False, "source": "cli",
                                   "status": {"type": status}, "cwd": self.cwd}}
            if method == "hooks/list":
                return {"data": [{"errors": [], "hooks": hooks}]}
            if method == "thread/queue/list":
                return {"data": []}
            if method == "thread/turns/list":
                return {"data": [{"id": self.turn, "status": "completed"}]}
            if method == "account/rateLimits/read":
                return {"rateLimits": limits, "accountId": "acct", "ordinaryUsageAllowed": True}
            if method == "turn/start":
                sent.append(params)
                return {"turn": {"id": uid()}}
            raise AssertionError(method)

        return call, sent

    def test_mode_change_during_verification_does_not_strand_a_ticket(self):
        ticket = self.arm()
        call, sent = self.server()

        def change_mode(method, params=None):
            if method == "thread/read":
                self.prompt("mode afk")
            return call(method, params)

        resume.attempt(self.root, self.sid, ticket, self.cfg, change_mode)
        state = self.state()
        self.assertEqual((sent, state.mode, state.phase, state.ticket), ([], "afk", "manual", ""))

    def test_sends_one_prompt_into_the_same_thread(self):
        ticket = self.arm()
        call, sent = self.server()
        resume.attempt(self.root, self.sid, ticket, self.cfg, call)
        resume.attempt(self.root, self.sid, ticket, self.cfg, call)
        self.assertEqual(len(sent), 1)
        self.assertEqual(set(sent[0]), {"threadId", "input"})  # No model or permission overrides.
        self.assertTrue(sent[0]["input"][0]["text"].startswith(core.PREFIX + ticket))

    def test_the_timer_runs_the_codex_the_hook_chose(self):
        ticket = self.arm()
        self.assertEqual(self.programs, [PROGRAM])
        used = []

        class Stop(Exception):
            pass

        def server(root, cfg, **options):
            used.append(cfg["codexPath"])
            raise Stop

        with mock.patch.object(resume, "server", server), self.assertRaises(Stop):
            resume.watch(self.root, self.sid, ticket, PROGRAM)
        self.assertEqual(used, [PROGRAM])

    def test_sends_nothing_to_a_busy_thread_or_with_untrusted_hooks(self):
        for server in (dict(status="active"), dict(trust="modified")):
            ticket = self.arm()
            call, sent = self.server(**server)
            resume.attempt(self.root, self.sid, ticket, self.cfg, call)
            self.assertEqual((sent, self.state().phase), ([], "manual"), server)


class Faults(Case):
    def test_in_place_window_edit_is_persisted(self):
        self.prompt()
        with store.session(self.root, self.sid, self.cfg) as s:
            s.marks["five"]["reset"] = 123
        self.assertEqual(self.state().marks["five"]["reset"], 123)

    def test_a_damaged_state_file_is_set_aside(self):
        (self.root / (self.sid + ".json")).write_text("{ not json", encoding="utf-8")
        self.assert_passes(self.prompt())
        self.assertTrue((self.root / (self.sid + ".bad")).exists())

    def test_old_session_files_are_removed_but_settings_stay(self):
        old, keep = self.root / (uid() + ".json"), self.root / "settings.json"
        for path in (old, keep):
            path.write_text("{}", encoding="utf-8")
            os.utime(path, (0, 0))
        self.event("SessionStart")
        self.assertEqual((old.exists(), keep.exists()), (False, True))

    def test_only_the_guards_own_files_are_removed(self):
        other, lock = self.root / "settings.backup.json", self.root / (uid() + ".lock")
        for path in (other, lock):
            path.write_text("{}", encoding="utf-8")
            os.utime(path, (0, 0))
        self.event("SessionStart")
        self.assertEqual((other.exists(), lock.exists()), (True, os.name != "nt"))

    def test_network_folders_are_fine(self):
        self.cwd = "\\\\server\\share\\project"
        self.assert_passes(self.prompt())

    def test_an_internal_error_never_blocks_your_work(self):
        for stage in ("UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionStart"):
            result = guard.failure({"hook_event_name": stage, "prompt": "hi", "tool_name": "Bash"})
            self.assertEqual(list(result), ["systemMessage"], stage)
        asked = guard.failure({"hook_event_name": "PreToolUse", "tool_name": "request_user_input"})
        self.assertEqual(asked["hookSpecificOutput"]["permissionDecision"], "deny")


class Installed(unittest.TestCase):
    """Run the hook the way Codex does, as a separate process."""

    def run_hook(self, event, settings_text=None):
        with tempfile.TemporaryDirectory() as data:
            if settings_text is not None:
                Path(data, "settings.json").write_text(settings_text, encoding="utf-8")
            hooks = json.loads((PLUGIN / "hooks/hooks.json").read_text("utf-8"))["hooks"]
            entry = hooks[event["hook_event_name"]][0]["hooks"][0]
            command = entry["commandWindows" if os.name == "nt" else "command"]
            done = subprocess.run(command, shell=True, input=json.dumps(event), capture_output=True,
                                  text=True, timeout=30, env={**os.environ, "PLUGIN_ROOT": str(PLUGIN),
                                                              "PLUGIN_DATA": data})
            self.assertEqual(done.returncode, 0, done.stderr)
            return json.loads(done.stdout) if done.stdout.strip() else {}

    def test_the_hook_command_works(self):
        result = self.run_hook({"hook_event_name": "SessionStart", "session_id": uid()})
        self.assertIn("Standard mode", result["hookSpecificOutput"]["additionalContext"])

    def test_broken_settings_warn_and_keep_working(self):
        result = self.run_hook({"hook_event_name": "SessionStart", "session_id": uid()}, "{ typo")
        self.assertIn("settings.json is invalid", result["systemMessage"])
        self.assertIn("hookSpecificOutput", result)

    @unittest.skipUnless(os.name == "nt", "Windows shells")
    def test_a_project_python_is_not_run_by_powershell(self):
        """Codex hands hooks to PowerShell on Windows, with the project as the working folder."""
        hooks = json.loads((PLUGIN / "hooks/hooks.json").read_text("utf-8"))["hooks"]
        command = hooks["SessionStart"][0]["hooks"][0]["commandWindows"]
        env = {k: v for k, v in os.environ.items() if k.upper() != "NODEFAULTCURRENTDIRECTORYINEXEPATH"}
        for name in filter(shutil.which, ("powershell", "pwsh")):
            with tempfile.TemporaryDirectory() as folder:
                Path(folder, "python.cmd").write_text("@echo PLANTED\n", encoding="ascii")
                done = subprocess.run(
                    [shutil.which(name), "-NoProfile", "-Command", command], cwd=folder, capture_output=True,
                    text=True, timeout=60, input=json.dumps({"hook_event_name": "SessionStart", "session_id": uid()}),
                    env={**env, "PLUGIN_ROOT": str(PLUGIN), "PLUGIN_DATA": folder})
                self.assertNotIn("PLANTED", done.stdout, name)
                self.assertIn("Standard mode", done.stdout, name)

    def test_every_hook_event_is_handled(self):
        hooks = json.loads((PLUGIN / "hooks/hooks.json").read_text("utf-8"))["hooks"]
        self.assertEqual(set(hooks), guard.EVENTS)
        self.assertEqual({name[0].lower() + name[1:] for name in hooks}, resume.EVENTS)

    def test_marketplace_points_at_the_plugin(self):
        market = json.loads((REPO / ".agents/plugins/marketplace.json").read_text("utf-8"))
        entry = market["plugins"][0]
        manifest = json.loads((REPO / entry["source"]["path"] / ".codex-plugin/plugin.json").read_text("utf-8"))
        self.assertEqual((entry["name"], market["name"]), (manifest["name"], "limit-guard"))
        claude = json.loads((REPO / "plugins/limit-guard/.claude-plugin/plugin.json").read_text("utf-8"))
        self.assertEqual(manifest["version"], claude["version"])  # One release covers both.
        api = (PLUGIN / "scripts/codex_api.py").read_text("utf-8")
        self.assertIn('"version": "%s"' % manifest["version"], api)  # What the app-server is told.


if __name__ == "__main__":
    unittest.main()
