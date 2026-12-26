"""Configuration: ``init()`` arguments > ``OPSVORN_*`` > ``OTEL_*`` > ``DD_*`` > defaults."""

from __future__ import annotations

import logging
import os
import re
import socket
import sys
from typing import Any, Dict, List, Mapping, Optional, Set, Tuple
from urllib.parse import unquote

from . import _log

DEFAULT_ENDPOINT = "http://localhost:3000"
DEFAULT_REDACT = r"pass|secret|token|key|auth|cookie|session|credit|card|ssn|cvv"
DEFAULT_PROPAGATION = ("tracecontext", "datadog")

_TRUE = {"1", "true", "yes", "on", "y", "t"}
_FALSE = {"0", "false", "no", "off", "n", "f"}
_RESERVED_TAGS = {"service", "env", "version", "git.repository_url", "git.commit.sha"}
_GENERIC_MODULES = {"wsgi", "asgi", "app", "application", "main", "server", "src", "api", "web", "__main__"}
_LAUNCHERS = {
    "gunicorn", "uvicorn", "hypercorn", "daphne", "waitress-serve", "granian", "celery", "flask",
    "uwsgi", "rq", "dramatiq", "huey_consumer", "fastapi",
}
# ``module`` or ``package.module:attr`` (``create_app()`` factories included); never ``0.0.0.0:8000``.
_APP_ARG = re.compile(r"^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*(?::[A-Za-z_][\w.]*(?:\(.*\))?)?$")
# Launcher options whose value is the app (celery, flask) or something else that looks like a module.
_APP_OPTIONS = {"-A", "--app"}
_VALUE_OPTIONS = {
    "-b", "--bind", "-w", "--workers", "-k", "--worker-class", "-c", "--config", "-t", "--timeout",
    "--threads", "--host", "--port", "--uds", "--fd", "--chdir", "--pythonpath", "--app-dir", "-n",
    "--name", "-e", "--env", "--env-file", "-u", "--user", "-g", "--group", "-p", "--pid",
    "--log-level", "--log-config", "--log-file", "--access-logfile", "--error-logfile", "--loop",
    "--http", "--ws", "--lifespan", "--interface", "--root-path", "--worker-connections",
    "--max-requests", "--max-requests-jitter", "--graceful-timeout", "--keep-alive", "--backlog",
    "--forwarded-allow-ips", "-l", "--loglevel", "-Q", "--queues", "-P", "--pool", "--concurrency",
}


class Config:
    """Resolved SDK settings. Every field has a safe default."""

    def __init__(self) -> None:
        self.enabled: bool = True
        self.endpoint: str = DEFAULT_ENDPOINT
        self.ingest_key: Optional[str] = None
        self.headers: Dict[str, str] = {}
        self.service: str = "python-app"
        self.service_explicit: bool = False
        self.env: Optional[str] = None
        self.version: Optional[str] = None
        self.tags: Dict[str, str] = {}
        self.hostname: str = ""
        self.sample_rate: Optional[float] = None
        self.remote_sampling: bool = True
        self.logs_injection: bool = True
        self.logs_capture: bool = True
        self.logs_level: int = logging.INFO
        self.runtime_metrics: bool = True
        self.debug: bool = False
        self.startup_logs: bool = True
        self.instrumentations_disabled: Set[str] = set()
        self.instrumentations_only: Optional[Set[str]] = None
        self.propagation: List[str] = list(DEFAULT_PROPAGATION)
        self.redact: str = DEFAULT_REDACT
        self.exception_locals: bool = True
        self.git_repository_url: Optional[str] = None
        self.git_commit_sha: Optional[str] = None
        self.profiling: bool = False
        self.debugger: bool = False
        self.debugger_redacted_names: List[str] = []
        self.flush_interval: float = 5.0
        self.metrics_interval: float = 10.0
        self.export_timeout: float = 10.0
        self.shutdown_timeout: float = 2.0
        self.max_queue_spans: int = 2048
        self.max_queue_logs: int = 2048
        self.batch_size: int = 512
        self.max_retries: int = 3
        self.sampling_poll_interval: float = 60.0
        self.profiling_interval: float = 60.0
        self.app_root: Optional[str] = None

    @property
    def effective_sample_rate(self) -> float:
        return 1.0 if self.sample_rate is None else self.sample_rate

    def instrumentation_enabled(self, name: str) -> bool:
        if name in self.instrumentations_disabled:
            return False
        if self.instrumentations_only is not None:
            return name in self.instrumentations_only
        return True

    def as_dict(self) -> Dict[str, Any]:
        out = dict(self.__dict__)
        if out.get("ingest_key"):
            out["ingest_key"] = "***"
        if out.get("headers"):
            out["headers"] = {k: "***" for k in out["headers"]}
        for k, v in out.items():
            if isinstance(v, (set, frozenset)):
                out[k] = sorted(v)
        return out


# ------------------------------------------------------------------------------------------ parsing


def parse_bool(value: Any, default: Optional[bool] = None) -> Optional[bool]:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    s = str(value).strip().lower()
    if s in _TRUE:
        return True
    if s in _FALSE:
        return False
    return default


def parse_float(value: Any) -> Optional[float]:
    if value is None or value == "":
        return None
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    if f != f or f in (float("inf"), float("-inf")):
        return None
    return f


def parse_rate(value: Any) -> Optional[float]:
    f = parse_float(value)
    if f is None:
        return None
    return min(1.0, max(0.0, f))


def parse_tags(raw: Optional[str]) -> Dict[str, str]:
    """Parses ``k:v,k2:v2`` (commas or spaces, Datadog style); keys without a value are skipped."""
    out: Dict[str, str] = {}
    if not raw:
        return out
    for part in re.split(r"[,\s]+", raw.strip()):
        if not part:
            continue
        sep = ":" if ":" in part else ("=" if "=" in part else None)
        if sep is None:
            continue
        k, v = part.split(sep, 1)
        k, v = k.strip(), v.strip()
        if k and v:
            out[k] = v
    return out


def parse_kv(raw: Optional[str]) -> Dict[str, str]:
    """Parses W3C-baggage-like ``k=v,k2=v2`` lists (``OTEL_RESOURCE_ATTRIBUTES``, headers)."""
    out: Dict[str, str] = {}
    if not raw:
        return out
    for part in raw.split(","):
        if "=" not in part:
            continue
        k, v = part.split("=", 1)
        k, v = unquote(k.strip()), unquote(v.strip())
        if k:
            out[k] = v
    return out


def parse_level(value: Any, default: int = logging.INFO) -> int:
    if value is None or value == "":
        return default
    s = str(value).strip()
    if s.isdigit():
        return int(s)
    level = logging.getLevelName(s.upper())
    if isinstance(level, int):
        return level
    if s.lower() == "warn":
        return logging.WARNING
    return default


def parse_propagation(raw: Optional[str]) -> Optional[List[str]]:
    if raw is None or not raw.strip():
        return None
    out: List[str] = []
    for part in raw.split(","):
        p = part.strip().lower().replace("_", " ")
        if p in ("tracecontext", "w3c", "traceparent"):
            name = "tracecontext"
        elif p == "datadog":
            name = "datadog"
        elif p in ("b3", "b3single", "b3 single header", "b3single header"):
            name = "b3"
        elif p in ("b3multi", "b3 multi"):
            name = "b3multi"
        elif p == "none":
            return []
        else:
            continue
        if name not in out:
            out.append(name)
    return out


def parse_instrumentations(raw: Optional[str]) -> Tuple[Set[str], Optional[Set[str]]]:
    disabled: Set[str] = set()
    only: Optional[Set[str]] = None
    if not raw:
        return disabled, only
    for part in raw.split(","):
        p = part.strip().lower()
        if not p or p == "all":
            continue
        if p.startswith("-"):
            disabled.add(p[1:].strip())
        else:
            only = (only or set()) | {p.lstrip("+")}
    return disabled, only


def sampler_rate(sampler: Optional[str], arg: Optional[str]) -> Optional[float]:
    """Maps ``OTEL_TRACES_SAMPLER``/``_ARG`` to a rate (Opsvorn always samples parent-based)."""
    if not sampler:
        return None
    s = sampler.strip().lower()
    if s in ("always_on", "parentbased_always_on"):
        return 1.0
    if s in ("always_off", "parentbased_always_off"):
        return 0.0
    if s in ("traceidratio", "parentbased_traceidratio"):
        r = parse_rate(arg)
        return 1.0 if r is None else r
    return None


def normalize_endpoint(url: str) -> str:
    url = url.strip().rstrip("/")
    for suffix in ("/v1/traces", "/v1/logs", "/v1/metrics"):
        if url.endswith(suffix):
            url = url[: -len(suffix)]
            break
    if "://" not in url:
        url = "http://" + url
    return url


def default_service(argv: Optional[List[str]] = None) -> str:
    """Infers a service name from the command line (``app.py`` -> ``app``, ``gunicorn shop.wsgi`` -> ``shop``)."""
    args = list(sys.argv if argv is None else argv)
    if args and args[0] == "-m":
        # Inside sitecustomize (opsvorn-run) runpy has not resolved the module path yet.
        args = _module_args(getattr(sys, "orig_argv", None) if argv is None else None)
    if not args or not args[0] or args[0] in ("-c", "-", "-m"):
        return "python-app"
    prog = os.path.basename(args[0])
    stem = prog[:-3] if prog.endswith(".py") else prog
    if stem in _LAUNCHERS or stem.startswith("gunicorn") or stem.startswith("uvicorn"):
        app = _launcher_app(args[1:], bare_module=stem.startswith(("gunicorn", "hypercorn")))
        if app:
            parts = [p for p in app.split(":", 1)[0].split(".") if p]
            specific = [p for p in parts if p not in _GENERIC_MODULES]
            if specific:
                return _clean_service(specific[0])
            cwd = os.path.basename(os.getcwd())
            if cwd and cwd not in _GENERIC_MODULES:
                return _clean_service(cwd)
            if parts:
                return _clean_service(parts[0])
        return _clean_service(stem)
    if stem in ("manage", "__main__", "main", "app", "wsgi", "asgi", "run", "server"):
        parent = os.path.basename(os.path.dirname(os.path.abspath(args[0])))
        if stem == "manage" or stem == "__main__":
            return _clean_service(parent or stem)
    return _clean_service(stem)


def _launcher_app(args: List[str], bare_module: bool) -> Optional[str]:
    """The app argument of a server or worker command line: ``-A proj``, ``--app=proj``, the first
    ``module:attr`` that is not an option's value, else (gunicorn and hypercorn, which default the
    attribute) the first bare module."""
    bare: Optional[str] = None
    prev: Optional[str] = None
    for a in args:
        if prev in _APP_OPTIONS:
            return a
        if a.startswith("-"):
            name, eq, value = a.partition("=")
            if eq and name in _APP_OPTIONS:
                return value
            prev = name if not eq else None
            continue
        takes_value = prev in _VALUE_OPTIONS
        prev = None
        if takes_value or not _APP_ARG.match(a):
            continue
        if ":" in a:
            return a
        if bare_module and bare is None:
            bare = a
    return bare


def _module_args(orig: Optional[List[str]]) -> List[str]:
    """``python -m pkg.mod a b`` -> ``["pkg.mod", "a", "b"]`` (needs ``sys.orig_argv``, 3.10+)."""
    if not orig:
        return []
    for i, a in enumerate(orig[1:], 1):
        if a == "-m" and i + 1 < len(orig):
            return [orig[i + 1]] + list(orig[i + 2 :])
        if a.startswith("-m") and len(a) > 2:
            return [a[2:]] + list(orig[i + 1 :])
    return []


def _clean_service(name: str) -> str:
    name = re.sub(r"[^A-Za-z0-9_.\-]+", "-", name).strip("-.") or "python-app"
    return name[:100]


def _first(*values: Optional[str]) -> Optional[str]:
    for v in values:
        if v is not None and str(v).strip() != "":
            return str(v).strip()
    return None


def with_former_names(environ: Mapping[str, str]) -> Dict[str, str]:
    """The ``OPSVORN_*`` variables were called ``VIGIL_*`` before; the old names still work."""
    former = {"OPSVORN_" + k[len("VIGIL_"):]: v for k, v in environ.items() if k.startswith("VIGIL_")}
    return {**former, **environ}


def load_config(overrides: Optional[Mapping[str, Any]] = None, environ: Optional[Mapping[str, str]] = None) -> Config:
    """Builds the configuration from ``init()`` overrides and the environment."""
    o: Dict[str, Any] = {k: v for k, v in (overrides or {}).items() if v is not None}
    env: Mapping[str, str] = with_former_names(os.environ if environ is None else environ)
    g = env.get
    c = Config()

    opsvorn_tags = parse_tags(g("OPSVORN_TAGS"))
    dd_tags = parse_tags(g("DD_TAGS"))
    otel_res = parse_kv(g("OTEL_RESOURCE_ATTRIBUTES"))
    init_tags: Dict[str, str] = {}
    raw_tags = o.get("tags")
    if isinstance(raw_tags, Mapping):
        init_tags = {str(k): str(v) for k, v in raw_tags.items() if v is not None}
    elif isinstance(raw_tags, (list, tuple)):
        init_tags = parse_tags(",".join(str(t) for t in raw_tags))
    elif isinstance(raw_tags, str):
        init_tags = parse_tags(raw_tags)

    otel_disabled = parse_bool(g("OTEL_SDK_DISABLED"))
    c.enabled = bool(_pick_bool(o.get("enabled"), g("OPSVORN_ENABLED"), None if otel_disabled is None else (not otel_disabled), g("DD_TRACE_ENABLED"), default=True))
    c.debug = bool(_pick_bool(o.get("debug"), g("OPSVORN_DEBUG"), "true" if (g("OTEL_LOG_LEVEL") or "").lower() == "debug" else None, g("DD_TRACE_DEBUG"), default=False))

    endpoint = _first(o.get("endpoint"), g("OPSVORN_ENDPOINT"), g("OTEL_EXPORTER_OTLP_ENDPOINT"))
    c.endpoint = normalize_endpoint(endpoint) if endpoint else DEFAULT_ENDPOINT
    c.headers = parse_kv(g("OTEL_EXPORTER_OTLP_HEADERS"))
    extra_headers = o.get("headers")
    if isinstance(extra_headers, Mapping):
        c.headers.update({str(k): str(v) for k, v in extra_headers.items()})
    c.ingest_key = _first(o.get("ingest_key"), g("OPSVORN_INGEST_KEY"))

    service = _first(o.get("service"), g("OPSVORN_SERVICE"), opsvorn_tags.get("service"), g("OTEL_SERVICE_NAME"), otel_res.get("service.name"), g("DD_SERVICE"), dd_tags.get("service"))
    c.service_explicit = service is not None
    c.service = service if service else default_service()
    c.env = _first(o.get("env"), g("OPSVORN_ENV"), opsvorn_tags.get("env"), otel_res.get("deployment.environment.name"), otel_res.get("deployment.environment"), g("DD_ENV"), dd_tags.get("env"))
    c.version = _first(o.get("version"), g("OPSVORN_VERSION"), opsvorn_tags.get("version"), otel_res.get("service.version"), g("DD_VERSION"), dd_tags.get("version"))

    tags: Dict[str, str] = {}
    for source in (dd_tags, otel_res, opsvorn_tags, init_tags):
        for k, v in source.items():
            if k in _RESERVED_TAGS or k in ("service.name", "service.version", "deployment.environment", "deployment.environment.name"):
                continue
            tags[k] = v
    c.tags = tags

    c.hostname = _first(o.get("hostname"), g("OPSVORN_HOSTNAME"), otel_res.get("host.name"), g("DD_HOSTNAME")) or _hostname()

    rate_sources = (
        ("init", parse_rate(o.get("sample_rate"))),
        ("OPSVORN_SAMPLE_RATE", parse_rate(g("OPSVORN_SAMPLE_RATE"))),
        ("OTEL_TRACES_SAMPLER", sampler_rate(g("OTEL_TRACES_SAMPLER"), g("OTEL_TRACES_SAMPLER_ARG"))),
        ("DD_TRACE_SAMPLE_RATE", parse_rate(g("DD_TRACE_SAMPLE_RATE"))),
    )
    for _name, rate in rate_sources:
        if rate is not None:
            c.sample_rate = rate
            break
    c.remote_sampling = bool(_pick_bool(o.get("remote_sampling"), g("OPSVORN_REMOTE_SAMPLING"), default=True))

    c.logs_injection = bool(_pick_bool(o.get("logs_injection"), g("OPSVORN_LOGS_INJECTION"), g("DD_LOGS_INJECTION"), default=True))
    c.logs_capture = bool(_pick_bool(o.get("logs_capture"), g("OPSVORN_LOGS_CAPTURE"), default=True))
    c.logs_level = parse_level(_first(_str(o.get("logs_level")), g("OPSVORN_LOGS_LEVEL")), logging.INFO)
    c.runtime_metrics = bool(_pick_bool(o.get("runtime_metrics"), g("OPSVORN_RUNTIME_METRICS"), g("DD_RUNTIME_METRICS_ENABLED"), default=True))
    c.startup_logs = bool(_pick_bool(o.get("startup_logs"), g("OPSVORN_STARTUP_LOGS"), default=True))

    inst = o.get("instrumentations")
    if isinstance(inst, (list, tuple, set)):
        inst = ",".join(str(i) for i in inst)
    c.instrumentations_disabled, c.instrumentations_only = parse_instrumentations(_first(inst, g("OPSVORN_INSTRUMENTATIONS")))

    prop = o.get("propagation")
    if isinstance(prop, (list, tuple)):
        prop = ",".join(prop)
    for raw in (prop, g("OPSVORN_PROPAGATION"), g("OTEL_PROPAGATORS"), g("DD_TRACE_PROPAGATION_STYLE")):
        styles = parse_propagation(raw)
        if styles is not None:
            c.propagation = styles
            break

    redact = _first(o.get("redact"), g("OPSVORN_REDACT"))
    if redact:
        try:
            re.compile(redact)
            c.redact = redact
        except re.error:
            _log.warn("ignoring invalid OPSVORN_REDACT pattern %r", redact)
    c.exception_locals = bool(_pick_bool(o.get("exception_locals"), g("OPSVORN_EXCEPTION_LOCALS"), default=True))

    c.git_repository_url = _first(o.get("git_repository_url"), g("OPSVORN_GIT_REPOSITORY_URL"), g("DD_GIT_REPOSITORY_URL"), opsvorn_tags.get("git.repository_url"), dd_tags.get("git.repository_url"))
    c.git_commit_sha = _first(o.get("git_commit_sha"), g("OPSVORN_GIT_COMMIT_SHA"), g("DD_GIT_COMMIT_SHA"), opsvorn_tags.get("git.commit.sha"), dd_tags.get("git.commit.sha"))
    c.profiling = bool(_pick_bool(o.get("profiling"), g("OPSVORN_PROFILING"), g("DD_PROFILING_ENABLED"), default=False))
    c.debugger = bool(_pick_bool(o.get("debugger"), g("OPSVORN_DEBUGGER"), g("DD_DYNAMIC_INSTRUMENTATION_ENABLED"), default=False))
    names = o.get("debugger_redacted_names")
    if names is None:
        names = g("OPSVORN_DEBUGGER_REDACTED_NAMES") or g("DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS") or ""
    c.debugger_redacted_names = re.split(r"[,\s]+", names) if isinstance(names, str) else [str(n) for n in names]

    c.flush_interval = _positive(o.get("flush_interval"), g("OPSVORN_FLUSH_INTERVAL"), default=5.0)
    c.metrics_interval = _positive(o.get("metrics_interval"), g("OPSVORN_METRICS_INTERVAL"), default=10.0)
    for key in ("export_timeout", "shutdown_timeout", "sampling_poll_interval", "profiling_interval"):
        if key in o:
            f = parse_float(o[key])
            if f is not None and f > 0:
                setattr(c, key, f)
    for key in ("max_queue_spans", "max_queue_logs", "batch_size", "max_retries"):
        if key in o:
            try:
                setattr(c, key, max(0, int(o[key])))
            except (TypeError, ValueError):
                pass
    c.app_root = _first(_str(o.get("app_root")), g("OPSVORN_APP_ROOT"))
    return c


def _str(v: Any) -> Optional[str]:
    return None if v is None else str(v)


def _pick_bool(*values: Any, default: bool) -> bool:
    for v in values:
        b = parse_bool(v)
        if b is not None:
            return b
    return default


def _positive(*values: Any, default: float) -> float:
    for v in values:
        f = parse_float(v)
        if f is not None and f > 0:
            return f
    return default


def _hostname() -> str:
    try:
        return socket.gethostname() or "localhost"
    except Exception:
        return "localhost"
