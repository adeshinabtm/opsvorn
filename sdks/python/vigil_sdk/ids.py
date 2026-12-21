"""Trace and span id generation (a private RNG, reseeded in forked children)."""

from __future__ import annotations

import os
import random

_rng = random.Random(os.urandom(16))
_TRACE_MAX = (1 << 128) - 1
_SPAN_MAX = (1 << 64) - 1


def new_trace_id() -> int:
    while True:
        v = _rng.getrandbits(128)
        if v:
            return v


def new_span_id() -> int:
    while True:
        v = _rng.getrandbits(64)
        if v:
            return v


def reseed() -> None:
    _rng.seed(os.urandom(16))


def trace_id_hex(v: int) -> str:
    return format(v & _TRACE_MAX, "032x")


def span_id_hex(v: int) -> str:
    return format(v & _SPAN_MAX, "016x")


def random_float() -> float:
    return _rng.random()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=reseed)
