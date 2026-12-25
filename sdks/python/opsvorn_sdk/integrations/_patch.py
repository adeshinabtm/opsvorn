"""Monkey-patching helpers shared by the integrations."""

from __future__ import annotations

import functools
from typing import Any, Callable, List, Tuple

_patches: List[Tuple[Any, str, Any]] = []


def wrap(owner: Any, name: str, make: Callable[[Any], Callable[..., Any]]) -> bool:
    """Replaces ``owner.name`` with ``make(original)`` once; returns False when already wrapped."""
    original = owner.__dict__.get(name) if isinstance(owner, type) else getattr(owner, name, None)
    if original is None and isinstance(owner, type):
        original = getattr(owner, name, None)
    if original is None or getattr(original, "_opsvorn_wrapped", False):
        return False
    wrapper = make(original)
    try:
        functools.update_wrapper(wrapper, original)
    except Exception:
        pass
    try:
        wrapper._opsvorn_wrapped = True  # type: ignore[attr-defined]
    except Exception:
        pass
    setattr(owner, name, wrapper)
    _patches.append((owner, name, original))
    return True


def is_wrapped(fn: Any) -> bool:
    return bool(getattr(fn, "_opsvorn_wrapped", False))


def unwrap_all() -> None:
    """Restores every patched attribute (tests only)."""
    while _patches:
        owner, name, original = _patches.pop()
        try:
            setattr(owner, name, original)
        except Exception:
            pass
