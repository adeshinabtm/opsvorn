"""Logs a warning, then dies with an uncaught exception (tests/test_hooks.py)."""

import logging


def charge(order_id):
    attempts = 3
    raise RuntimeError("payment service down for %s" % order_id)


if __name__ == "__main__":
    logging.getLogger("crash").warning("about to crash")
    charge("ord-9")
