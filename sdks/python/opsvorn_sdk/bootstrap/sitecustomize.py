# Loaded at interpreter startup when opsvorn-run put this directory first on PYTHONPATH.
#
# Starts the Opsvorn SDK, then runs the sitecustomize module the environment had before (if any).
# Kept free of newer syntax: child processes may run an older interpreter, which must start
# normally (without the SDK) instead of failing in sitecustomize.
import os
import sys


def _opsvorn_debug():
    return os.environ.get("OPSVORN_DEBUG", "").strip().lower() in ("1", "true", "yes", "on")


def _opsvorn_start():
    if sys.version_info < (3, 9):
        return
    try:
        try:
            import opsvorn_sdk  # noqa: F401
        except ImportError:
            # opsvorn-run belongs to another environment: load only the opsvorn_sdk package from it.
            import importlib.util

            package_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
            spec = importlib.util.spec_from_file_location(
                "opsvorn_sdk", os.path.join(package_dir, "__init__.py"), submodule_search_locations=[package_dir]
            )
            module = importlib.util.module_from_spec(spec)
            sys.modules["opsvorn_sdk"] = module
            try:
                spec.loader.exec_module(module)
            except BaseException:
                sys.modules.pop("opsvorn_sdk", None)
                raise
        from opsvorn_sdk import sdk

        sdk.init()
    except Exception:
        if _opsvorn_debug():
            import traceback

            sys.stderr.write("opsvorn_sdk: the SDK could not start in this process:\n")
            traceback.print_exc()


def _opsvorn_chain():
    """Imports the next ``sitecustomize`` on sys.path (the one this module shadows)."""
    here = os.path.dirname(os.path.abspath(__file__))
    path = [p for p in sys.path if os.path.abspath(p or os.curdir) != here]
    try:
        if sys.version_info < (3, 5):
            _opsvorn_chain_legacy(path)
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
        if _opsvorn_debug() or os.environ.get("PYTHONVERBOSE"):
            traceback.print_exc()
        else:
            exc = sys.exc_info()[1]
            sys.stderr.write("%s: %s\n" % (type(exc).__name__, exc))


def _opsvorn_chain_legacy(path):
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


def _opsvorn_hook_again():
    # That sitecustomize may have replaced the exception hook, as Ubuntu's does.
    hooks = sys.modules.get("opsvorn_sdk.hooks")
    if hooks is not None:
        hooks.move_to_front()


_opsvorn_start()
_opsvorn_chain()
_opsvorn_hook_again()
