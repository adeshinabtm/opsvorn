"""``python -m vigil_sdk ...`` is the same as ``vigil-run ...``."""

from __future__ import annotations

import sys

from .commands.run import main

if __name__ == "__main__":
    sys.exit(main())
