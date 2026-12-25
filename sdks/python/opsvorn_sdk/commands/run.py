"""``opsvorn-run``: runs a command with the Opsvorn SDK loaded into every Python process it starts.

    opsvorn-run gunicorn app:app
    opsvorn-run python manage.py runserver
    opsvorn-run uvicorn main:app --port 8000

It puts ``opsvorn_sdk/bootstrap`` first on ``PYTHONPATH`` (its ``sitecustomize`` starts the SDK at
interpreter startup, then runs any ``sitecustomize`` the environment already had) and replaces
itself with the command, so signals and exit codes are the command's own.
"""

from __future__ import annotations

import json
import os
import shutil
import sys
from typing import List, Optional, Sequence

USAGE = """usage: opsvorn-run [--info | --check | --version | --help] [--debug] <command> [args...]

Runs <command> with the Opsvorn SDK started in every Python process it launches.

options:
  --info      print the resolved configuration and installed integrations, then exit
  --check     send a test span, log and metric to Opsvorn and report the result
  --debug     log what the SDK does to stderr (same as OPSVORN_DEBUG=true)
  --version   print the SDK version
  -h, --help  show this help

Configuration comes from the environment: OPSVORN_ENDPOINT, OPSVORN_INGEST_KEY, OPSVORN_SERVICE,
OPSVORN_ENV, OPSVORN_VERSION, OPSVORN_SAMPLE_RATE, ... (OTEL_* and DD_* equivalents are honored).
"""


def bootstrap_dir() -> str:
    return os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bootstrap")


def child_environment(environ: Optional[dict] = None) -> dict:
    env = dict(os.environ if environ is None else environ)
    boot = bootstrap_dir()
    parts = [p for p in env.get("PYTHONPATH", "").split(os.pathsep) if p and os.path.abspath(p) != boot]
    env["PYTHONPATH"] = os.pathsep.join([boot] + parts)
    return env


def own_script_dirs() -> List[str]:
    """Where this installation keeps its commands: the directory of the ``opsvorn-run`` being run and
    of its interpreter (a virtualenv's ``bin/``)."""
    dirs: List[str] = []
    argv0 = sys.argv[0] if sys.argv else ""
    if os.path.basename(argv0).lower().startswith("opsvorn-run"):
        dirs.append(os.path.dirname(os.path.abspath(argv0)))
    if sys.executable:
        dirs.append(os.path.dirname(sys.executable))
    return [d for i, d in enumerate(dirs) if d and d not in dirs[:i]]


def _is_this_python(command: str) -> bool:
    name = command.lower()
    if name.endswith(".exe"):
        name = name[:-4]
    return name in ("python", "python%d" % sys.version_info[0], "python%d.%d" % sys.version_info[:2])


def _on_path(directory: str) -> bool:
    target = os.path.normcase(os.path.realpath(directory))
    entries = os.environ.get("PATH", os.defpath).split(os.pathsep)
    return any(os.path.normcase(os.path.realpath(entry)) == target for entry in entries if entry)


def search_order(command: str) -> List[Optional[str]]:
    """The directories a bare ``command`` is looked up in, in order; ``None`` stands for PATH.

    PATH comes first, then this installation's own commands, so ``/srv/venv/bin/opsvorn-run gunicorn
    app:app`` works from a systemd unit or a Docker ``CMD`` that never activates the virtualenv.
    When ``opsvorn-run`` was started by a path that is not on PATH and no virtualenv is active, its
    own directories come first: ``/opt/venv/bin/opsvorn-run python app.py`` runs the virtualenv's
    ``python``, not the system one PATH would find.
    """
    if os.path.basename(command) != command:
        return [None]
    own = own_script_dirs()
    if own and not os.environ.get("VIRTUAL_ENV") and not _on_path(own[0]):
        return own + [None]
    return [None] + own


def resolve(command: str) -> Optional[List[str]]:
    """The argv prefix for ``command``: the first match along :func:`search_order`.

    ``python`` (or this version's ``python3``/``python3.X``) missing from this installation's own
    directories runs with this interpreter instead of one found later on PATH, and a script path
    runs with this interpreter.
    """
    this_python = os.path.basename(command) == command and _is_this_python(command) and bool(sys.executable)
    for i, directory in enumerate(search_order(command)):
        if directory is None and i > 0 and this_python:
            return [sys.executable]
        found = shutil.which(command, path=directory)
        if found is not None:
            return [found]
    if this_python:
        return [sys.executable]
    if command.endswith(".py") and os.path.isfile(command):
        return [sys.executable, command]
    return None


def _print_info() -> int:
    from .. import integrations, vcs
    from ..config import load_config
    from ..version import __version__

    cfg = load_config({})
    rows = []
    for name, module, _impl, _fn, dists, _min in integrations.TABLE:
        rows.append(
            {
                "integration": name,
                "module": module,
                "installed": (integrations._dist_version(dists) if dists else "stdlib") or "no",
                "enabled": cfg.instrumentation_enabled(name),
            }
        )
    info = vcs.detect(cfg.git_repository_url, cfg.git_commit_sha)
    config = cfg.as_dict()
    if not cfg.service_explicit:
        config["service"] = None  # each process derives it from its own command line
    out = {
        "sdk_version": __version__,
        "python": sys.version.split()[0],
        "executable": sys.executable,
        "bootstrap": bootstrap_dir(),
        "config": config,
        "source_code": {"repository_url": getattr(info, "repository_url", None), "commit_sha": getattr(info, "commit_sha", None)},
        "integrations": rows,
    }
    print(json.dumps(out, indent=2, default=str))
    return 0


def _check() -> int:
    """Starts the SDK in this process, sends one of each signal and waits for the export."""
    import logging
    import time

    if "OPSVORN_STARTUP_LOGS" not in os.environ:
        os.environ.setdefault("OPSVORN_STARTUP_LOGS", "false")
    import opsvorn_sdk
    from .. import exporter as exporter_module
    from .. import sdk
    from ..config import load_config

    cfg = opsvorn_sdk.init() if load_config({}).service_explicit else opsvorn_sdk.init(service="opsvorn-check")
    if not cfg.enabled:
        print("opsvorn-run --check: the SDK is disabled (OPSVORN_ENABLED=false)", file=sys.stderr)
        return 1
    print("endpoint:    %s" % cfg.endpoint)
    print("service:     %s" % cfg.service)
    print("ingest key:  %s" % sdk.key_status(cfg))
    log = logging.getLogger("opsvorn.check")
    log.propagate = False  # shipped by the capture, not printed by the app's handlers
    log.addHandler(logging.NullHandler())
    with opsvorn_sdk.tracer.start_as_current_span("opsvorn-run.check", attributes={"opsvorn.check": True}):
        log.warning("opsvorn-run --check test log")
        opsvorn_sdk.metrics.increment("opsvorn.check", tags=["source:opsvorn-run"])
    started = time.monotonic()
    opsvorn_sdk.flush(cfg.export_timeout + 5)
    exp = exporter_module.current()
    status = getattr(exp, "last_status", None)
    error = getattr(exp, "last_error", None)
    failures = exp.totals.get("errors", 0) if exp is not None else 1
    opsvorn_sdk.shutdown(1.0)
    elapsed = (time.monotonic() - started) * 1000
    if status is not None and 200 <= status < 300 and not failures:
        print("result:      OK, telemetry accepted in %.0f ms" % elapsed)
        return 0
    sys.stdout.flush()
    print("result:      FAILED (%s)" % (error or "no response"), file=sys.stderr)
    return 1


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    while args and args[0].startswith("-"):
        flag = args.pop(0)
        if flag in ("-h", "--help"):
            print(USAGE, end="")
            return 0
        if flag == "--version":
            from ..version import __version__

            print("opsvorn-sdk %s" % __version__)
            return 0
        if flag == "--info":
            return _print_info()
        if flag == "--check":
            return _check()
        if flag in ("-d", "--debug"):
            os.environ["OPSVORN_DEBUG"] = "true"
            continue
        if flag == "--":
            break
        print("opsvorn-run: unknown option %s\n\n%s" % (flag, USAGE), file=sys.stderr, end="")
        return 2
    if not args:
        print(USAGE, file=sys.stderr, end="")
        return 2
    prefix = resolve(args[0])
    if prefix is None:
        searched = ""
        if os.path.basename(args[0]) == args[0]:
            searched = " (searched %s)" % ", ".join(d or "PATH" for d in search_order(args[0]))
        print("opsvorn-run: command not found: %s%s" % (args[0], searched), file=sys.stderr)
        return 127
    command = prefix + args[1:]
    env = child_environment()
    if os.name == "nt":  # no exec on Windows: run it and pass the exit code through
        import subprocess

        return subprocess.call(command, env=env)
    try:
        os.execve(command[0], command, env)
    except OSError as exc:
        print("opsvorn-run: cannot run %s: %s" % (args[0], exc), file=sys.stderr)
        return 126
    return 0  # pragma: no cover


if __name__ == "__main__":
    sys.exit(main())
