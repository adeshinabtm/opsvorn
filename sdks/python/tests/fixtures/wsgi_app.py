"""A plain WSGI app, served by gunicorn under opsvorn-run in tests.test_frameworks."""

import logging

log = logging.getLogger("shop")


def app(environ, start_response):
    log.warning("pricing %s", environ["PATH_INFO"])
    body = b"priced"
    start_response("200 OK", [("Content-Type", "text/plain"), ("Content-Length", str(len(body)))])
    return [body]
