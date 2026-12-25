"""Reports how it was started, sends a span and exits with the code given as the first argument."""

import builtins
import json
import subprocess
import sys

import opsvorn_sdk  # noqa: F401  (already imported by the bootstrap when run under opsvorn-run)

if __name__ == "__main__":
    with opsvorn_sdk.tracer.start_as_current_span("hello.work") as span:
        span.set_attribute("hello.argv", " ".join(sys.argv[1:]))
    child = subprocess.run([sys.executable, "-c", "import sys; print('opsvorn_sdk.sdk' in sys.modules)"], capture_output=True, text=True)
    cfg = opsvorn_sdk.config()
    report = {
        "enabled": opsvorn_sdk.is_enabled(),
        "service": cfg.service if cfg else None,
        "argv": sys.argv[1:],
        "user_sitecustomize": getattr(builtins, "USER_SITECUSTOMIZE", False),
        "child_has_sdk": child.stdout.strip() == "True",
    }
    print(json.dumps(report))
    sys.exit(int(sys.argv[1]) if len(sys.argv) > 1 else 0)
