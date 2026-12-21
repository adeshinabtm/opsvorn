"""Benchmark service for ``bench.py``: Flask, one SQLite query and one log line per request."""

import logging
import sqlite3
import threading

from flask import Flask, jsonify

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("bench.products")

app = Flask(__name__)
_local = threading.local()


def db() -> sqlite3.Connection:
    conn = getattr(_local, "conn", None)
    if conn is None:
        conn = sqlite3.connect(":memory:")
        conn.execute("CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, price REAL)")
        conn.executemany("INSERT INTO products VALUES (?, ?, ?)", [(i, "product %d" % i, i * 1.5) for i in range(1, 101)])
        _local.conn = conn
    return conn


@app.get("/")
def index():
    return jsonify(ok=True)


@app.get("/products/<int:pk>")
def product(pk: int):
    row = db().execute("SELECT id, name, price FROM products WHERE id = ?", (pk,)).fetchone()
    if row is None:
        return jsonify(error="not found"), 404
    log.info("served product %d", pk)
    return jsonify(id=row[0], name=row[1], price=row[2])
