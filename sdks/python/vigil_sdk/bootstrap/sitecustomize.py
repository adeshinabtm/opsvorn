# Loaded at interpreter startup when vigil-run put this directory first on PYTHONPATH.
#
# Starts the Vigil SDK, then runs the sitecustomize module the environment had before (if any).
# Kept free of newer syntax: child processes may run an older interpreter, which must start
# normally (without the SDK) instead of failing in sitecustomize.
import os
import sys


def _vigil_debug():
    return os.environ.get("VIGIL_DEBUG", "").strip().lower() in ("1", "true", "yes", "on")


def _vigil_start():
    if sys.version_info < (3, 9):
        return
    try:
        try:
            import vigil_sdk  # noqa: F401
        except ImportError:
            # vigil-run belongs to another environment: load only the vigil_sdk package from it.
            import importlib.util

            package_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
            spec = importlib.util.spec_from_file_location(
                "vigil_sdk", os.path.join(package_dir, "__init__.py"), submodule_search_locations=[package_dir]
            )
            module = importlib.util.module_from_spec(spec)
            sys.modules["vigil_sdk"] = module
            try:
                spec.loader.exec_module(module)
            except BaseException:
                sys.modules.pop("vigil_sdk", None)
                raise
        from vigil_sdk import sdk

        sdk.init()
    except Exception:
        if _vigil_debug():
            import traceback

            sys.stderr.write("vigil_sdk: the SDK could not start in this process:\n")
            traceback.print_exc()


def _vigil_chain():
    """Imports the next ``sitecustomize`` on sys.path (the one this module shadows)."""
    here = os.path.dirname(os.path.abspath(__file__))
    path = [p for p in sys.path if os.path.abspath(p or os.curdir) != here]
    try:
        if sys.version_info < (3, 5):
            _vigil_chain_legacy(path)
            return
        import importlib.machinery
        import importlib.util

        spec = importlib.machinery.PathFinder.find_spec("sitecustomize", path)
        if spec is None or spec.loader is None:
            return
        module = importlib.util.module_from_spec(spec)
        previous = sys.modules.get("sitecustomize")
        sys.modules["sitecustomize"] = module
        try:
            spec.loader.exec_module(module)
        except BaseException:
            if previous is not None:
                sys.modules["sitecustomize"] = previous
            raise
    except Exception:
        # Same behaviour as Python for a failing sitecustomize: report it and keep going.
        import traceback

        sys.stderr.write("Error in sitecustomize; set PYTHONVERBOSE for traceback:\n")
        if _vigil_debug() or os.environ.get("PYTHONVERBOSE"):
            traceback.print_exc()
        else:
            exc = sys.exc_info()[1]
            sys.stderr.write("%s: %s\n" % (type(exc).__name__, exc))


def _vigil_chain_legacy(path):
    import imp

    try:
        found = imp.find_module("sitecustomize", path)
    except ImportError:
        return
    try:
        imp.load_module("sitecustomize", *found)
    finally:
        if found[0] is not None:
            found[0].close()


_vigil_start()
_vigil_chain()
