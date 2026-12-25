"""Server hooks: the outermost layer creates the request span for any framework it serves.

* wsgiref: ``BaseHandler.run`` (``wsgiref.simple_server`` and friends)
* gunicorn: ``Worker.load_wsgi`` (sync, gthread, gevent and eventlet workers) and the access log
* uvicorn: ``Config.load`` (also used by ``uvicorn.workers.UvicornWorker`` under gunicorn)
* multiprocessing: exporters in forked/spawned worker processes
* reloaders (Django's ``runserver``, Werkzeug's ``use_reloader``, ``uvicorn --reload``): the parent
  only restarts the server process when files change, so the SDK stops there
"""

from __future__ import annotations

from typing import Any, Callable

from . import web
from ._patch import wrap


def _make_wsgiref_run(orig: Callable[..., Any]) -> Callable[..., Any]:
    def run(self: Any, application: Any) -> Any:
        if not isinstance(application, web.OpsvornMiddleware):
            application = web.OpsvornMiddleware(application, "wsgi")
        return orig(self, application)

    return run


def patch_wsgiref(module: Any) -> None:
    wrap(module.BaseHandler, "run", _make_wsgiref_run)


def _make_load_wsgi(orig: Callable[..., Any]) -> Callable[..., Any]:
    def load_wsgi(self: Any, *args: Any, **kwargs: Any) -> Any:
        result = orig(self, *args, **kwargs)
        try:
            app = getattr(self, "wsgi", None)
            asgi_worker = type(self).__module__.startswith("uvicorn")
            if app is not None and not asgi_worker and not isinstance(app, web.OpsvornMiddleware) and not web.is_asgi_app(app):
                self.wsgi = web.OpsvornMiddleware(app, "wsgi")
        except Exception:
            pass
        return result

    return load_wsgi


def _make_access(orig: Callable[..., Any]) -> Callable[..., Any]:
    def access(self: Any, resp: Any, req: Any, environ: Any, *args: Any, **kwargs: Any) -> Any:
        return web.call_in_request(environ, orig, self, resp, req, environ, *args, **kwargs)

    return access


def patch_gunicorn(module: Any) -> None:
    wrap(module.Worker, "load_wsgi", _make_load_wsgi)
    try:
        from gunicorn import glogging

        wrap(glogging.Logger, "access", _make_access)  # the access log line joins the request's trace
    except Exception:
        pass


def _make_config_load(orig: Callable[..., Any]) -> Callable[..., Any]:
    def load(self: Any, *args: Any, **kwargs: Any) -> Any:
        result = orig(self, *args, **kwargs)
        try:
            app = getattr(self, "loaded_app", None)
            if app is not None and not isinstance(app, web.OpsvornASGIMiddleware):
                self.loaded_app = web.OpsvornASGIMiddleware(app, "asgi")
        except Exception:
            pass
        return result

    return load


def patch_uvicorn(module: Any) -> None:
    wrap(module.Config, "load", _make_config_load)


def patch_multiprocessing(module: Any) -> None:
    from .. import exporter

    exporter.register_multiprocessing()


def _make_supervisor(orig: Callable[..., Any]) -> Callable[..., Any]:
    def supervise(*args: Any, **kwargs: Any) -> Any:
        try:
            from .. import sdk

            sdk.stand_down("this process only restarts the development server when files change")
        except Exception:
            pass
        return orig(*args, **kwargs)

    return supervise


def patch_django_reloader(module: Any) -> None:
    wrap(module, "restart_with_reloader", _make_supervisor)


def patch_werkzeug_reloader(module: Any) -> None:
    wrap(module.ReloaderLoop, "restart_with_reloader", _make_supervisor)


def patch_uvicorn_reloader(module: Any) -> None:
    wrap(module.BaseReload, "run", _make_supervisor)
