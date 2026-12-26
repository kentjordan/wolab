# /// script
# requires-python = ">=3.10"
# dependencies = ["jupyter-server>=2.14", "jupyterlab>=4.2", "tornado>=6.4"]
# ///
"""Jupyter host for wolab.

One process per app window. It runs a Jupyter server for the open project (or
connects to one that is already running) and drives the kernels of the open
.ipynb notebooks through that server's REST and WebSocket API. JupyterLab and
any other client of the same server therefore share the same kernels.

The project only needs ``ipykernel``: the server itself runs from this
script's own environment, with a ``python3`` kernelspec that launches the
project's interpreter.

It speaks JSON lines on stdin/stdout:

stdin   {"id": 1, "method": "server_start", "params": {"root": "/proj", "python": "/proj/.venv/bin/python"}}
        {"id": 2, "method": "server_connect", "params": {"url": "http://localhost:8888/?token=...", "token": null, "root_dir": null}}
        {"id": 3, "method": "server_stop" | "server_discover" | "server_log" | "sessions", "params": {}}
        {"id": 4, "method": "start", "params": {"key": "/proj/nb.ipynb", "kernel": "python3"}}
        {"id": 5, "method": "execute", "params": {"key": ..., "cell": "<cell id>", "code": "..."}}
        {"id": 6, "method": "interrupt" | "restart" | "shutdown", "params": {"key": ...}}
        {"id": 7, "method": "rename", "params": {"key": ..., "new_key": ...}}
        {"id": 8, "method": "end_session", "params": {"id": "<session id from `sessions`>"}}

stdout  {"id": 1, "result": {...}} | {"id": 1, "error": "...", "code": "NO_IPYKERNEL"?}
        {"event": "server", "state": "stopped", "error": "..."|null}
        {"event": "status", "key": ..., "state": "starting|idle|busy|restarting|reconnecting|dead", "reason": "ended"?}
        {"event": "kernel_restarted", "key": ..., "reason": "crashed|outside"}
        {"event": "started", "key": ..., "cell": ..., "execution_count": 3}
        {"event": "output", "key": ..., "cell": ..., "output": {<nbformat output>}, "display_id": null}
        {"event": "update_display", "key": ..., "display_id": ..., "output": {...}}
        {"event": "clear", "key": ..., "cell": ..., "wait": false}
        {"event": "reply", "key": ..., "cell": ..., "status": "ok|error|aborted", "execution_count": 3}
        {"event": "done", "key": ..., "cell": ...}

On stdin EOF or SIGTERM the server this process started is shut down with all
of its kernels; an existing server only loses the kernels we started on it.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import secrets
import shutil
import signal
import socket
import struct
import sys
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, quote, urlencode, urlsplit

from tornado.httpclient import AsyncHTTPClient, HTTPClientError, HTTPRequest
from tornado.simple_httpclient import HTTPTimeoutError
from tornado.websocket import WebSocketClosedError, websocket_connect

# Outputs (figures, tables) can be large; don't drop the connection over them.
MAX_MESSAGE = 1 << 29
AsyncHTTPClient.configure(None, max_body_size=MAX_MESSAGE)


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, default=str) + "\n")
    sys.stdout.flush()


class RpcError(Exception):
    def __init__(self, message: str, code: str | None = None):
        super().__init__(message)
        self.code = code


async def run_quiet(*argv: str, timeout: float = 120) -> tuple[int, str]:
    try:
        return await _run_quiet(*argv, timeout=timeout)
    except OSError as e:  # e.g. the interpreter was removed
        return -1, str(e)


async def _run_quiet(*argv: str, timeout: float) -> tuple[int, str]:
    proc = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        return -1, "timed out"
    return proc.returncode or 0, out.decode(errors="replace")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def venv_of(python: str) -> Path | None:
    venv = Path(python).parent.parent
    return venv if (venv / "pyvenv.cfg").exists() else None


def project_env(python: str) -> dict[str, str]:
    """Environment for the server: the project's venv, not this script's."""
    skip = ("PYTHONHOME", "PYTHONPATH", "PYTHONUNBUFFERED", "UV", "UV_RUN_RECURSION_DEPTH", "VIRTUAL_ENV")
    env = {k: v for k, v in os.environ.items() if k not in skip}
    # `uv run` puts this script's environment first on PATH; drop it.
    own_bin = str(Path(sys.executable).parent)
    env["PATH"] = os.pathsep.join(p for p in env.get("PATH", "").split(os.pathsep) if p != own_bin)
    venv = venv_of(python)
    if venv is not None:
        env["VIRTUAL_ENV"] = str(venv)
        env["PATH"] = str(Path(python).parent) + os.pathsep + env["PATH"]
    return env


# ---------------------------------------------------------------------------
# Servers
# ---------------------------------------------------------------------------


class Server:
    """A Jupyter server we talk to."""

    kind = "remote"

    def __init__(self, url: str, token: str | None, root_dir: str | None = None):
        self.url = url.rstrip("/")
        self.token = token or ""
        self.root_dir = root_dir
        self.version = ""
        self.closing = False

    @property
    def headers(self) -> dict[str, str]:
        return {"Authorization": f"token {self.token}"} if self.token else {}

    def unreachable(self, error: Exception) -> str:
        if isinstance(error, ConnectionRefusedError):
            return f"No Jupyter server answers at {self.url}. Is it still running?"
        if isinstance(error, socket.gaierror):
            return f"There is no server at {self.url}. Is the address right?"
        if isinstance(error, HTTPTimeoutError):
            return f"The Jupyter server at {self.url} does not answer."
        return f"Cannot reach the Jupyter server at {self.url}: {error}"

    async def api(self, method: str, path: str, body: object = None, timeout: float = 60):
        data = json.dumps(body) if body is not None else ("" if method in ("POST", "PUT", "PATCH") else None)
        request = HTTPRequest(self.url + path, method=method, headers={**self.headers, "Content-Type": "application/json"}, body=data, request_timeout=timeout, connect_timeout=15)
        try:
            response = await AsyncHTTPClient().fetch(request, raise_error=False)
        except (OSError, HTTPClientError) as e:
            raise RpcError(self.unreachable(e), "UNREACHABLE") from e
        if response.code in (401, 403) or (response.code == 302 and "/login" in response.headers.get("Location", "")):
            raise RpcError("The Jupyter server needs a valid token. Paste its full URL, including ?token=…", "AUTH")
        if response.code >= 400:
            try:
                info = json.loads(response.body or b"{}")
                message = info.get("message") or info.get("reason") or ""
            except ValueError:
                message = ""
            raise RpcError(message or f"The Jupyter server answered HTTP {response.code} for {path}", f"HTTP_{response.code}")
        if not response.body:
            return None
        try:
            return json.loads(response.body)
        except ValueError as e:
            raise RpcError(f"{self.url} is not a Jupyter server.", "NOT_JUPYTER") from e

    async def check(self) -> None:
        info = await self.api("GET", "/api", timeout=15)
        if not isinstance(info, dict) or "version" not in info:
            raise RpcError(f"{self.url} is not a Jupyter server.", "NOT_JUPYTER")
        self.version = str(info["version"])
        await self.api("GET", "/api/status", timeout=15)  # needs a valid token

    async def kernelspecs(self) -> dict:
        data = await self.api("GET", "/api/kernelspecs") or {}
        specs = [
            {"name": name, "display_name": s.get("spec", {}).get("display_name") or name, "language": s.get("spec", {}).get("language") or ""}
            for name, s in (data.get("kernelspecs") or {}).items()
        ]
        specs.sort(key=lambda s: (s["name"] != data.get("default"), s["display_name"].lower()))
        return {"default": data.get("default") or "python3", "kernelspecs": specs}

    def notebook_path(self, key: str) -> str:
        """The notebook's path on the server; clients that use the same path share its kernel."""
        if self.root_dir:
            try:
                return Path(key).relative_to(self.root_dir).as_posix()
            except ValueError:
                pass
        # Not a file of that server: a unique name, so nothing else attaches to it.
        return f"{Path(key).stem}-{hashlib.sha1(key.encode()).hexdigest()[:8]}.ipynb"

    async def info(self) -> dict:
        return {
            "kind": self.kind,
            "url": self.url,
            "token": self.token,
            "root_dir": self.root_dir,
            "version": self.version,
            **await self.kernelspecs(),
        }

    async def stop(self) -> None:
        self.closing = True


class LocalServer(Server):
    """The project's own server, running from this script's environment."""

    kind = "local"

    def __init__(self, root: str, python: str):
        self.port = free_port()
        super().__init__(f"http://localhost:{self.port}", secrets.token_hex(24), root)
        self.python = python
        self.dir = Path(tempfile.mkdtemp(prefix="an-jupyter-"))  # private (0700)
        self.proc: asyncio.subprocess.Process | None = None
        self.log: list[str] = []
        self.watcher: asyncio.Task | None = None

    def write_kernelspec(self, python: str) -> None:
        """`python3` on this server is the project's interpreter."""
        self.python = python
        venv = venv_of(python)
        env = {
            "JUPYTER_CONFIG_DIR": os.environ.get("JUPYTER_CONFIG_DIR") or str(Path.home() / ".jupyter"),
            "JUPYTER_PATH": os.environ.get("JUPYTER_PATH", ""),
            "PYDEVD_DISABLE_FILE_VALIDATION": "1",
        }
        if venv is not None:
            # Shell escapes (!pip, !python) and subprocesses use the project's venv.
            env["VIRTUAL_ENV"] = str(venv)
            env["PATH"] = str(Path(python).parent) + os.pathsep + "${PATH}"
        spec_dir = self.dir / "data" / "kernels" / "python3"
        spec_dir.mkdir(parents=True, exist_ok=True)
        (spec_dir / "kernel.json").write_text(
            json.dumps(
                {
                    "argv": [python, "-m", "ipykernel_launcher", "-f", "{connection_file}"],
                    "display_name": f"Python 3 ({venv.name})" if venv is not None else "Python 3 (system)",
                    "language": "python",
                    "metadata": {"debugger": True},
                    "env": env,
                }
            )
        )

    async def start(self) -> None:
        self.write_kernelspec(self.python)
        config = self.dir / "config"
        config.mkdir()
        # The token stays out of the process list and the kernels' environment.
        (config / "jupyter_server_config.json").write_text(
            json.dumps(
                {
                    "ServerApp": {"ip": "127.0.0.1", "port": self.port, "port_retries": 0, "root_dir": self.root_dir, "open_browser": False},
                    "IdentityProvider": {"token": self.token},
                    "KernelSpecManager": {"ensure_native_kernel": False},
                    # Large figures would otherwise hit "IOPub data rate exceeded".
                    "ZMQChannelsWebsocketConnection": {"limit_rate": False},
                }
            )
        )
        (config / "jupyter_lab_config.json").write_text(json.dumps({"LabApp": {"open_browser": False, "news_url": None, "check_for_updates_class": "jupyterlab.NeverCheckForUpdate"}}))
        env = project_env(self.python)
        venv = venv_of(self.python)
        search = [str(self.dir / "data"), str(venv / "share" / "jupyter") if venv is not None else "", os.environ.get("JUPYTER_PATH", "")]
        env["JUPYTER_PATH"] = os.pathsep.join(p for p in search if p)
        env["JUPYTER_CONFIG_DIR"] = str(config)
        env.setdefault("JUPYTERLAB_SETTINGS_DIR", str(Path.home() / ".jupyter" / "lab" / "user-settings"))
        self.proc = await asyncio.create_subprocess_exec(
            sys.executable, "-m", "jupyterlab", cwd=self.root_dir, env=env, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, limit=1 << 22
        )
        reader = asyncio.create_task(self.read_log())
        deadline = asyncio.get_running_loop().time() + 90
        while True:
            if self.proc.returncode is not None:
                await asyncio.wait([reader], timeout=1)
                shutil.rmtree(self.dir, ignore_errors=True)
                raise RpcError("The Jupyter server could not start:\n" + "\n".join(self.log[-12:]), "SERVER_START")
            try:
                await self.check()
                break
            except RpcError as e:
                if e.code != "UNREACHABLE" or asyncio.get_running_loop().time() > deadline:
                    await self.stop()
                    raise RpcError(f"The Jupyter server did not start: {e}\n" + "\n".join(self.log[-12:]), "SERVER_START") from e
            await asyncio.sleep(0.15)

    async def read_log(self) -> None:
        assert self.proc is not None and self.proc.stdout is not None
        try:
            async for raw in self.proc.stdout:
                self.log = (self.log + [raw.decode(errors="replace").rstrip()])[-200:]
        except ValueError:
            pass  # an over-long line; the log is only used for error messages

    async def stop(self) -> None:
        self.closing = True
        if self.proc is not None and self.proc.returncode is None:
            # SIGTERM makes the server shut its kernels down before it exits.
            self.proc.terminate()
            try:
                await asyncio.wait_for(self.proc.wait(), 8)
            except asyncio.TimeoutError:
                self.proc.kill()
        shutil.rmtree(self.dir, ignore_errors=True)


def parse_server_url(url: str) -> tuple[str, str | None]:
    """Base URL and token from any address copied from a browser or terminal."""
    url = url.strip()
    if "://" not in url:
        url = "http://" + url
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise RpcError("Enter the server's address, for example http://localhost:8888/?token=…", "BAD_URL")
    base = []
    for segment in parts.path.split("/"):
        if segment in ("lab", "tree", "notebooks", "doc", "edit", "view", "terminals", "consoles", "login", "api", "nbclassic"):
            break
        if segment:
            base.append(segment)
    path = "/" + "/".join(base) if base else ""
    token = (parse_qs(parts.query).get("token") or [None])[0]
    return f"{parts.scheme}://{parts.netloc}{path}", token


def running_servers(exclude_pid: int | None = None) -> list[dict]:
    """The user's Jupyter servers on this machine (from Jupyter's runtime files)."""
    from jupyter_server.serverapp import list_running_servers

    found = []
    for info in list_running_servers():
        if info.get("pid") == exclude_pid:
            continue
        found.append({"url": str(info.get("url", "")).rstrip("/"), "token": info.get("token") or "", "root_dir": info.get("root_dir"), "pid": info.get("pid"), "password": bool(info.get("password")), "version": info.get("version")})
    return found


def find_running(base: str) -> dict | None:
    """The server of this machine at that address, if it is one."""
    parts = urlsplit(base)
    local = ("localhost", "127.0.0.1", "::1", "0.0.0.0")
    if parts.hostname not in local:
        return None
    for info in running_servers():
        other = urlsplit(info["url"])
        if other.port == parts.port and (other.hostname or "") in (*local, socket.gethostname()):
            return info
    return None


# ---------------------------------------------------------------------------
# Kernels
# ---------------------------------------------------------------------------


def decode_message(raw: str | bytes) -> dict:
    if isinstance(raw, str):
        return json.loads(raw)
    # Messages with binary buffers: offsets table, JSON message, buffers (ignored).
    count = struct.unpack("!i", raw[:4])[0]
    offsets = struct.unpack(f"!{count}I", raw[4 : 4 * (count + 1)])
    end = offsets[1] if count > 1 else len(raw)
    return json.loads(raw[offsets[0] : end])


class Kernel:
    """One notebook's kernel session on the server."""

    def __init__(self, server: Server, key: str):
        self.server = server
        self.key = key
        self.client_id = uuid.uuid4().hex
        self.session_id = ""
        self.kernel_id = ""
        self.kernel_name = ""
        self.owned = True  # we created the session (so we end it)
        self.language = ""
        self.version = ""
        self.ws = None
        self.opening: asyncio.Task | None = None  # connecting to it, until it is ready
        self.reader: asyncio.Task | None = None
        self.recovery: asyncio.Task | None = None
        self.closing = False
        self.restarting = False
        self.dead = False
        self.gone = False  # shut down by another client
        self.info_waiter: asyncio.Future | None = None
        self.output_waiter: asyncio.Future | None = None
        self.probes: set[str] = set()  # our own kernel_info requests
        self.cells: dict[str, str] = {}  # execute msg_id -> cell id, until idle
        self.reply_cells: dict[str, str] = {}  # execute msg_id -> cell id, until the shell reply
        self.display_cells: dict[str, str] = {}  # display_id -> cell id

    def event(self, event: str, **data: object) -> None:
        emit({"event": event, "key": self.key, **data})

    async def start(self, kernel_name: str) -> dict:
        self.check_open()
        path = self.server.notebook_path(self.key)
        self.event("status", state="starting")
        sessions = await self.server.api("GET", "/api/sessions") or []
        model = next((s for s in sessions if s.get("path") == path and s.get("type", "notebook") == "notebook" and s.get("kernel")), None)
        if model is not None:
            self.owned = False
        else:
            body = {"path": path, "name": Path(self.key).name, "type": "notebook", "kernel": {"name": kernel_name}}
            model = await self.server.api("POST", "/api/sessions", body, timeout=120)
        self.session_id = model["id"]
        self.kernel_id = model["kernel"]["id"]
        self.kernel_name = model["kernel"].get("name") or kernel_name
        try:
            self.check_open()
            self.opening = asyncio.create_task(self.open())
            await self.opening
            self.check_open()
        except (Exception, asyncio.CancelledError) as e:
            stopped = self.closing
            await self.shutdown()
            if stopped:
                raise RpcError("The kernel was shut down.", "STOPPED") from e
            raise
        self.event("status", state="busy" if not self.owned and model["kernel"].get("execution_state") == "busy" else "idle")
        return {"kernel": self.kernel_name, "language": self.language, "version": self.version, "attached": not self.owned}

    def check_open(self) -> None:
        """Whoever shuts a kernel down doesn't have to wait until it has started."""
        if self.closing:
            raise RpcError("The kernel was shut down.", "STOPPED")

    async def open(self) -> None:
        await self.connect()
        await self.wait_ready(90)
        await self.prepare()

    async def connect(self) -> None:
        base = "ws" + self.server.url[len("http") :]
        url = f"{base}/api/kernels/{self.kernel_id}/channels?" + urlencode({"session_id": self.client_id})
        request = HTTPRequest(url, headers=self.server.headers, connect_timeout=20, request_timeout=60)
        try:
            self.ws = await websocket_connect(request, max_message_size=MAX_MESSAGE, ping_interval=30)
        except (OSError, HTTPClientError, WebSocketClosedError) as e:
            raise RpcError(f"Cannot connect to the kernel: {e}", "UNREACHABLE") from e
        self.reader = asyncio.create_task(self.read(self.ws))

    async def send(self, msg_type: str, content: dict, channel: str = "shell", msg_id: str | None = None) -> str:
        if self.ws is None:
            raise RpcError("The kernel is not connected", "NO_KERNEL")
        msg_id = msg_id or uuid.uuid4().hex
        header = {"msg_id": msg_id, "username": "", "session": self.client_id, "date": datetime.now(timezone.utc).isoformat(), "msg_type": msg_type, "version": "5.3"}
        message = {"header": header, "parent_header": {}, "metadata": {}, "content": content, "channel": channel, "buffers": []}
        try:
            await self.ws.write_message(json.dumps(message))
        except WebSocketClosedError as e:
            raise RpcError("The connection to the kernel was lost", "NO_KERNEL") from e
        return msg_id

    async def wait_ready(self, timeout: float) -> None:
        """Wait until the kernel answers and its output channel delivers.

        After a (re)start the output channel connects a moment later than the
        kernel answers; a cell run in between would lose its output.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        self.info_waiter = loop.create_future()
        self.output_waiter = loop.create_future()
        self.probes.clear()
        self.dead = False
        answered = None
        while True:
            probe = uuid.uuid4().hex
            self.probes.add(probe)
            # A kernel that is already running may be busy; its control channel still answers.
            await self.send("kernel_info_request", {}, "shell" if self.owned else "control", probe)
            await asyncio.wait({self.info_waiter, self.output_waiter}, timeout=0.4 if answered else 1.5)
            if self.info_waiter.done():
                answered = answered or loop.time()
                # Some kernels don't report the status of such requests; don't insist.
                if self.output_waiter.done() or loop.time() - answered > 5:
                    break
            elif self.dead or loop.time() > deadline:
                raise RpcError("The kernel stopped while starting." if self.dead else "The kernel did not answer in time.", "KERNEL_START")
        info = self.info_waiter.result()
        language = info.get("language_info") or {}
        self.language = language.get("name") or ""
        self.version = language.get("version") or ""

    async def prepare(self) -> None:
        """Pick up edits to imported project modules without a kernel restart."""
        if not self.owned or self.language != "python":
            return
        code = "try:\n    get_ipython().run_line_magic('load_ext', 'autoreload')\n    get_ipython().run_line_magic('autoreload', '2')\nexcept Exception:\n    pass"
        await self.send("execute_request", {"code": code, "silent": True, "store_history": False, "user_expressions": {}, "allow_stdin": False, "stop_on_error": False})

    async def execute(self, cell: str, code: str) -> str:
        msg_id = uuid.uuid4().hex
        self.cells[msg_id] = cell
        self.reply_cells[msg_id] = cell
        try:
            await self.send("execute_request", {"code": code, "silent": False, "store_history": True, "user_expressions": {}, "allow_stdin": False, "stop_on_error": True}, msg_id=msg_id)
        except RpcError:
            self.cells.pop(msg_id, None)
            self.reply_cells.pop(msg_id, None)
            raise
        return msg_id

    def finish(self, msg_id: str) -> None:
        cell = self.cells.pop(msg_id, None)
        if cell is not None:
            self.event("done", cell=cell)

    def abort_pending(self) -> None:
        for msg_id in list(self.cells):
            if self.reply_cells.pop(msg_id, None) is not None:
                self.event("reply", cell=self.cells[msg_id], status="aborted", execution_count=None)
            self.finish(msg_id)
        self.reply_cells.clear()

    async def read(self, ws) -> None:
        while True:
            raw = await ws.read_message()
            if raw is None:
                break
            try:
                self.dispatch(decode_message(raw))
            except Exception as e:  # noqa: BLE001 - one odd message must not stop the notebook
                print(f"jupyter message ignored: {type(e).__name__}: {e}", file=sys.stderr, flush=True)
        if not self.closing and not self.server.closing and ws is self.ws:
            asyncio.create_task(self.reconnect())

    async def reconnect(self) -> None:
        """The connection dropped but the kernel may still be running on the server."""
        self.event("status", state="reconnecting")
        for delay in (0.5, 1, 2, 4, 8, 15, 15):
            await asyncio.sleep(delay)
            if self.closing or self.server.closing:
                return
            try:
                await self.server.api("GET", f"/api/kernels/{self.kernel_id}", timeout=10)
                await self.connect()
                owned, self.owned = self.owned, False  # ask through the control channel
                try:
                    await self.wait_ready(20)
                finally:
                    self.owned = owned
                self.event("status", state="busy" if self.cells else "idle")
                return
            except RpcError as e:
                if e.code == "HTTP_404":
                    self.ended()  # the server is there but the kernel isn't
                    return
        self.abort_pending()
        self.event("status", state="dead")

    def ended(self) -> None:
        """Another client shut the kernel down. The server may keep our connection open."""
        if self.closing or self.gone:
            return
        self.gone = self.dead = True
        self.abort_pending()
        if self.ws is not None:
            self.ws.close()
            self.ws = None
        self.event("status", state="dead", reason="ended")

    def dispatch(self, msg: dict) -> None:
        if self.closing:
            return  # the last words of a kernel that is shutting down
        header = msg.get("header") or {}
        kind = msg.get("msg_type") or header.get("msg_type")
        content = msg.get("content") or {}
        parent = (msg.get("parent_header") or {}).get("msg_id")
        if msg.get("channel") in ("shell", "control"):
            if kind == "kernel_info_reply" and self.info_waiter is not None and not self.info_waiter.done():
                self.info_waiter.set_result(content)
            elif kind == "execute_reply":
                self.on_execute_reply(parent, content)
            return
        cell = self.cells.get(parent)
        if kind == "status":
            state = content.get("execution_state")
            if parent in self.probes:
                if state == "idle" and self.output_waiter is not None and not self.output_waiter.done():
                    self.output_waiter.set_result(True)
                return
            if state == "dead":
                self.dead = True
                self.abort_pending()
                self.event("status", state="dead")
            elif state == "restarting" and not self.restarting:
                self.recovery = asyncio.create_task(self.recover("crashed"))
            elif state in ("busy", "idle") and not self.restarting:
                self.event("status", state=state)
            if state == "idle" and parent in self.cells:
                self.finish(parent)
        elif kind == "shutdown_reply":
            # Broadcast to every client. Ours to handle only when another one asked for it.
            if self.restarting or self.closing:
                return
            if content.get("restart"):
                self.recovery = asyncio.create_task(self.recover("outside"))
            else:
                self.ended()
        elif kind == "update_display_data":
            display_id = (content.get("transient") or {}).get("display_id")
            if display_id:
                output = {"output_type": "display_data", "data": content.get("data", {}), "metadata": content.get("metadata", {})}
                self.event("update_display", cell=self.display_cells.get(display_id), display_id=display_id, output=output)
        elif cell is None:
            return  # started by another client of this kernel (e.g. JupyterLab)
        elif kind == "execute_input":
            self.event("started", cell=cell, execution_count=content.get("execution_count"))
        elif kind == "stream":
            self.event("output", cell=cell, output={"output_type": "stream", "name": content.get("name", "stdout"), "text": content.get("text", "")})
        elif kind in ("display_data", "execute_result"):
            output = {"output_type": kind, "data": content.get("data", {}), "metadata": content.get("metadata", {})}
            if kind == "execute_result":
                output["execution_count"] = content.get("execution_count")
            display_id = (content.get("transient") or {}).get("display_id")
            if display_id:
                self.display_cells[display_id] = cell
            self.event("output", cell=cell, output=output, display_id=display_id)
        elif kind == "error":
            self.event("output", cell=cell, output={"output_type": "error", "ename": content.get("ename", ""), "evalue": content.get("evalue", ""), "traceback": content.get("traceback", [])})
        elif kind == "clear_output":
            self.event("clear", cell=cell, wait=bool(content.get("wait")))

    def on_execute_reply(self, parent: str | None, content: dict) -> None:
        cell = self.reply_cells.pop(parent, None) if parent else None
        if cell is None or parent is None:
            return
        status = content.get("status", "ok")
        self.event("reply", cell=cell, status=status, execution_count=content.get("execution_count"))
        if status == "aborted":
            # Requests skipped after an error never go busy/idle.
            self.finish(parent)

    async def recover(self, reason: str) -> None:
        """The kernel crashed, or another client restarted it: the server is starting a new one."""
        if self.restarting:
            return
        self.restarting = True
        self.abort_pending()
        self.event("kernel_restarted", reason=reason)
        self.event("status", state="restarting")
        try:
            await self.wait_ready(90)
            await self.prepare()
            self.event("status", state="idle")
        except RpcError:
            self.event("status", state="dead")
        finally:
            self.restarting = False

    async def interrupt(self) -> None:
        await self.server.api("POST", f"/api/kernels/{self.kernel_id}/interrupt")

    async def restart(self) -> None:
        self.restarting = True
        self.event("status", state="restarting")
        self.abort_pending()
        try:
            await self.server.api("POST", f"/api/kernels/{self.kernel_id}/restart", timeout=120)
            await self.wait_ready(90)
            await self.prepare()
            self.event("status", state="idle")
        except RpcError:
            self.event("status", state="dead")
            raise
        finally:
            self.restarting = False

    async def rename(self, key: str) -> None:
        self.key = key
        if self.owned and self.session_id:
            body = {"path": self.server.notebook_path(key), "name": Path(key).name, "type": "notebook"}
            await self.server.api("PATCH", f"/api/sessions/{self.session_id}", body)

    async def shutdown(self, end_session: bool = True) -> None:
        self.closing = True
        self.abort_pending()
        if self.opening is not None:
            self.opening.cancel()
        if end_session and self.owned and self.session_id:
            try:
                kernel = await self.server.api("GET", f"/api/kernels/{self.kernel_id}", timeout=10) or {}
                # Someone else (JupyterLab in a browser) is using this kernel too: leave it.
                # One connection is ours, even if it was only being made.
                if int(kernel.get("connections") or 0) <= 1:
                    await self.server.api("DELETE", f"/api/sessions/{self.session_id}", timeout=20)
            except RpcError:
                pass
        if self.ws is not None:
            self.ws.close()
            self.ws = None
        for task in (self.reader, self.recovery):
            if task is not None:
                task.cancel()


# ---------------------------------------------------------------------------
# Requests
# ---------------------------------------------------------------------------


class Host:
    def __init__(self) -> None:
        self.server: Server | None = None
        self.kernels: dict[str, Kernel] = {}
        self.starting: dict[str, Kernel] = {}
        self.lock = asyncio.Lock()  # one server change at a time

    def get(self, key: str) -> Kernel:
        k = self.kernels.get(key)
        if k is None:
            raise RpcError("The kernel is not running", "NO_KERNEL")
        return k

    async def server_start(self, root: str, python: str) -> dict:
        async with self.lock:
            s = self.server
            if isinstance(s, LocalServer) and s.root_dir == root and s.proc is not None and s.proc.returncode is None:
                if s.python != python:
                    s.write_kernelspec(python)  # e.g. a .venv was created meanwhile
                return await s.info()
            await self.drop_server()
            s = LocalServer(root, python)
            await s.start()
            self.server = s
            s.watcher = asyncio.create_task(self.watch(s))
            return await s.info()

    async def server_connect(self, url: str, token: str | None, root_dir: str | None) -> dict:
        base, url_token = parse_server_url(url)
        known = find_running(base) or {}
        s = Server(base, token or url_token or known.get("token"), root_dir or known.get("root_dir"))
        await s.check()  # keep the current server unless the new one works
        async with self.lock:
            await self.drop_server()
            self.server = s
        return await s.info()

    async def server_stop(self) -> dict:
        async with self.lock:
            await self.drop_server()
        return {}

    async def drop_server(self) -> None:
        s, self.server = self.server, None
        kernels, self.kernels = [*self.kernels.values(), *self.starting.values()], {}
        if s is None:
            return
        # Our own server ends its kernels itself; elsewhere we end what we started.
        remote = not isinstance(s, LocalServer)
        s.closing = True
        await asyncio.gather(*(k.shutdown(end_session=remote) for k in kernels), return_exceptions=True)
        await s.stop()

    async def watch(self, s: LocalServer) -> None:
        assert s.proc is not None
        await s.proc.wait()
        if s.closing or self.server is not s:
            return
        s.closing = True
        self.server = None
        kernels, self.kernels = [*self.kernels.values(), *self.starting.values()], {}
        await asyncio.gather(*(k.shutdown(end_session=False) for k in kernels), return_exceptions=True)
        shutil.rmtree(s.dir, ignore_errors=True)
        emit({"event": "server", "state": "stopped", "error": "The Jupyter server stopped unexpectedly.\n" + "\n".join(s.log[-8:])})

    async def monitor(self) -> None:
        """Notice kernels that are gone although their connection is still open.

        Some kernels don't announce their end, and servers can be set up to
        remove idle kernels.
        """
        while True:
            await asyncio.sleep(5)
            server = self.server
            kernels = [k for k in self.kernels.values() if k.ws is not None and not k.restarting]
            if server is None or not kernels:
                continue
            try:
                alive = {k.get("id") for k in await server.api("GET", "/api/kernels", timeout=10) or []}
            except RpcError:
                continue  # an unreachable server shows on the connections
            for k in kernels:
                if k.kernel_id not in alive and self.kernels.get(k.key) is k:
                    k.ended()

    async def start(self, key: str, kernel: str | None) -> dict:
        if self.server is None:
            raise RpcError("The Jupyter server is not running", "NO_SERVER")
        k = self.starting[key] = Kernel(self.server, key)
        try:
            return await self.launch(k, kernel)
        finally:
            if self.starting.get(key) is k:
                del self.starting[key]

    async def launch(self, k: Kernel, kernel: str | None) -> dict:
        server, key = k.server, k.key
        old = self.kernels.pop(key, None)
        if old is not None:
            await old.shutdown()
        specs = await server.kernelspecs()
        names = [s["name"] for s in specs["kernelspecs"]]
        if not names:
            raise RpcError("The Jupyter server has no kernels installed.", "NO_KERNELSPEC")
        name = kernel if kernel in names else ("python3" if "python3" in names else specs["default"])
        if isinstance(server, LocalServer) and name == "python3":
            code, out = await run_quiet(server.python, "-c", "import ipykernel")
            if code != 0:
                if "No module named" in out and "ipykernel" in out:
                    raise RpcError(f"ipykernel is not installed for {server.python}", "NO_IPYKERNEL")
                raise RpcError(f"Cannot run {server.python}: {out.strip()[-400:]}", "PYTHON_ERROR")
        info = await k.start(name)
        self.kernels[key] = k
        info["display_name"] = next((s["display_name"] for s in specs["kernelspecs"] if s["name"] == info["kernel"]), info["kernel"])
        return info

    async def sessions(self) -> dict:
        """Everything that runs on the server, including what other clients started."""
        if self.server is None:
            return {"sessions": []}
        ours = {k.kernel_id: k.key for k in self.kernels.values()}
        starting = {self.server.notebook_path(k.key): k.key for k in self.starting.values()}
        sessions = []
        for s in await self.server.api("GET", "/api/sessions", timeout=15) or []:
            kernel = s.get("kernel") or {}
            sessions.append(
                {
                    "id": s.get("id"),
                    "type": s.get("type"),
                    "path": s.get("path"),
                    "name": s.get("name"),
                    "kernel": kernel.get("name"),
                    "state": kernel.get("execution_state"),
                    "connections": kernel.get("connections"),
                    "key": ours.get(kernel.get("id")) or starting.get(s.get("path")),
                }
            )
        return {"sessions": sessions}

    async def end_session(self, session_id: str) -> dict:
        if self.server is None:
            raise RpcError("The Jupyter server is not running", "NO_SERVER")
        await self.server.api("DELETE", f"/api/sessions/{quote(session_id, safe='')}", timeout=20)
        return {}

    async def handle(self, req: dict) -> None:
        rid = req.get("id")
        method = req.get("method")
        p = req.get("params") or {}
        try:
            result: object = {}
            if method == "server_start":
                result = await self.server_start(p["root"], p["python"])
            elif method == "server_connect":
                result = await self.server_connect(p["url"], p.get("token"), p.get("root_dir"))
            elif method == "server_stop":
                result = await self.server_stop()
            elif method == "server_discover":
                own = self.server.proc.pid if isinstance(self.server, LocalServer) and self.server.proc else None
                result = {"servers": running_servers(own)}
            elif method == "server_log":
                result = {"lines": self.server.log if isinstance(self.server, LocalServer) else []}
            elif method == "sessions":
                result = await self.sessions()
            elif method == "end_session":
                result = await self.end_session(p["id"])
            elif method == "start":
                result = await self.start(p["key"], p.get("kernel"))
            elif method == "execute":
                result = {"msg_id": await self.get(p["key"]).execute(p["cell"], p.get("code", ""))}
            elif method == "interrupt":
                await self.get(p["key"]).interrupt()
            elif method == "restart":
                await self.get(p["key"]).restart()
            elif method == "rename":
                k = self.kernels.pop(p["key"], None)
                if k is not None:
                    self.kernels[p["new_key"]] = k
                    await k.rename(p["new_key"])
            elif method == "shutdown":
                k = self.kernels.pop(p["key"], None) or self.starting.get(p["key"])
                if k is not None:
                    await k.shutdown()
            else:
                raise RpcError(f"Unknown method {method}")
            emit({"id": rid, "result": result})
        except RpcError as e:
            emit({"id": rid, "error": str(e), "code": e.code})
        except Exception as e:  # noqa: BLE001
            emit({"id": rid, "error": f"{type(e).__name__}: {e}"})


async def main() -> None:
    host = Host()
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        try:
            loop.add_signal_handler(sig, stop.set)
        except (NotImplementedError, RuntimeError):
            pass

    tasks: set[asyncio.Task] = set()

    async def read_stdin() -> None:
        while True:
            line = await loop.run_in_executor(None, sys.stdin.readline)
            if not line:
                break
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except json.JSONDecodeError:
                continue
            task = asyncio.create_task(host.handle(req))
            tasks.add(task)
            task.add_done_callback(tasks.discard)
        stop.set()

    reader = asyncio.create_task(read_stdin())
    monitor = asyncio.create_task(host.monitor())
    emit({"event": "ready"})
    await stop.wait()
    reader.cancel()
    monitor.cancel()
    await host.server_stop()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    finally:
        os._exit(0)
