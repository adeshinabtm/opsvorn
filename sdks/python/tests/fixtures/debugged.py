"""A small shop; the debugger's tests put points on the lines that have a mark."""

import functools


class Coupon:
    def __init__(self, code):
        self.code = code
        self.looked_at = 0

    @property
    def discount(self):
        self.looked_at += 1
        return 10


class Order:
    def __init__(self, id, items, coupon=None):
        self.id = id
        self.items = items
        self.coupon = coupon
        self.card_number = "4111 1111 1111 1111"

    def total(self):
        total = 0
        for _, price in self.items:
            total += price  # mark: add
        return total  # mark: total


def checkout(order, user="rita", password="hunter2"):  # mark: def
    """Pays for an order."""
    total = order.total()  # mark: first
    label = functools.partial(  # mark: call
        "{} {}".format,
        order.id,
    )
    # mark: comment
    return label(total)  # mark: return


def twice(n): return n * 2  # mark: twice


@functools.lru_cache(maxsize=None)  # mark: decorator
def square(
    n,
):
    return n * n  # mark: square


def spin(count):
    n = 0
    while n < count:  # mark: while
        n += 1  # mark: spin
    return n


def careful(n):
    try:
        if n > 1:
            return n
        n += 1
    finally:
        n = -1  # mark: finally
    return n


def outer(n):
    def inner(m):  # mark: inner def
        return m + n  # mark: inner
    return inner(n)


def snapshot(n):
    before = locals()
    n += 1
    m = n
    return dict(before), m  # mark: snapshot


def steps(n):
    for i in range(n):
        yield i  # mark: yield


ANSWER = 42  # mark: module

double = lambda n: n + n  # mark: lambda


def interrupt(*_):
    raise TimeoutError("the task took too long")
