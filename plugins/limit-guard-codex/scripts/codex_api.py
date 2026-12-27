"""Bounded local Codex App Server client. Only fixed commands ever cross the process boundary."""
from contextlib import contextmanager
import os
from pathlib import Path
import queue
import subprocess
import threading
import time

from core import parse_limits
from store import decode, local_path, regular
import json

HIDDEN = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
MAX_LINE = 2 * 1024 * 1024


class Unavailable(Exception):
    pass


def executable(cfg):
    # In particular, never let CreateProcess search a project's current directory,
    # nor let cmd.exe reinterpret a shim, a path or any part of a prompt.
    name = "codex.exe" if os.name == "nt" else "codex"
    project = Path.cwd()
    paths = [cfg["codexPath"]] if cfg["codexPath"] else [
        os.path.join(p, name) for p in os.environ.get("PATH", "").split(os.pathsep) if p]
    if os.name == "nt" and not cfg["codexPath"]:
        # An npm install puts only codex.cmd on PATH; the program sits inside its package.
        for folder in os.environ.get("PATH", "").split(os.pathsep):
            package = Path(folder) / "node_modules" / "@openai" / "codex"
            if folder and package.is_dir():
                paths += sorted(str(found) for found in package.glob("**/codex.exe"))
    for path in paths:
        try:
            candidate = local_path(path)
            if os.path.normcase(candidate.name) != name or candidate.parent == project:
                continue
            if os.name == "nt" and not regular(candidate):
                continue
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return str(candidate)
        except (ValueError, OSError):
            continue
    raise Unavailable("native_codex_missing")


@contextmanager
def server(root, cfg, *, live=False, timeout=8):
    deadline = time.monotonic() + timeout
    argv = [executable(cfg), "app-server", "proxy" if live else "--stdio"]
    with subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          creationflags=HIDDEN, cwd=root, shell=False) as proc:
        replies = queue.Queue(maxsize=16)
        stop = threading.Event()

        def read():
            try:
                while not stop.is_set():
                    line = proc.stdout.readline(MAX_LINE + 1)
                    if not line or len(line) > MAX_LINE:
                        break
                    item = decode(line)
                    if "id" in item and "method" not in item:
                        replies.put_nowait(item)
            except (OSError, ValueError, RecursionError, queue.Full):
                pass
            finally:
                if not replies.full():
                    replies.put_nowait(None)

        reader = threading.Thread(target=read, daemon=True)
        reader.start()
        seq = 0

        def call(method, params=None):
            nonlocal seq
            seq += 1
            req = {"method": method, "id": seq}
            if params is not None:
                req["params"] = params
            if time.monotonic() >= deadline:
                raise Unavailable("rpc_timeout")
            proc.stdin.write(json.dumps(req).encode("ascii") + b"\n")
            proc.stdin.flush()
            try:
                reply = replies.get(timeout=max(0, deadline - time.monotonic()))
            except queue.Empty:
                raise Unavailable("rpc_timeout") from None
            if (not reply or type(reply.get("id")) is not int or reply["id"] != seq
                    or "error" in reply or not isinstance(reply.get("result"), dict)):
                raise Unavailable("rpc_failed")
            return reply["result"]

        try:
            call("initialize", {"clientInfo": {"name": "limit_guard", "version": "0.1.1"},
                                "capabilities": {"experimentalApi": True}})
            proc.stdin.write(b'{"method":"initialized","params":{}}\n')
            proc.stdin.flush()
            yield call
        finally:
            stop.set()
            if proc.poll() is None:
                proc.kill()
            proc.wait(timeout=1)
            reader.join(timeout=1)


def measure(root, cfg):
    with server(root, cfg) as call:
        return parse_limits(call("account/rateLimits/read"), time.time())
