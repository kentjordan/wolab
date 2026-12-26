#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10,<3.15"
# dependencies = ["claude-agent-sdk>=0.2.200"]
# ///
"""wolab <-> Claude Code bridge, built on the Claude Code Python SDK
(``claude-agent-sdk``).

The IDE runs this script in the project directory with ``uv run --script``. It
owns one ``ClaudeSDKClient`` session and speaks JSON lines:

stdin (IDE -> bridge)
    {"type": "user", "id": "<uuid>", "context": "...", "text": "...", "pictures": [{"path": "...", "source": "..."}, ...]}
    {"type": "withdraw", "id": "<uuid>", "request_id": "..."}    (a message Claude has not taken up yet)
    {"type": "permission_response", "id": "...", "behavior": "allow"|"deny",
     "always": bool|"session", "updated_input": {...}, "message": "..."}
    {"type": "interrupt", "request_id": "..."}
    {"type": "set_permission_mode", "mode": "...", "request_id": "..."}
    {"type": "set_model", "model": "..."|null, "request_id": "..."}
    {"type": "set_effort", "effort": "...", "request_id": "..."}

stdout (bridge -> IDE)
    {"type": "ready", "models": [...], ...}
    SDK messages, serialized as {"type": "assistant"|"user"|"system"|"result"|
    "stream_event"|...}
    {"type": "command_lifecycle", "command_uuid": "...", "state": "queued"|"started"|...}
        what became of a message; sent during a turn it starts with Claude's
        next step, or as a turn of its own
    {"type": "permission_request", "id": "...", "tool_name": ..., "input": ...}
    {"type": "permission_withdrawn", "id": "..."}    (Claude Code went on without an answer)
    {"type": "control_result", "request_id": "...", "ok": bool, ...}
    {"type": "bridge_error", "message": "..."}

Options arrive as JSON in the AN_BRIDGE_OPTIONS environment variable.

``claude_bridge.py auth status|login|logout`` does the signing in and out
instead; see "Signing in" below.
"""

from __future__ import annotations

import asyncio
import base64
import codecs
import dataclasses
import importlib.util
import json
import os
import re
import shutil
import sys
import traceback
import uuid
import warnings
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Annotated, Any


def emit(obj: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, default=_json_default, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _json_default(o: Any) -> Any:
    if dataclasses.is_dataclass(o) and not isinstance(o, type):
        return dataclasses.asdict(o)
    return str(o)


async def stdin_lines() -> asyncio.StreamReader:
    reader = asyncio.StreamReader(limit=64 * 1024 * 1024)
    await asyncio.get_running_loop().connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    return reader


# ---------------------------------------------------------------------------
# Signing in
#
# Runs Claude Code's own ``claude auth`` commands. The user signs in on
# Anthropic's page in their browser, and Claude Code keeps the credentials;
# they never pass through here.
#
# stdout  {"type": "auth_status", "signed_in": bool, "method": "...", ...}
#         {"type": "auth_page", "url": "..."}      the page the user signs in on
#         {"type": "auth_notice", "text": "..."}   e.g. a pasted code was wrong
#         {"type": "auth_result", "ok": bool, "message": "..."}
# stdin   {"type": "auth_code", "code": "..."}     the code shown by that page
# ---------------------------------------------------------------------------


def claude_cli() -> str:
    """The CLI that sessions run on: the one in the SDK, else ``claude`` on PATH."""
    sdk = importlib.util.find_spec("claude_agent_sdk")
    if sdk is not None and sdk.origin:
        bundled = Path(sdk.origin).parent / "_bundled" / ("claude.exe" if os.name == "nt" else "claude")
        if bundled.is_file():
            return str(bundled)
    cli = shutil.which("claude")
    if not cli:
        raise RuntimeError("Claude Code was not found.")
    return cli


async def run_cli(*args: str, timeout: float) -> tuple[int, str, str]:
    proc = await asyncio.create_subprocess_exec(
        claude_cli(), *args, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        raise RuntimeError("Claude Code did not answer in time.") from None
    return proc.returncode or 0, out.decode(errors="replace").strip(), err.decode(errors="replace").strip()


async def auth_status() -> None:
    _, out, err = await run_cli("auth", "status", "--json", timeout=30)
    try:
        status = json.loads(out)
    except json.JSONDecodeError:
        raise RuntimeError(err or out or "Claude Code did not say whether you are signed in.") from None
    emit(
        {
            "type": "auth_status",
            "signed_in": bool(status.get("loggedIn")),
            "method": status.get("authMethod"),
            "provider": status.get("apiProvider"),
            "key_source": status.get("apiKeySource"),
            "email": status.get("email"),
            "organization": status.get("orgName"),
            "plan": status.get("subscriptionType"),
        }
    )


async def auth_login(method: str) -> bool:
    proc = await asyncio.create_subprocess_exec(
        claude_cli(),
        "auth",
        "login",
        f"--{method}",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    assert proc.stdin and proc.stdout and proc.stderr
    said: list[str] = []

    async def read_page() -> None:
        # Not line by line: the prompt for the code has no line break.
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        text, found = "", False
        while chunk := await proc.stdout.read(4096):
            text += decoder.decode(chunk)
            if not found and (page := re.search(r"https://\S+(?=\s)", text)):
                found = True
                emit({"type": "auth_page", "url": page.group()})

    async def read_notices() -> None:
        async for line in proc.stderr:
            if text := line.decode(errors="replace").strip():
                said.append(text)
                emit({"type": "auth_notice", "text": text})

    async def pass_codes_on() -> None:
        reader = await stdin_lines()
        while line := await reader.readline():
            try:
                cmd = json.loads(line)
            except json.JSONDecodeError:
                continue
            if cmd.get("type") == "auth_code" and proc.returncode is None:
                proc.stdin.write(("".join(str(cmd.get("code") or "").split()) + "\n").encode())
        if proc.returncode is None:
            proc.terminate()  # The user cancelled, or the IDE is gone.

    codes = asyncio.create_task(pass_codes_on())
    await asyncio.gather(read_page(), read_notices())
    ok = await proc.wait() == 0
    codes.cancel()
    emit({"type": "auth_result", "ok": ok, "message": None if ok else (said[-1] if said else "The sign-in was not completed.")})
    return ok


async def auth(args: list[str]) -> None:
    action = args[0] if args else "status"
    if action == "login":
        method = args[1] if len(args) > 1 else "claudeai"
        if method not in ("claudeai", "console"):
            raise RuntimeError(f"Unknown way to sign in: {method}")
        if not await auth_login(method):
            return
    elif action == "logout":
        code, out, err = await run_cli("auth", "logout", timeout=60)
        emit({"type": "auth_result", "ok": code == 0, "message": None if code == 0 else (err or out or "Signing out failed.")})
    elif action != "status":
        raise RuntimeError(f"Unknown command: {action}")
    await auth_status()


if __name__ == "__main__" and sys.argv[1:2] == ["auth"]:
    # Ahead of the SDK's import, which takes longer than checking the status.
    try:
        asyncio.run(auth(sys.argv[2:]))
    except KeyboardInterrupt:
        pass
    except Exception as exc:
        emit({"type": "bridge_error", "fatal": True, "message": str(exc)})
        sys.exit(1)
    sys.exit(0)

try:
    import claude_agent_sdk
    from claude_agent_sdk import (
        AssistantMessage,
        CanUseToolShadowedWarning,
        ClaudeAgentOptions,
        ClaudeSDKClient,
        PermissionResultAllow,
        PermissionResultDeny,
        ProcessError,
        ResultMessage,
        StreamEvent,
        SystemMessage,
        TextBlock,
        ThinkingBlock,
        ToolPermissionContext,
        ToolResultBlock,
        ToolUseBlock,
        UserMessage,
        create_sdk_mcp_server,
        tool,
    )
    from claude_agent_sdk._internal.message_parser import parse_message
except ImportError as exc:  # pragma: no cover - reported to the IDE
    emit({"type": "bridge_error", "fatal": True, "message": f"The Claude Code Python SDK (claude-agent-sdk) is not installed: {exc}"})
    sys.exit(3)


def block_to_dict(block: Any) -> dict[str, Any]:
    if isinstance(block, TextBlock):
        return {"type": "text", "text": block.text}
    if isinstance(block, ThinkingBlock):
        return {"type": "thinking", "thinking": block.thinking}
    if isinstance(block, ToolUseBlock):
        return {"type": "tool_use", "id": block.id, "name": block.name, "input": block.input}
    if isinstance(block, ToolResultBlock):
        return {
            "type": "tool_result",
            "tool_use_id": block.tool_use_id,
            "content": block.content,
            "is_error": block.is_error,
        }
    data = dataclasses.asdict(block) if dataclasses.is_dataclass(block) else {"value": str(block)}
    data["type"] = type(block).__name__
    return data


def message_to_dict(msg: Any) -> dict[str, Any]:
    if isinstance(msg, StreamEvent):
        return {
            "type": "stream_event",
            "event": msg.event,
            "parent_tool_use_id": msg.parent_tool_use_id,
            "session_id": msg.session_id,
        }
    if isinstance(msg, AssistantMessage):
        return {
            "type": "assistant",
            "message": {
                "id": msg.message_id,
                "model": msg.model,
                "content": [block_to_dict(b) for b in msg.content],
            },
            "parent_tool_use_id": msg.parent_tool_use_id,
            "session_id": msg.session_id,
            "error": msg.error,
        }
    if isinstance(msg, UserMessage):
        content = msg.content if isinstance(msg.content, str) else [block_to_dict(b) for b in msg.content]
        return {
            "type": "user",
            "message": {"role": "user", "content": content},
            "parent_tool_use_id": msg.parent_tool_use_id,
        }
    if isinstance(msg, SystemMessage):
        data = dict(msg.data or {})
        data["type"] = "system"
        data["subtype"] = msg.subtype
        return data
    if isinstance(msg, ResultMessage):
        data = dataclasses.asdict(msg)
        data["type"] = "result"
        return data
    data = dataclasses.asdict(msg) if dataclasses.is_dataclass(msg) else {"value": str(msg)}
    data.setdefault("type", type(msg).__name__)
    return data


def suggestion_to_dict(s: Any) -> dict[str, Any]:
    try:
        return s.to_dict()
    except Exception:  # an update type this UI cannot show; keep it opaque
        return {"type": getattr(s, "type", "unknown")}


# Commands that "all edits" allows as well, in the folders Claude works in. "mv" and "sed" are not among them.
FILE_COMMAND = re.compile(r"(mkdir|touch|cp|rm|rmdir)\s")


def worth_offering(suggestions: list[Any], project: Path) -> list[Any]:
    """Claude Code's suggestions without those that add nothing: for ``touch a.txt``
    it suggests this one command, the project's own folder and all edits."""
    all_edits = any(s.type == "setMode" and s.mode == "acceptEdits" for s in suggestions)
    included = all_edits and all(r.tool_name == "Bash" and FILE_COMMAND.match(r.rule_content or "") for s in suggestions for r in s.rules or [])
    kept = []
    for s in suggestions:
        if s.type == "addRules" and included:
            continue
        if s.type == "addDirectories":
            s = dataclasses.replace(s, directories=[d for d in s.directories or [] if not Path(d).resolve().is_relative_to(project)])
        if s.directories != []:
            kept.append(s)
    return kept


def model_to_dict(model: dict[str, Any]) -> dict[str, Any]:
    """A model Claude Code offers, as the IDE's menu shows it."""
    return {
        "id": model.get("value"),
        "name": model.get("displayName"),
        "model": model.get("resolvedModel"),
        "older": bool(model.get("overflow")),
        "efforts": model.get("supportedEffortLevels") or [],
    }


PICTURE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}


async def user_message(cmd: dict[str, Any]) -> AsyncIterator[dict[str, Any]]:
    """The user's message as the SDK takes it. A picture's ``source`` is the
    file it was copied from. The text comes last: Claude Code looks for commands
    and mentioned files only there."""
    content: list[dict[str, Any]] = []
    for picture in cmd.get("pictures") or []:
        path = Path(picture["path"])
        source = picture.get("source") or path
        try:
            data = base64.b64encode(path.read_bytes()).decode("ascii")
        except OSError:
            content.append({"type": "text", "text": f"[The picture {source} is no longer there]"})
            continue
        media_type = PICTURE_TYPES.get(path.suffix, "image/png")
        content.append({"type": "image", "source": {"type": "base64", "media_type": media_type, "data": data}})
        content.append({"type": "text", "text": f"[Image source: {source}]"})
    for text in (cmd.get("context"), cmd.get("text")):
        if text:
            content.append({"type": "text", "text": text})
    yield {"type": "user", "uuid": cmd["id"], "message": {"role": "user", "content": content}, "parent_tool_use_id": None}


async def main() -> None:
    cfg: dict[str, Any] = json.loads(os.environ.get("AN_BRIDGE_OPTIONS") or "{}")
    cwd = cfg.get("cwd") or os.getcwd()
    project = Path(cwd).resolve()
    loop = asyncio.get_running_loop()
    pending: dict[str, asyncio.Future[dict[str, Any]]] = {}

    async def can_use_tool(tool_name: str, tool_input: dict[str, Any], ctx: ToolPermissionContext):
        request_id = uuid.uuid4().hex
        suggestions = worth_offering(ctx.suggestions, project)
        future: asyncio.Future[dict[str, Any]] = loop.create_future()
        pending[request_id] = future
        emit(
            {
                "type": "permission_request",
                "id": request_id,
                "tool_name": tool_name,
                "input": tool_input,
                "suggestions": [suggestion_to_dict(s) for s in suggestions],
                "tool_use_id": ctx.tool_use_id,
                "agent_id": ctx.agent_id,
                "title": ctx.title,
                "description": ctx.description,
                "display_name": ctx.display_name,
                "decision_reason": ctx.decision_reason,
                "blocked_path": ctx.blocked_path,
            }
        )
        try:
            response = await future
        except asyncio.CancelledError:
            emit({"type": "permission_withdrawn", "id": request_id})
            raise
        finally:
            pending.pop(request_id, None)
        if response.get("behavior") == "allow":
            always = response.get("always")
            updates = suggestions if always else []
            if always == "session":  # Claude Code often suggests to keep them in the project's settings
                updates = [dataclasses.replace(update, destination="session") for update in updates]
            return PermissionResultAllow(
                updated_input=response.get("updated_input") or tool_input,
                updated_permissions=updates or None,
            )
        return PermissionResultDeny(
            message=response.get("message") or "The user denied this action.",
            interrupt=bool(response.get("interrupt")),
        )

    def on_cli_stderr(line: str) -> None:
        sys.stderr.write(line.rstrip("\n") + "\n")
        sys.stderr.flush()

    # In-process IDE tools: actions Claude can take in the user's IDE window.
    ide_waiters: dict[str, asyncio.Future[dict[str, Any]]] = {}

    async def ide_action(action: str, timeout: float = 30, **params: Any) -> dict[str, Any]:
        action_id = uuid.uuid4().hex
        future: asyncio.Future[dict[str, Any]] = loop.create_future()
        ide_waiters[action_id] = future
        emit({"type": "ide_action", "id": action_id, "action": action, "params": params})
        try:
            result = await asyncio.wait_for(future, timeout=timeout)
        except asyncio.TimeoutError:
            result = {"ok": False, "message": "The IDE did not respond."}
        finally:
            ide_waiters.pop(action_id, None)
        return {"ok": bool(result.get("ok")), "message": result.get("message") or ("Done." if result.get("ok") else "Failed.")}

    def tool_result(res: dict[str, Any]) -> dict[str, Any]:
        return {"content": [{"type": "text", "text": res["message"]}], "is_error": not res["ok"]}

    # In-process IDE tools. The server is named "ade": Claude Code reserves
    # "ide" for its own editor integration and filters that server's tools.
    @tool(
        "open_visualization",
        "Open a chart from a notebook cell's output (marimo .py or Jupyter .ipynb) in a dedicated, resizable visualization window inside the IDE. "
        "The window stays live: when the cell re-runs, the chart refreshes. Use when the user wants to see a chart larger, "
        "pop it out, present it, or open it in its own window.",
        {
            "notebook": Annotated[str, "Notebook path, relative to the project root (or absolute)."],
            "cell": Annotated[str, "Cell id (from <ide_context> or notebook_state), or a distinctive snippet of the cell's code. Empty: the last cell with a chart."],
            "title": Annotated[str, "Optional window title."],
        },
    )
    async def open_visualization(args: dict[str, Any]) -> dict[str, Any]:
        return tool_result(await ide_action("open_visualization", timeout=120, notebook=args.get("notebook", ""), cell=args.get("cell", ""), title=args.get("title", "")))

    @tool(
        "open_file",
        "Open a project file in the IDE editor (optionally revealing a 1-based line) so the user can see it.",
        {
            "path": Annotated[str, "File path, relative to the project root (or absolute)."],
            "line": Annotated[int, "1-based line to reveal; 0 for none."],
        },
    )
    async def open_file(args: dict[str, Any]) -> dict[str, Any]:
        return tool_result(await ide_action("open_file", path=args.get("path", ""), line=int(args.get("line") or 0)))

    @tool(
        "notebook_state",
        "Read the live state of a notebook open in the IDE (marimo .py or Jupyter .ipynb): every cell's id, status "
        "(idle/stale/edited/running/error), errors, outputs and, for marimo, the names it defines and kernel variables. "
        "Waits for running cells to finish first. Use it to inspect a notebook before changing it and to verify your edits afterwards.",
        {"notebook": Annotated[str, "Notebook path, relative to the project root (or absolute)."]},
    )
    async def notebook_state(args: dict[str, Any]) -> dict[str, Any]:
        return tool_result(await ide_action("notebook_state", timeout=150, notebook=args.get("notebook", "")))

    @tool(
        "run_cells",
        "Run cells of a notebook (Jupyter .ipynb or marimo .py) in its live kernel inside the IDE, where the user watches them, "
        "and return their outputs and errors. Use it after editing a Jupyter notebook. marimo runs edited cells and those that "
        "depend on them by itself when the file is saved; there, use it only to run cells whose code did not change. "
        "With `restart` it restarts the kernel first, e.g. after a package was upgraded.",
        {
            "type": "object",
            "properties": {
                "notebook": {"type": "string", "description": "Notebook path, relative to the project root (or absolute)."},
                "cells": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": 'Ids of the cells to run (from the notebook file or notebook_state), 1-based cell numbers, or ["all"]. They run in the order of the notebook.',
                },
                "restart": {"type": "boolean", "description": 'Restart the kernel first. Its variables are lost, so run "all" cells then. Default: false.'},
                "timeout_seconds": {"type": "integer", "description": "Seconds to wait for the cells. Default: 300."},
            },
            "required": ["notebook", "cells"],
        },
    )
    async def run_cells(args: dict[str, Any]) -> dict[str, Any]:
        wait_s = int(args.get("timeout_seconds") or 300)
        return tool_result(
            await ide_action(
                "run_cells",
                timeout=wait_s + 90,
                notebook=args.get("notebook", ""),
                cells=args.get("cells") or ["all"],
                restart=bool(args.get("restart")),
                timeout_seconds=wait_s,
            )
        )

    @tool(
        "arrange_cells",
        "Move cells of a notebook (Jupyter .ipynb or marimo .py) to another place, or clear outputs of a Jupyter notebook. "
        "Moved cells keep their outputs, so use it instead of deleting a cell and inserting it again.",
        {
            "type": "object",
            "properties": {
                "notebook": {"type": "string", "description": "Notebook path, relative to the project root (or absolute)."},
                "action": {"type": "string", "enum": ["move", "clear_outputs"]},
                "cells": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": 'Ids of the cells (from the notebook file or notebook_state) or 1-based cell numbers; to clear outputs also ["all"].',
                },
                "before": {"type": "string", "description": 'For "move": the id or number of the cell they go in front of, or "end".'},
            },
            "required": ["notebook", "action", "cells"],
        },
    )
    async def arrange_cells(args: dict[str, Any]) -> dict[str, Any]:
        return tool_result(
            await ide_action(
                "arrange_cells",
                timeout=90,
                notebook=args.get("notebook", ""),
                arrange=args.get("action", ""),
                cells=args.get("cells") or [],
                before=args.get("before") or "",
            )
        )

    ade_server = create_sdk_mcp_server(name="ade", version="1.0.0", tools=[open_visualization, open_file, notebook_state, run_cells, arrange_cells])

    system_prompt: dict[str, Any] = {"type": "preset", "preset": "claude_code"}
    if cfg.get("append_system_prompt"):
        system_prompt["append"] = cfg["append_system_prompt"]

    mode = cfg.get("permission_mode")
    options = ClaudeAgentOptions(
        cwd=cwd,
        model=cfg.get("model") or None,
        effort=cfg.get("effort") or None,
        permission_mode=mode if mode and mode != "default" else None,
        resume=cfg.get("resume") or None,
        system_prompt=system_prompt,  # type: ignore[arg-type]
        include_partial_messages=True,
        can_use_tool=can_use_tool,
        stderr=on_cli_stderr,
        extra_args={
            # Lets the user switch to "bypassPermissions" later; never the default.
            "allow-dangerously-skip-permissions": None,
            # Without this, recent models think without saying what. (The option
            # `thinking` would also turn thinking on where the user has turned it off.)
            "thinking-display": "summarized",
        },
        cli_path=cfg.get("cli_path") or None,
        # The SDK gives up on the session at a message over 1 MB. An edit of a
        # notebook reports the whole file, with all its charts.
        max_buffer_size=1 << 30,
        # Claude Code normally loads the descriptions of such tools only when it searches
        # for them. These are few and used often, so that would only cost a step each time.
        mcp_servers={"ade": {**ade_server, "alwaysLoad": True}},  # type: ignore[dict-item]
        # By default only the IDE's tools are loaded: the user's own MCP servers
        # and account connectors add startup time and context. Opt in via settings.
        strict_mcp_config=not cfg.get("use_user_mcp"),
        # These IDE tools only show things or read notebook state; no prompt needed
        # (the SDK warns that it then never asks).
        # run_cells executes code, so it asks like Bash does (unless the mode allows),
        # and arrange_cells asks like an edit does.
        allowed_tools=["mcp__ade__open_visualization", "mcp__ade__open_file", "mcp__ade__notebook_state"],
    )

    warnings.simplefilter("ignore", CanUseToolShadowedWarning)
    client = ClaudeSDKClient(options=options)
    try:
        await client.connect()
    except Exception as exc:
        emit({"type": "bridge_error", "fatal": True, "message": f"Could not start Claude Code: {exc}"})
        return

    emit(
        {
            "type": "ready",
            "sdk_version": getattr(claude_agent_sdk, "__version__", None),
            "python": sys.version.split()[0],
            "models": [model_to_dict(m) for m in (await client.get_server_info() or {}).get("models") or []],
        }
    )

    # The SDK's own object behind the client: only there are the frames about
    # queued messages, which the client leaves out, and the requests about them.
    session = client._query
    assert session is not None

    async def pump() -> None:
        try:
            async for frame in session.receive_messages():
                if frame.get("type") == "command_lifecycle":
                    emit(frame)
                elif message := parse_message(frame):
                    emit(message_to_dict(message))
        except Exception as exc:
            why = f" unexpectedly (exit code {exc.exit_code})." if isinstance(exc, ProcessError) else f": {exc}"
            emit({"type": "bridge_error", "fatal": True, "message": f"Claude Code stopped{why}"})

    def reply(cmd: dict[str, Any], ok: bool, **extra: Any) -> None:
        if cmd.get("request_id"):
            emit({"type": "control_result", "request_id": cmd["request_id"], "ok": ok, **extra})

    async def run_control(cmd: dict[str, Any]) -> None:
        kind = cmd.get("type")
        try:
            if kind == "interrupt":
                # Settle open permission prompts so their callbacks return.
                for fut in list(pending.values()):
                    if not fut.done():
                        fut.set_result({"behavior": "deny", "message": "Interrupted by the user.", "interrupt": True})
                await client.interrupt()
                reply(cmd, True)
            elif kind == "set_permission_mode":
                result = await client.set_permission_mode(cmd.get("mode") or "default")
                reply(cmd, True, value=result)
            elif kind == "set_model":
                await client.set_model(cmd.get("model") or None)
                reply(cmd, True)
            elif kind == "set_effort":
                await session._send_control_request({"subtype": "apply_flag_settings", "settings": {"effortLevel": cmd.get("effort")}})
                reply(cmd, True)
            elif kind == "withdraw":
                result = await session._send_control_request({"subtype": "cancel_async_message", "message_uuid": cmd["id"]})
                reply(cmd, True, value=bool(result.get("cancelled")))
            else:
                reply(cmd, False, error=f"Unknown command: {kind}")
        except Exception as exc:
            reply(cmd, False, error=str(exc))

    background: set[asyncio.Task[None]] = set()

    async def take_commands() -> None:
        reader = await stdin_lines()
        while line := await reader.readline():
            try:
                cmd = json.loads(line)
            except json.JSONDecodeError:
                continue
            kind = cmd.get("type")
            if kind == "user":
                try:
                    await client.query(user_message(cmd))
                except Exception as exc:
                    emit({"type": "bridge_error", "message": f"Could not send the message: {exc}"})
            elif kind == "ide_action_result":
                waiter = ide_waiters.get(cmd.get("id", ""))
                if waiter is not None and not waiter.done():
                    waiter.set_result(cmd)
            elif kind == "permission_response":
                fut = pending.get(cmd.get("id", ""))
                if fut is not None and not fut.done():
                    fut.set_result(cmd)
            else:
                task = asyncio.create_task(run_control(cmd))
                background.add(task)
                task.add_done_callback(background.discard)

    # Until the IDE closes stdin, or Claude Code ends or can't be understood any
    # more. Then it must not go on working unseen.
    tasks = [asyncio.create_task(pump()), asyncio.create_task(take_commands())]
    finished, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    for task in tasks:
        task.cancel()
    try:
        await client.disconnect()
    except Exception:
        pass
    for task in finished:
        task.result()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
    except Exception:
        emit({"type": "bridge_error", "fatal": True, "message": traceback.format_exc()})
        sys.exit(1)
