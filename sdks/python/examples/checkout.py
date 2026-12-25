"""Checkout service: prices every cart line through the pricing service (``urllib``).

It runs as a Flask app when Flask is installed, otherwise as a plain WSGI app (standard library
only); set ``CHECKOUT_FRAMEWORK=wsgi`` or ``flask`` to choose. Run it with the Opsvorn SDK (from
``sdks/python``):

    OPSVORN_SERVICE=checkout OPSVORN_INGEST_KEY=... python -m opsvorn_sdk python examples/checkout.py

Endpoints:
    GET /checkout/<cart>[?coupon=<code>]   carts: c-100, c-200, c-300, c-empty
    GET /reports/inventory                 calls the slow pricing report
    GET /health
"""

import json
import logging
import os
import sys
import urllib.error
import urllib.request
from socketserver import ThreadingMixIn
from wsgiref.simple_server import WSGIRequestHandler, WSGIServer, make_server

try:
    from opsvorn_sdk import set_route
except ImportError:  # running without the SDK

    def set_route(route, view=None):
        pass


log = logging.getLogger("checkout")

PRICING_URL = os.environ.get("PRICING_URL", "http://127.0.0.1:14109").rstrip("/")

CARTS = {
    "c-100": {"customer": "c_1042", "items": [("KB-01", 1), ("MS-02", 2)]},
    "c-200": {"customer": "c_2077", "items": [("MN-27", 2), ("CB-10", 3), ("HD-05", 1)]},
    "c-300": {"customer": "c_3101", "items": [("CB-10", 10)]},
    "c-empty": {"customer": "c_4410", "items": [("CB-10", 0)]},
}


class PricingError(Exception):
    def __init__(self, status, detail):
        super().__init__("pricing answered %d: %s" % (status, detail))
        self.status = status


def call_pricing(path, customer=None):
    request = urllib.request.Request(PRICING_URL + path, headers={"X-Customer-Id": customer or "anonymous"})
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as exc:
        raise PricingError(exc.code, exc.read()[:200].decode("utf-8", "replace"))


def checkout(cart_id, coupon=None):
    cart = CARTS.get(cart_id)
    if cart is None:
        return 404, {"error": "unknown cart %s" % cart_id}
    log.info("checkout %s for %s (%d lines)", cart_id, cart["customer"], len(cart["items"]))
    lines = []
    try:
        for sku, qty in cart["items"]:
            path = "/price/%s?qty=%d" % (sku, qty) + ("&coupon=%s" % coupon if coupon else "")
            lines.append(call_pricing(path, cart["customer"]))
    except PricingError as exc:
        log.error("checkout %s failed: %s", cart_id, exc)
        return 502, {"error": "pricing unavailable", "status": exc.status}
    total = sum(line["total_cents"] for line in lines)
    log.info("checkout %s total %d cents", cart_id, total)
    return 200, {"cart": cart_id, "lines": lines, "total_cents": total}


def inventory_report():
    report = call_pricing("/reports/inventory")
    if report["out_of_stock"]:
        log.warning("out of stock: %s", ", ".join(report["out_of_stock"]))
    return 200, report


# ----------------------------------------------------------------------------- plain WSGI


def wsgi_app(environ, start_response):
    path = environ.get("PATH_INFO", "/")
    query = dict(p.split("=", 1) for p in environ.get("QUERY_STRING", "").split("&") if "=" in p)
    if path.startswith("/checkout/"):
        set_route("/checkout/{cart}", checkout)
        status, body = checkout(path[len("/checkout/"):], query.get("coupon"))
    elif path == "/reports/inventory":
        set_route("/reports/inventory", inventory_report)
        status, body = inventory_report()
    elif path == "/health":
        status, body = 200, {"ok": True}
    else:
        status, body = 404, {"error": "not found"}
    data = json.dumps(body).encode()
    reason = {200: "OK", 404: "Not Found", 502: "Bad Gateway"}[status]
    start_response("%d %s" % (status, reason), [("Content-Type", "application/json"), ("Content-Length", str(len(data)))])
    return [data]


# ----------------------------------------------------------------------------- Flask


def flask_app():
    from flask import Flask, jsonify, request

    app = Flask("checkout")

    @app.get("/checkout/<cart>")
    def checkout_view(cart):
        status, body = checkout(cart, request.args.get("coupon"))
        return jsonify(body), status

    @app.get("/reports/inventory")
    def inventory_view():
        status, body = inventory_report()
        return jsonify(body), status

    @app.get("/health")
    def health():
        return jsonify(ok=True)

    return app


def build_app():
    choice = os.environ.get("CHECKOUT_FRAMEWORK", "auto")
    if choice in ("auto", "flask"):
        try:
            return flask_app(), "flask"
        except ImportError:
            if choice == "flask":
                raise
    return wsgi_app, "wsgi"


class Server(ThreadingMixIn, WSGIServer):
    daemon_threads = True


class Handler(WSGIRequestHandler):
    def log_message(self, format, *args):
        log.debug("%s %s", self.address_string(), format % args)


def main():
    logging.basicConfig(
        level=logging.INFO,
        stream=sys.stdout,
        format="%(asctime)s %(levelname)s %(name)s [trace_id=%(trace_id)s span_id=%(span_id)s] %(message)s"
        if "opsvorn_sdk" in sys.modules
        else "%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    app, framework = build_app()
    port = int(os.environ.get("PORT", "14009"))
    server = make_server(os.environ.get("HOST", "127.0.0.1"), port, app, server_class=Server, handler_class=Handler)
    print("checkout (%s) listening on http://%s:%d" % ((framework,) + server.server_address[:2]), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
