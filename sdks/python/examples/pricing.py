"""Pricing service: standard library only (wsgiref, sqlite3, logging).

Run it with the Opsvorn SDK (from ``sdks/python``):

    OPSVORN_SERVICE=pricing OPSVORN_INGEST_KEY=... python -m opsvorn_sdk python examples/pricing.py

Endpoints:
    GET /price/<sku>?qty=<n>[&coupon=<code>]   quote for one cart line
    GET /reports/inventory                     slow report (several queries, one of them heavy)
    GET /health

Pricing zero units with a bulk coupon fails with ``ZeroDivisionError`` on purpose, so the error,
its stack and its local variables show up in Opsvorn.
"""

import json
import logging
import os
import sqlite3
import sys
import threading
import time
from dataclasses import dataclass
from socketserver import ThreadingMixIn
from urllib.parse import parse_qs
from wsgiref.simple_server import WSGIRequestHandler, WSGIServer, make_server

try:
    from opsvorn_sdk import set_route
except ImportError:  # running without the SDK

    def set_route(route, view=None):
        pass


log = logging.getLogger("pricing")

PRODUCTS = [
    ("KB-01", "Mechanical keyboard", 12900, 40),
    ("MS-02", "Wireless mouse", 4900, 120),
    ("MN-27", "27-inch monitor", 32900, 8),
    ("CB-10", "USB-C cable", 1500, 600),
    ("HD-05", "Headphones", 8900, 0),
]
COUPONS = [
    ("WELCOME5", "percent", 5, 1),
    ("BULK2000", "bulk", 2000, 0),
    ("SPRING10", "percent", 10, 2),
]

_db_lock = threading.Lock()
db = sqlite3.connect(":memory:", check_same_thread=False)
db.executescript(
    """
    create table products (sku text primary key, name text, unit_cents integer, stock integer);
    create table coupons (code text primary key, kind text, amount integer, min_qty integer);
    """
)
db.executemany("insert into products values (?, ?, ?, ?)", PRODUCTS)
db.executemany("insert into coupons values (?, ?, ?, ?)", COUPONS)


@dataclass
class Quote:
    sku: str
    name: str
    qty: int
    unit_cents: int
    discount_cents: int = 0

    @property
    def total_cents(self) -> int:
        return self.unit_cents * self.qty - self.discount_cents


class NotFound(Exception):
    pass


def query(sql, params=()):
    with _db_lock:
        return db.execute(sql, params).fetchall()


def apply_coupon(quote, coupon, customer):
    kind, amount, min_qty = coupon["kind"], coupon["amount"], coupon["min_qty"]
    if quote.qty < min_qty:
        log.warning("coupon %s needs %d units, cart has %d", coupon["code"], min_qty, quote.qty)
        return quote
    if kind == "percent":
        quote.discount_cents = quote.unit_cents * quote.qty * amount // 100
    elif kind == "bulk":
        # A bulk coupon spreads a fixed amount over the units (bug: zero units divides by zero).
        per_unit = amount / quote.qty
        quote.discount_cents = min(int(per_unit * quote.qty), quote.unit_cents * quote.qty)
    log.info("coupon %s applied for customer %s: -%d cents", coupon["code"], customer["id"], quote.discount_cents)
    return quote


def price(sku, qty, coupon_code, customer):
    rows = query("select sku, name, unit_cents, stock from products where sku = ?", (sku,))
    if not rows:
        raise NotFound(sku)
    _, name, unit_cents, stock = rows[0]
    if stock < qty:
        log.warning("low stock for %s: %d requested, %d left", sku, qty, stock)
    quote = Quote(sku=sku, name=name, qty=qty, unit_cents=unit_cents)
    if coupon_code:
        found = query("select code, kind, amount, min_qty from coupons where code = ?", (coupon_code,))
        if found:
            coupon = dict(zip(("code", "kind", "amount", "min_qty"), found[0]))
            quote = apply_coupon(quote, coupon, customer)
        else:
            log.info("unknown coupon %s", coupon_code)
    return quote


def price_view(environ, sku):
    params = parse_qs(environ.get("QUERY_STRING", ""))
    qty = int(params.get("qty", ["1"])[0])
    coupon_code = params.get("coupon", [None])[0]
    session_token = environ.get("HTTP_X_SESSION_TOKEN", "sess_9f2c41d07a")
    customer = {"id": environ.get("HTTP_X_CUSTOMER_ID", "c_1042"), "tier": "gold", "card_last4": "4242"}
    quote = price(sku, qty, coupon_code, customer)
    log.info("quoted %s x%d for %s: %d cents", sku, qty, customer["id"], quote.total_cents)
    return 200, {
        "sku": quote.sku,
        "name": quote.name,
        "qty": quote.qty,
        "unit_cents": quote.unit_cents,
        "discount_cents": quote.discount_cents,
        "total_cents": quote.total_cents,
    }


def inventory_view(environ):
    started = time.monotonic()
    products = query("select sku, name, stock from products order by sku")
    time.sleep(0.25)  # pretend to call the warehouse system
    # A deliberately heavy query, so the report shows one long database span.
    scanned = query(
        "with recursive n(x) as (select 1 union all select x + 1 from n where x < 400000) "
        "select count(*) from n"
    )[0][0]
    out_of_stock = [sku for sku, _, stock in products if stock == 0]
    for sku in out_of_stock:
        log.warning("%s is out of stock", sku)
    time.sleep(0.15)
    took = (time.monotonic() - started) * 1000
    log.info("inventory report: %d products, %d rows scanned in %.0f ms", len(products), scanned, took)
    return 200, {"products": len(products), "out_of_stock": out_of_stock, "scanned": scanned}


def app(environ, start_response):
    path = environ.get("PATH_INFO", "/")
    try:
        if path.startswith("/price/"):
            set_route("/price/{sku}", price_view)
            status, body = price_view(environ, path[len("/price/"):])
        elif path == "/reports/inventory":
            set_route("/reports/inventory", inventory_view)
            status, body = inventory_view(environ)
        elif path == "/health":
            status, body = 200, {"ok": True}
        else:
            status, body = 404, {"error": "not found"}
    except NotFound as exc:
        status, body = 404, {"error": "unknown sku %s" % exc}
    reason = {200: "OK", 404: "Not Found"}[status]
    data = json.dumps(body).encode()
    start_response("%d %s" % (status, reason), [("Content-Type", "application/json"), ("Content-Length", str(len(data)))])
    return [data]


class Server(ThreadingMixIn, WSGIServer):
    daemon_threads = True


class Handler(WSGIRequestHandler):
    def log_message(self, format, *args):  # access log through logging, not stderr
        log.debug("%s %s", self.address_string(), format % args)


def main():
    logging.basicConfig(
        level=logging.INFO,
        stream=sys.stdout,
        format="%(asctime)s %(levelname)s %(name)s [trace_id=%(trace_id)s span_id=%(span_id)s] %(message)s"
        if "opsvorn_sdk" in sys.modules
        else "%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    port = int(os.environ.get("PORT", "14109"))
    server = make_server(os.environ.get("HOST", "127.0.0.1"), port, app, server_class=Server, handler_class=Handler)
    print("pricing listening on http://%s:%d" % server.server_address[:2], flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
