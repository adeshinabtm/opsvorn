"""``import opsvorn_sdk.auto`` starts the SDK from the environment (what ``opsvorn-run`` does).

Put it first in the app's entry point when the launcher cannot be used::

    import opsvorn_sdk.auto  # noqa: F401  (must come before the framework imports)
"""

from __future__ import annotations

from .sdk import init

init()
