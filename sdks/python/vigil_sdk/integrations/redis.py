"""redis-py: one span per command (``Redis.execute_command``) and one per pipeline execution.

Only the command name and its first argument (usually the key) are recorded; values are
replaced by ``?``.
"""

from __future__ import annotations

from typing import Any, Callable, Dict, Optional, Sequence

from . import db
from ._patch import wrap

MAX_ARG = 128
MAX_PLACEHOLDERS = 8
MAX_PIPELINE = 100
_SECRET_COMMANDS = frozenset(["AUTH", "HELLO", "MIGRATE"])


def _text(value: Any) -> str:
    if isinstance(value, (bytes, bytearray, memoryview)):
        text = bytes(value).decode("utf-8", "replace")
    else:
        text = str(value)
    return text if len(text) <= MAX_ARG else text[:MAX_ARG] + "..."


def command_text(args: Sequence[Any]) -> str:
    """``SET user:1 ?`` for ``("SET", "user:1", "...")``."""
    if not args:
        return ""
    name = _text(args[0]).upper()
    parts = [name]
    rest = list(args[1:])
    if rest and name not in _SECRET_COMMANDS:
        parts.append(_text(rest.pop(0)))
    if rest:
        parts.extend("?" for _ in rest[:MAX_PLACEHOLDERS])
        if len(rest) > MAX_PLACEHOLDERS:
            parts.append("...")
    return " ".join(parts)


def _connection(client: Any) -> Dict[str, Any]:
    try:
        kwargs = client.connection_pool.connection_kwargs
    except Exception:
        return {}
    return kwargs if isinstance(kwargs, dict) else {}


def _start(client: Any, operation: str, statement: str, component: str) -> Any:
    if not db.should_trace():
        return None
    try:
        kwargs = _connection(client)
        extra: Dict[str, Any] = {}
        index = kwargs.get("db")
        if isinstance(index, int):
            extra["db.redis.database_index"] = index
        host: Optional[str] = kwargs.get("host")
        port = kwargs.get("port") if host else None
        if not host and kwargs.get("path"):
            host = kwargs.get("path")
        return db.start("redis", statement, None, host, port, component=component, operation=operation, extra=extra)
    except Exception:
        return None


def _pipeline_statement(pipe: Any) -> str:
    try:
        stack = pipe.command_stack
        lines = []
        for item in stack[:MAX_PIPELINE]:
            args = item[0] if isinstance(item, tuple) else getattr(item, "args", ())
            lines.append(command_text(args))
        if len(stack) > MAX_PIPELINE:
            lines.append("...")
        return "\n".join(lines)
    except Exception:
        return ""


def _make_execute_command(orig: Callable[..., Any], component: str) -> Callable[..., Any]:
    def execute_command(self: Any, *args: Any, **options: Any) -> Any:
        span = _start(self, _text(args[0]).upper() if args else "", command_text(args), component) if args else None
        return db.run(span, orig, self, *args, **options)

    return execute_command


def _make_async_execute_command(orig: Callable[..., Any], component: str) -> Callable[..., Any]:
    async def execute_command(self: Any, *args: Any, **options: Any) -> Any:
        span = _start(self, _text(args[0]).upper() if args else "", command_text(args), component) if args else None
        return await db.run_async(span, orig, self, *args, **options)

    return execute_command


def _make_pipeline_execute(orig: Callable[..., Any], component: str) -> Callable[..., Any]:
    def execute(self: Any, *args: Any, **kwargs: Any) -> Any:
        span = _start(self, "PIPELINE", _pipeline_statement(self), component) if getattr(self, "command_stack", None) else None
        if span is not None:
            span.set_attribute("db.redis.pipeline_length", len(self.command_stack))
        return db.run(span, orig, self, *args, **kwargs)

    return execute


def _make_async_pipeline_execute(orig: Callable[..., Any], component: str) -> Callable[..., Any]:
    async def execute(self: Any, *args: Any, **kwargs: Any) -> Any:
        span = _start(self, "PIPELINE", _pipeline_statement(self), component) if getattr(self, "command_stack", None) else None
        if span is not None:
            span.set_attribute("db.redis.pipeline_length", len(self.command_stack))
        return await db.run_async(span, orig, self, *args, **kwargs)

    return execute


def patch(module: Any) -> None:
    wrap(module.Redis, "execute_command", lambda orig: _make_execute_command(orig, "redis"))
    pipeline = getattr(module, "Pipeline", None)
    if pipeline is not None and "execute" in pipeline.__dict__:
        wrap(pipeline, "execute", lambda orig: _make_pipeline_execute(orig, "redis"))


def patch_asyncio(module: Any) -> None:
    wrap(module.Redis, "execute_command", lambda orig: _make_async_execute_command(orig, "redis"))
    pipeline = getattr(module, "Pipeline", None)
    if pipeline is not None and "execute" in pipeline.__dict__:
        wrap(pipeline, "execute", lambda orig: _make_async_pipeline_execute(orig, "redis"))
