"""Internal diagnostics: the ``opsvorn_sdk`` logger and the one-line startup report.

The SDK is silent by default. ``OPSVORN_DEBUG=true`` sends SDK decisions to stderr through the
``opsvorn_sdk`` logger, which never propagates to the application's handlers so the app's own log
output is unchanged.
"""

from __future__ import annotations

import logging
import sys
from typing import Any

logger = logging.getLogger("opsvorn_sdk")
logger.propagate = False
logger.setLevel(logging.CRITICAL + 10)
logger.addHandler(logging.NullHandler())

_handler: logging.Handler | None = None
_debug = False


def configure(debug: bool) -> None:
    """Turns SDK debug logging on or off."""
    global _handler, _debug
    _debug = bool(debug)
    if _debug:
        if _handler is None:
            _handler = logging.StreamHandler(sys.stderr)
            _handler.setFormatter(logging.Formatter("[opsvorn] %(levelname)s %(message)s"))
            logger.addHandler(_handler)
        logger.setLevel(logging.DEBUG)
    else:
        if _handler is not None:
            logger.removeHandler(_handler)
            _handler = None
        logger.setLevel(logging.CRITICAL + 10)


def is_debug() -> bool:
    return _debug


def debug(msg: str, *args: Any) -> None:
    if _debug:
        try:
            logger.debug(msg, *args)
        except Exception:
            pass


def warn(msg: str, *args: Any) -> None:
    """Warnings are shown only in debug mode: the SDK never adds noise to app output."""
    if _debug:
        try:
            logger.warning(msg, *args)
        except Exception:
            pass


def exception(msg: str, *args: Any) -> None:
    if _debug:
        try:
            logger.debug(msg, *args, exc_info=True)
        except Exception:
            pass


def startup_line(text: str) -> None:
    """Writes the single startup line straight to stderr (never through ``logging``)."""
    try:
        stream = sys.stderr or sys.__stderr__
        if stream is not None:
            stream.write("[opsvorn] " + text + "\n")
            stream.flush()
    except Exception:
        pass
