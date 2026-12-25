"""OTLP resource attributes shared by every span, log record and metric of the process."""

from __future__ import annotations

import platform
import sys
from typing import Any, Dict, Optional

from .version import __version__


def build(config: Any, vcs: Optional[Any] = None) -> Dict[str, Any]:
    """User tags first, then the shared-contract keys (which always win)."""
    attrs: Dict[str, Any] = {}
    for k, v in (config.tags or {}).items():
        attrs[str(k)] = str(v)
    attrs["service.name"] = config.service
    if config.version:
        attrs["service.version"] = config.version
    if config.env:
        attrs["deployment.environment.name"] = config.env
    if config.hostname:
        attrs["host.name"] = config.hostname
    attrs["telemetry.sdk.name"] = "opsvorn"
    attrs["telemetry.sdk.language"] = "python"
    attrs["telemetry.sdk.version"] = __version__
    attrs["process.runtime.name"] = sys.implementation.name
    attrs["process.runtime.version"] = platform.python_version()
    if vcs is not None:
        if vcs.repository_url:
            attrs["vcs.repository.url.full"] = vcs.repository_url
        if vcs.commit_sha:
            attrs["vcs.ref.head.revision"] = vcs.commit_sha
    return attrs
