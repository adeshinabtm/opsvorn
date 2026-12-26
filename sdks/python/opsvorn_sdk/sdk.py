"""Process-wide SDK lifecycle: ``init()``, ``flush()`` and ``shutdown()``."""

from __future__ import annotations

import os
import platform
import threading
import time
from typing import Any, List, Optional

from . import _log, context, frames, propagation, trace
from .config import Config, load_config
from .version import __version__

KNOWN_OPTIONS = frozenset(
    (
        "enabled", "endpoint", "ingest_key", "headers", "service", "env", "version", "tags", "hostname",
        "sample_rate", "remote_sampling", "logs_injection", "logs_capture", "logs_level", "runtime_metrics",
        "debug", "startup_logs", "instrumentations", "propagation", "redact", "exception_locals",
        "git_repository_url", "git_commit_sha", "profiling", "debugger", "debugger_redacted_names", "flush_interval", "metrics_interval",
        "export_timeout", "shutdown_timeout", "sampling_poll_interval", "profiling_interval",
        "max_queue_spans", "max_queue_logs", "batch_size", "max_retries", "app_root",
    )
)

_lock = threading.RLock()
_config: Optional[Config] = None
_exporter: Any = None
_vcs: Any = None
_active = False


def init(**options: Any) -> Config:
    """Starts the SDK once per process and returns the resolved configuration.

    Options override the environment (``init()`` > ``OPSVORN_*`` > ``OTEL_*`` > ``DD_*``), e.g.
    ``opsvorn_sdk.init(service="checkout", env="prod", sample_rate=0.5)``. Later calls (including
    the one made by ``opsvorn-run``/``opsvorn_sdk.auto``) return the active configuration unchanged.
    Never raises: on an internal error the SDK disables itself and the app runs as before.
    """
    global _config
    with _lock:
        if _config is not None:
            if options:
                _log.debug("init() was already called; ignoring %s", ", ".join(sorted(options)))
            return _config
        try:
            cfg = load_config(options)
        except Exception:
            cfg = Config()
            cfg.enabled = False
            _log.exception("reading the configuration failed; the SDK is disabled")
        _config = cfg
        _log.configure(cfg.debug)
        unknown = sorted(set(options) - KNOWN_OPTIONS)
        if unknown:
            _log.startup_line("ignoring unknown init() option(s): %s" % ", ".join(unknown))
        if not cfg.enabled:
            _log.debug("OPSVORN_ENABLED=false: every SDK call is a no-op")
            return cfg
        try:
            _start(cfg)
        except Exception:
            _log.exception("starting the SDK failed; telemetry is disabled")
            _stop_quietly()
        return cfg


def _deployed_root(info: Any) -> Optional[str]:
    """A deploy without ``.git`` but with a configured repository usually runs from a copy of the
    checkout (Docker ``WORKDIR``): frame paths are taken relative to the working directory."""
    if not info.repository_url:
        return None
    try:
        return os.getcwd()
    except OSError:
        return None


def _start(cfg: Config) -> None:
    global _exporter, _vcs, _active
    from . import exporter, hooks, logs, metrics, resource, runtime, sampling, vcs
    from . import integrations

    info = vcs.detect(cfg.git_repository_url, cfg.git_commit_sha)
    _vcs = info
    sampler = sampling.Sampler(cfg.effective_sample_rate, cfg.service, cfg.remote_sampling, cfg.sampling_poll_interval, cfg.env)
    exp = exporter.Exporter(cfg, resource.build(cfg, info), sampler)
    _exporter = exp
    exporter.install(exp)
    propagation.configure(cfg.propagation)
    frames.configure(cfg.redact, cfg.exception_locals, cfg.app_root or info.root or _deployed_root(info))
    context.patch_threads()
    trace.configure(sampler, exp.add_span)
    exp.on_fork.append(trace.after_fork_in_child)
    exp.on_fork.append(frames.reset_after_fork)
    registry = metrics.enable()
    exp.collectors.append(registry.collect)
    exp.on_fork.append(registry.after_fork)
    if cfg.runtime_metrics:
        collector = runtime.enable()
        exp.collectors.append(collector.collect)
        exp.on_fork.append(collector.after_fork)
    logs.install(cfg, exp.add_log)
    hooks.install()
    integrations.install(cfg)
    _active = True
    exp.start()
    if cfg.profiling:
        from . import profiler

        profiler.start(cfg, exp)
    if cfg.debugger:
        from . import debugger

        debugger.start(cfg, exp)
    if cfg.startup_logs:
        _log.startup_line(startup_summary(cfg))
    _log.debug("configuration: %r", cfg.as_dict())
    _log.debug("source code: %r", info)


def startup_summary(cfg: Config) -> str:
    """The single line printed at startup (``OPSVORN_STARTUP_LOGS=false`` hides it)."""
    parts: List[str] = [
        "opsvorn-sdk %s (%s %s)" % (__version__, platform.python_implementation(), platform.python_version()),
        "service=%s" % cfg.service,
    ]
    if cfg.env:
        parts.append("env=%s" % cfg.env)
    if cfg.version:
        parts.append("version=%s" % cfg.version)
    parts.append("endpoint=%s" % cfg.endpoint)
    parts.append("ingest_key=%s" % key_status(cfg))
    parts.append("sample_rate=%s" % ("remote/1.0" if cfg.sample_rate is None and cfg.remote_sampling else "%g" % cfg.effective_sample_rate))
    logs = [name for name, on in (("capture", cfg.logs_capture), ("injection", cfg.logs_injection)) if on]
    parts.append("logs=%s" % ("+".join(logs) or "off"))
    parts.append("runtime_metrics=%s" % ("on" if cfg.runtime_metrics else "off"))
    if cfg.profiling:
        parts.append("profiling=on")
    if cfg.debugger:
        parts.append("debugger=on")
    return " ".join(parts)


def _has_auth_header(cfg: Config) -> bool:
    """True when ``OTEL_EXPORTER_OTLP_HEADERS`` carries a header the Opsvorn intake reads the key from."""
    return any(k.lower() in ("authorization", "x-opsvorn-key", "x-api-key", "dd-api-key") for k in (cfg.headers or {}))


def key_status(cfg: Config) -> str:
    if cfg.ingest_key:
        return "set"
    if _has_auth_header(cfg):
        return "set (OTEL_EXPORTER_OTLP_HEADERS)"
    return "MISSING (set OPSVORN_INGEST_KEY)"


def config() -> Optional[Config]:
    """The active configuration (``None`` before ``init()``)."""
    return _config


def is_enabled() -> bool:
    """True once ``init()`` has started the SDK (and until ``shutdown()``)."""
    return _active


def source_info() -> Any:
    """Detected ``vcs.repository.url.full`` / ``vcs.ref.head.revision`` (``VcsInfo`` or ``None``)."""
    return _vcs


def flush(timeout: float = 5.0) -> bool:
    """Sends queued spans, logs and metrics now (blocks up to ``timeout`` seconds).

    Useful before a short-lived process ends without ``atexit`` (``os._exit``, serverless
    handlers). Returns False when the timeout expired or the SDK is not running.
    """
    exp = _exporter
    if exp is None or not _active:
        return False
    try:
        trace.drain_open_groups()
        return bool(exp.flush(timeout, metrics=True))
    except Exception:
        _log.exception("flush failed")
        return False


def shutdown(timeout: Optional[float] = None) -> bool:
    """Flushes everything (within ``timeout``, default 2 s) and stops the SDK.

    Called automatically at exit; call it yourself from a ``SIGTERM`` handler that ends the
    process with ``os._exit()``. Spans created afterwards are no-ops.
    """
    global _active
    with _lock:
        exp = _exporter
        if exp is None or not _active:
            return True
        _active = False
        try:
            from . import hooks, logs, metrics, profiler, runtime

            start = time.monotonic()
            budget = float(exp.config.shutdown_timeout if timeout is None else timeout)
            if exp.config.debugger:
                from . import debugger

                debugger.stop(min(0.5, budget / 4))
            profiler.stop(min(1.0, budget / 2))
            ok = bool(exp.shutdown(max(0.0, budget - (time.monotonic() - start))))
            trace.disable()
            metrics.disable()
            logs.uninstall_capture()
            hooks.uninstall()
            c = runtime.collector()
            if c is not None:
                c.uninstall()
            return ok
        except Exception:
            _log.exception("shutdown failed")
            return False


def stand_down(reason: str) -> None:
    """Stops the SDK in a process that only supervises the one serving requests (a development
    server's reloader), so the service's runtime charts show only the processes doing the work.

    What it queued is still sent, in the background so the server starts without waiting, but no
    more runtime metrics. Called by the integrations; a no-op when the SDK is not running.
    """
    with _lock:
        exp = _exporter
        if exp is None or not _active:
            return
        from . import runtime

        c = runtime.collector()
        if c is not None and c.collect in exp.collectors:
            exp.collectors.remove(c.collect)
    _log.debug("%s: the SDK stops in this process (pid %d)", reason, os.getpid())
    threading.Thread(target=shutdown, name="opsvorn-stand-down", daemon=True).start()


def _stop_quietly() -> None:
    global _active
    _active = False
    try:
        trace.disable()
    except Exception:
        pass


def _reset_for_tests() -> None:
    """Forgets the process state so a test can call ``init()`` again (not a public API)."""
    global _config, _exporter, _vcs, _active
    with _lock:
        exp = _exporter
        if exp is not None and _active:
            try:
                shutdown(0.5)
            except Exception:
                pass
        from . import exporter, hooks, integrations, logs, metrics

        trace.disable()
        metrics.disable()
        logs.uninstall_capture()
        logs.uninstall_injection()
        hooks.uninstall()
        integrations.reset_for_tests()
        exporter.uninstall()
        _config = None
        _exporter = None
        _vcs = None
        _active = False
