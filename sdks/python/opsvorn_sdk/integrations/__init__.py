"""Automatic instrumentation: the integration registry and post-import hooks.

Each integration patches one library through ``opsvorn_sdk.integrations.<impl>.<function>(module)``.
It runs once: right after its trigger module finishes executing (a ``sys.meta_path`` finder
wraps that module's loader), or during ``init()`` when the module was imported already.
Libraries older than the supported minimum version are left alone.
"""

from __future__ import annotations

import importlib
import sys
import threading
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from .. import _log

# name, trigger module, implementation module, function, distributions, minimum version
TABLE: Tuple[Tuple[str, str, str, str, Tuple[str, ...], Tuple[int, ...]], ...] = (
    ("http.client", "http.client", "http_client", "patch", (), ()),
    ("urllib3", "urllib3.connectionpool", "urllib3", "patch", ("urllib3",), (1, 25)),
    ("requests", "requests.sessions", "requests", "patch", ("requests",), (2, 20)),
    ("httpx", "httpx", "httpx", "patch", ("httpx",), (0, 18)),
    ("sqlite3", "sqlite3", "sqlite3", "patch", (), ()),
    ("psycopg2", "psycopg2", "psycopg2", "patch", ("psycopg2", "psycopg2-binary"), (2, 8)),
    ("psycopg", "psycopg", "psycopg", "patch", ("psycopg",), (3, 0)),
    ("redis", "redis.client", "redis", "patch", ("redis",), (3, 5)),
    ("redis", "redis.asyncio.client", "redis", "patch_asyncio", ("redis",), (4, 2)),
    ("wsgiref", "wsgiref.handlers", "servers", "patch_wsgiref", (), ()),
    ("gunicorn", "gunicorn.workers.base", "servers", "patch_gunicorn", ("gunicorn",), (19, 0)),
    ("uvicorn", "uvicorn.config", "servers", "patch_uvicorn", ("uvicorn",), (0, 13)),
    ("uvicorn", "uvicorn.supervisors.basereload", "servers", "patch_uvicorn_reloader", ("uvicorn",), (0, 13)),
    ("flask", "flask.app", "flask", "patch", ("flask",), (1, 0)),
    ("flask", "werkzeug._reloader", "servers", "patch_werkzeug_reloader", ("werkzeug",), (0, 15)),
    ("django", "django.core.handlers.base", "django", "patch", ("django",), (2, 2)),
    ("django", "django.utils.autoreload", "servers", "patch_django_reloader", ("django",), (2, 2)),
    ("starlette", "starlette.applications", "starlette", "patch", ("starlette",), (0, 13)),
    ("fastapi", "fastapi.applications", "starlette", "patch_fastapi", ("fastapi",), (0, 60)),
    ("multiprocessing", "multiprocessing.util", "servers", "patch_multiprocessing", (), ()),
)

NAMES: Tuple[str, ...] = tuple(dict.fromkeys(row[0] for row in TABLE))


class Hook:
    __slots__ = ("name", "module", "impl", "function", "dists", "min_version", "state", "version")

    def __init__(self, row: Tuple[str, str, str, str, Tuple[str, ...], Tuple[int, ...]]) -> None:
        self.name, self.module, self.impl, self.function, self.dists, self.min_version = row
        self.state = "waiting"  # waiting | patched | disabled | unsupported | failed
        self.version: Optional[str] = None


_lock = threading.RLock()
_hooks: List[Hook] = []
_watched: Dict[str, List[Any]] = {}  # module name -> Hooks and plain callbacks waiting for it
_finder: Optional["_Finder"] = None
_installed = False


def when_imported(name: str, callback: Callable[[Any], None]) -> None:
    """Runs ``callback(module)`` now if ``name`` is imported, else right after it is imported.

    The SDK uses it for its own stdlib patches so it never imports a module the app does not use.
    """
    with _lock:
        module = sys.modules.get(name)
        if module is None or not _initialized(module):
            _watched.setdefault(name, []).append(callback)
            _install_finder()
            return
    _run_callback(callback, module)


def _run_callback(callback: Callable[[Any], None], module: Any) -> None:
    try:
        callback(module)
    except Exception:
        _log.exception("post-import hook for %s failed", getattr(module, "__name__", module))


def install(config: Any) -> None:
    """Patches already-imported libraries and watches imports for the others (idempotent)."""
    global _installed
    with _lock:
        if _installed:
            return
        _installed = True
        _hooks[:] = [Hook(row) for row in TABLE]
        for hook in _hooks:
            if not config.instrumentation_enabled(hook.name):
                hook.state = "disabled"
                continue
            module = sys.modules.get(hook.module)
            if module is not None and _initialized(module):
                _apply(hook, module)
            else:
                _watched.setdefault(hook.module, []).append(hook)
        if _watched:
            _install_finder()
    disabled = sorted({h.name for h in _hooks if h.state == "disabled"})
    if disabled:
        _log.debug("instrumentation disabled for: %s", ", ".join(disabled))


def _initialized(module: Any) -> bool:
    spec = getattr(module, "__spec__", None)
    return not getattr(spec, "_initializing", False)


def status() -> List[Dict[str, Any]]:
    """Integration states for ``opsvorn-run --info`` and debugging."""
    with _lock:
        hooks = list(_hooks) or [Hook(row) for row in TABLE]
    return [{"name": h.name, "module": h.module, "state": h.state, "version": h.version} for h in hooks]


def patched() -> List[str]:
    return sorted({h.name for h in _hooks if h.state == "patched"})


def _version_tuple(version: str) -> Tuple[int, ...]:
    out: List[int] = []
    for part in version.split("."):
        digits = ""
        for ch in part:
            if not ch.isdigit():
                break
            digits += ch
        if not digits:
            break
        out.append(int(digits))
        if len(digits) != len(part):
            break
    return tuple(out)


def _dist_version(dists: Sequence[str]) -> Optional[str]:
    try:
        from importlib import metadata
    except Exception:  # pragma: no cover
        return None
    for dist in dists:
        try:
            return metadata.version(dist)
        except Exception:
            continue
    return None


def _apply(hook: Hook, module: Any) -> None:
    if hook.state != "waiting":
        return
    try:
        if hook.dists:
            version = _dist_version(hook.dists)
            hook.version = version
            if version is not None and hook.min_version and _version_tuple(version) < hook.min_version:
                hook.state = "unsupported"
                _log.debug("%s %s is older than %s: not instrumented", hook.name, version, ".".join(map(str, hook.min_version)))
                return
        impl = importlib.import_module("opsvorn_sdk.integrations." + hook.impl)
        getattr(impl, hook.function)(module)
        hook.state = "patched"
        _log.debug("instrumented %s (%s%s)", hook.name, hook.module, " " + hook.version if hook.version else "")
    except Exception:
        hook.state = "failed"
        _log.exception("instrumenting %s failed; it is left unpatched", hook.name)


def _on_import(name: str, module: Any) -> None:
    with _lock:
        hooks = _watched.pop(name, None)
        if not _watched:
            _remove_finder()
    for hook in hooks or ():
        if isinstance(hook, Hook):
            _apply(hook, module)
        else:
            _run_callback(hook, module)


# ------------------------------------------------------------------------------- import hooks


class _Loader:
    """Delegates to the real loader, then runs the post-import hooks for the module."""

    def __init__(self, loader: Any, name: str) -> None:
        self._loader = loader
        self._name = name

    def __getattr__(self, attr: str) -> Any:
        return getattr(self._loader, attr)

    def create_module(self, spec: Any) -> Any:
        create = getattr(self._loader, "create_module", None)
        return create(spec) if create is not None else None

    def exec_module(self, module: Any) -> None:
        loader = self._loader
        try:  # the module only ever sees its real loader
            module.__loader__ = loader
            if getattr(module, "__spec__", None) is not None:
                module.__spec__.loader = loader
        except Exception:
            pass
        loader.exec_module(module)
        try:
            _on_import(self._name, sys.modules.get(self._name, module))
        except Exception:
            _log.exception("post-import hook for %s failed", self._name)


class _Finder:
    """``sys.meta_path`` entry that only reacts to the modules an integration waits for."""

    def find_spec(self, fullname: str, path: Any = None, target: Any = None) -> Any:
        if fullname not in _watched:
            return None
        for finder in list(sys.meta_path):
            if finder is self:
                continue
            find = getattr(finder, "find_spec", None)
            if find is None:
                continue
            try:
                spec = find(fullname, path, target)
            except Exception:
                return None
            if spec is None:
                continue
            loader = spec.loader
            if loader is not None and hasattr(loader, "exec_module") and not isinstance(loader, _Loader):
                spec.loader = _Loader(loader, fullname)
            return spec
        return None

    def invalidate_caches(self) -> None:
        pass


def _install_finder() -> None:
    global _finder
    if _finder is None:
        _finder = _Finder()
        sys.meta_path.insert(0, _finder)


def _remove_finder() -> None:
    global _finder
    if _finder is not None:
        try:
            sys.meta_path.remove(_finder)
        except ValueError:
            pass
        _finder = None


def reset_for_tests() -> None:
    """Stops watching imports for integrations (patches stay applied; they are no-ops while
    tracing is off). Callbacks registered with ``when_imported`` keep waiting."""
    global _installed
    with _lock:
        for name in list(_watched):
            pending = [h for h in _watched[name] if not isinstance(h, Hook)]
            if pending:
                _watched[name] = pending
            else:
                del _watched[name]
        if not _watched:
            _remove_finder()
        _installed = False
