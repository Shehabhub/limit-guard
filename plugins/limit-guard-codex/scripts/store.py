"""One local metadata file per UUID. Never store tool input, prompts or RPC bodies."""
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import asdict, dataclass, field
import json
import os
from pathlib import Path
import re
import stat
import sys
import time
import uuid

from core import MODES, WINDOWS, digest, settings

UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
HASH = re.compile(r"[0-9a-f]{64}")
MAX_FILE = 32768


def valid_id(value):
    return isinstance(value, str) and UUID.fullmatch(value) is not None


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def decode(raw):
    def invalid(_):
        raise ValueError("non-finite number")
    value = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique, parse_constant=invalid)
    if not isinstance(value, dict):
        raise ValueError("expected object")
    return value


def local_path(value):
    """Reject device names, network shares, relative paths and streams before path I/O."""
    if not isinstance(value, str) or not value or any(ord(c) < 32 for c in value):
        raise ValueError("path")
    if os.name == "nt":
        value = value.replace("/", "\\")
        if value.startswith("\\\\?\\") and re.match(r"^[a-zA-Z]:\\", value[4:]):
            value = value[4:]
        if not re.match(r"^[a-zA-Z]:\\", value) or ":" in value[2:]:
            raise ValueError("drive")
        for part in value[3:].split("\\"):
            if (part.endswith((" ", ".")) or re.search(r'[<>?"*|]', part)
                    or re.fullmatch(r"(?:CON|NUL|PRN|AUX|COM[1-9]|LPT[1-9])(?:\..*)?", part, re.I)):
                raise ValueError("path component")
    path = Path(value)
    if not path.is_absolute() or value.startswith("//") or ".." in path.parts:
        raise ValueError("absolute local path required")
    return path


def workspace(value):
    # Never opened: only compared with native thread metadata at resume. Any local or network path will do.
    if not isinstance(value, str) or not value or len(value) > 4096:
        raise ValueError("cwd")
    return digest(os.path.normcase(os.path.normpath(value)))


def regular(path, directory=False):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    reparse = getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if reparse or not expected(info.st_mode) or (not directory and info.st_nlink != 1):
        raise ValueError("unsafe file")
    return True


def data_root():
    root = local_path(os.environ["PLUGIN_DATA"])
    if not root.name:
        raise ValueError("data root")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not regular(root, True):
        raise ValueError("data unavailable")
    return root


def load(path, default):
    if not regular(path):
        return default
    with path.open("rb") as stream:
        raw = stream.read(MAX_FILE + 1)
    if len(raw) > MAX_FILE:
        raise ValueError("oversize")
    return decode(raw)


def config(root):
    return settings(load(root / "settings.json", {}))


def log(root, code):
    """Fixed categories only. No exception strings, hook arguments, paths or process output."""
    if not re.fullmatch("[a-z_-]{1,48}", code):
        code = "internal_error"
    line = f"{int(time.time())} {code}\n"
    try:
        if root is None:
            raise ValueError
        path = root / "guard.log"
        truncate = regular(path) and path.stat().st_size > 65536
        with path.open("w" if truncate else "a", encoding="ascii") as stream:
            stream.write(line)
    except (ValueError, OSError):
        print("Limit Guard " + code, file=sys.stderr)


@dataclass
class Session:
    version: int = 1
    mode: str = "standard"
    opened: bool = False
    marks: dict = field(default_factory=dict)
    checked: float = 0.0
    account: str = ""
    checkpoint: str = ""
    directory: str = ""
    due: int = 0
    phase: str = "idle"
    ticket: str = ""
    error: str = ""

    def check(self):
        for name, value in vars(self).items():
            if type(value) is not type(getattr(Session(), name)):
                raise ValueError("state type")
        if self.version != 1 or self.mode not in MODES or not 0 <= self.checked < 10**11:
            raise ValueError("state version or mode")
        if any(v and not valid_id(v) for v in (self.checkpoint, self.ticket)):
            raise ValueError("state identity")
        if any(v and not HASH.fullmatch(v) for v in (self.account, self.directory)):
            raise ValueError("state digest")
        if self.phase not in ("idle", "saving", "armed", "claiming", "manual", "cancelled"):
            raise ValueError("state phase")
        if (self.phase in ("armed", "claiming")) != bool(self.ticket):
            raise ValueError("inconsistent ticket")
        if self.ticket and (not self.account or not self.directory or not self.checkpoint
                            or not 0 < self.due < 10**11):
            raise ValueError("incomplete ticket")
        if not re.fullmatch("[a-z_-]{0,48}", self.error) or self.marks.keys() - WINDOWS.keys():
            raise ValueError("state keys")
        for w in self.marks.values():
            if (not isinstance(w, dict) or set(w) != {"used", "reset", "level", "at"}
                    or type(w["used"]) not in (int, float) or not 0 <= w["used"] <= 100
                    or type(w["reset"]) is not int or not 0 < w["reset"] < 10**11
                    or type(w["level"]) is not int or w["level"] not in (0, 1, 2)
                    or type(w["at"]) is not int or not 0 <= w["at"] <= 100):
                raise ValueError("state window")

    def cancel(self, phase="cancelled"):
        self.ticket = ""
        self.phase = phase


@contextmanager
def lock(path):
    regular(path)
    with path.open("a+b") as stream:
        if os.name == "nt":
            import msvcrt
            def acquire():
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            def acquire():
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        deadline = time.monotonic() + 0.8
        while True:
            try:
                acquire()
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.02)
        yield  # Closing the file releases the lock, including on process exit.


@contextmanager
def session(root, sid, cfg):
    if not valid_id(sid):
        raise ValueError("session id")
    path = root / (sid + ".json")
    with lock(root / (sid + ".lock")):
        try:
            raw = load(path, None)
            if raw is not None and raw.keys() != Session.__dataclass_fields__.keys():
                raise ValueError("incomplete state")
            state = Session(**deepcopy(raw)) if raw is not None else Session(mode=cfg["defaultMode"])
            state.check()
        except (ValueError, TypeError, RecursionError):
            # A damaged state file must not stick to the session forever. Set it aside and start clean:
            # that can only cancel a pending resume, never create one.
            os.replace(path, root / (sid + ".bad"))
            log(root, "state_reset")
            raw, state = None, Session(mode=cfg["defaultMode"])
        yield state
        state.check()
        if raw == asdict(state):
            return
        tmp = root / (str(uuid.uuid4()) + ".tmp")
        with tmp.open("x", encoding="utf-8") as stream:
            json.dump(asdict(state), stream, allow_nan=False)
            stream.flush()
            os.fsync(stream.fileno())
        try:
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def prune(root, now, days=30):
    """Remove old per-session files. Any resume they described expired long ago."""
    # Only files the guard named itself. Linux and macOS can unlink a lock that is still held,
    # which would let a second writer in, so there the lock files stay.
    suffixes = (".json", ".tmp", ".bad") + ((".lock",) if os.name == "nt" else ())
    for path in root.iterdir():
        if path.suffix not in suffixes or not valid_id(path.stem):
            continue
        try:
            if now - path.lstat().st_mtime > days * 86400:
                path.unlink()
        except OSError:
            pass
