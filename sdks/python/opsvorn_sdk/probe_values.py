"""Reads the variables of a running application for the live debugger.

This code runs in the application's own thread, in the middle of one of its lines, so it must not
run anything of the application: no property, ``__repr__``, ``__len__``, ``__eq__`` or
``__getattr__`` of its classes. Fields come from where the interpreter stores them, and methods of
built-in types are taken from the built-in type, never from the value.

The expressions are the lists that the server's parser produces, such as
``["==", ["get", ["var", "order"], "coupon"], ["lit", None]]``.
"""

from __future__ import annotations

import contextvars
import datetime
import enum
import gc
import inspect
import itertools
import json
import re
import sys
import time
import types
from collections import deque
from typing import Any, Callable, Dict, FrozenSet, List, NamedTuple, Optional, Tuple

from . import frames

# What reading a value can raise by itself. Anything else comes from a signal handler that ran in the
# meantime, such as the time limit of a task, and is the application's.
_FAILURES = (AttributeError, TypeError, ValueError, LookupError, ArithmeticError, RuntimeError, ReferenceError)

MISSING: Any = type("Missing", (), {"__slots__": ()})()
REDACTED: Any = type("Redacted", (), {"__slots__": ()})()

MAX_TEXT = 500
MAX_MESSAGE_VALUE = 200
MAX_NAME = 100
MAX_DEPTH = 3
MAX_FIELDS = 60
MAX_ITEMS = 50
MAX_VALUES = 1500
MAX_SECONDS = 0.010
MAX_SEARCHED = 10_000

SECRET_PARTS = re.compile(
    "password|passwd|passphrase|secret|token|apikey|accesskey|privatekey|authorization|credential|cookie"
    "|creditcard|cardnumber|connectionstring|jwt"
)
SECRET_NAMES = frozenset(("pwd", "pass", "auth", "session", "sessionid", "csrf", "xsrf", "cvv", "cvc", "ssn", "pin", "iban"))
_URL_LOGIN = re.compile(r"([A-Za-z][\w+.-]*://[^/\s:@'\"]*):[^/\s@'\"]+@")
_CREDENTIALS = re.compile(r"\b(Bearer|Basic) +[\w+/=.~-]{8,}", re.IGNORECASE)

# How `type` itself reads these, whatever a metaclass of the application says.
_class_dict: Callable[[type], Any] = type.__dict__["__dict__"].__get__  # type: ignore[attr-defined]
_class_mro: Callable[[type], Tuple[type, ...]] = type.__dict__["__mro__"].__get__  # type: ignore[attr-defined]
_class_name: Callable[[type], str] = type.__dict__["__name__"].__get__  # type: ignore[attr-defined]
_class_module: Callable[[type], Any] = type.__dict__["__module__"].__get__  # type: ignore[attr-defined]
_CLASS_OF_OBJECT = object.__dict__["__class__"]
_GETATTRIBUTE_OF_OBJECT = object.__dict__["__getattribute__"]

_FUNCTIONS = (
    types.FunctionType,
    types.BuiltinFunctionType,
    types.MethodType,
    types.MethodDescriptorType,
    types.WrapperDescriptorType,
    types.MethodWrapperType,
    types.ClassMethodDescriptorType,
)
_TUPLE_FIELD: Any = type(NamedTuple("_Pair", [("a", int)]).__dict__["a"])
_SEQUENCES = (list, tuple, set, frozenset, deque, range, type({}.keys()), type({}.values()), type({}.items()))
_TEXTS = (("decimal", "Decimal"), ("fractions", "Fraction"), ("uuid", "UUID"), ("pathlib", "PurePath"), ("re", "Pattern"))
_TIMEZONES = frozenset(("datetime", "zoneinfo", "pytz", "dateutil", "django", "pendulum", "psycopg2", "arrow"))
_STDLIB = frozenset(getattr(sys, "stdlib_module_names", ()))
_origins: Dict[str, str] = {}


class ProbeError(Exception):
    """Why an expression has no result, in words for the person who wrote it."""


# ------------------------------------------------------------------------------------- hidden names


class Hidden:
    """Which names hide their value: the usual ones, and those the application's owner adds."""

    __slots__ = ("names", "pattern")

    def __init__(self, names: FrozenSet[str] = frozenset(), pattern: Optional[str] = None) -> None:
        self.names = names
        self.pattern = re.compile(pattern, re.IGNORECASE) if pattern else None

    def hides(self, name: str, value: Any) -> bool:
        n = plain_name(name)
        if n in SECRET_NAMES or n in self.names:
            return True
        if value is None or type(value) in (bool, int, float):
            return False
        return SECRET_PARTS.search(n) is not None or (self.pattern is not None and self.pattern.search(name) is not None)


def plain_name(name: str) -> str:
    return re.sub("[^a-z0-9]", "", name.lower())


def mask(text: str) -> str:
    """Hides the password in ``postgres://app:hunter2@db/orders`` and what follows ``Bearer``."""
    if "://" in text and "@" in text:
        text = _URL_LOGIN.sub("\\1:•••@", text)
    return _CREDENTIALS.sub("\\1 •••", text) if "earer " in text or "asic " in text else text


# --------------------------------------------------------------------------- looking without running


def _find(cls: type, name: str) -> Tuple[Any, Any]:
    """What the class or its bases define under ``name``, and which of them does."""
    for c in _class_mro(cls):
        found = _class_dict(c).get(name, MISSING)
        if found is not MISSING:
            return found, c
    return MISSING, None


def _origin(cls: type) -> str:
    """Whose class this is: ``stdlib``, ``library`` or ``app``."""
    try:
        name = _class_module(cls)
    except AttributeError:
        name = None
    if type(name) is not str:
        return "app"
    known = _origins.get(name)
    if known is not None:
        return known
    module = sys.modules.get(name)
    fields = _instance_dict(module) if module is not None else None
    file = dict.get(fields, "__file__") if fields is not None else None
    if type(file) is str:
        inside = frames.is_in_app(file)
        origin = "app" if inside else "stdlib" if name.split(".")[0] in _STDLIB else "library"
    else:
        origin = "stdlib" if name in sys.builtin_module_names else "app"
    if len(_origins) > 4096:
        _origins.clear()
    _origins[name] = origin
    return origin


def _instance_dict(v: Any) -> Optional[Dict[str, Any]]:
    """The dictionary with the fields of an object, unless its class puts something else there."""
    cls = type(v)
    found = _find(cls, "__dict__")[0]
    if type(found) is types.GetSetDescriptorType or type(found) is types.MemberDescriptorType:
        try:
            d = found.__get__(v, cls)
        except _FAILURES:
            return None
        if issubclass(type(d), dict):
            return d
    return None


def _native(cls: type, name: str) -> Any:
    """The method of the built-in type behind ``cls``, written in C; None when there is none."""
    for c in _class_mro(cls):
        found = _class_dict(c).get(name)
        if type(found) is types.WrapperDescriptorType or type(found) is types.MethodDescriptorType:
            return found
    return None


def unwrap(v: Any) -> Any:
    """The object behind Flask's context proxies, Django's lazy objects and read-only views of a
    dict, when that needs no code of the application."""
    cls = type(v)
    if _find(cls, "__class__")[0] is _CLASS_OF_OBJECT:
        if cls is types.MappingProxyType:
            behind = gc.get_referents(v)
            return behind[0] if behind and issubclass(type(behind[0]), dict) else v
        if _is(v, "sqlite3", "Row"):
            row = sys.modules["sqlite3"].Row
            return dict(zip(row.keys(v), row.__iter__(v)))
        return v
    for c in _class_mro(cls):
        name = _class_name(c)
        if name == "LocalProxy" and _class_module(c) == "werkzeug.local":
            try:
                if type(object.__getattribute__(v, "_LocalProxy__wrapped")) is contextvars.ContextVar:
                    return object.__getattribute__(v, "_get_current_object")()
            except (RuntimeError, AttributeError):
                pass
            return v
        if name == "LazyObject" and _class_module(c) == "django.utils.functional":
            inner = dict.get(_instance_dict(v) or {}, "_wrapped")
            return v if inner is None or type(inner) is object else inner
    return v


def is_proxy(v: Any) -> bool:
    return _find(type(v), "__class__")[0] is not _CLASS_OF_OBJECT


def _is(v: Any, module: str, name: str) -> bool:
    """Whether ``v`` is of a class of the standard library, which is not imported for this."""
    m = sys.modules.get(module)
    cls = getattr(m, name, None) if m is not None else None
    return issubclass(type(cls), type) and cls in _class_mro(type(v))


def attribute(v: Any, name: str) -> Any:
    """A field as the object or its classes store it, or MISSING."""
    found = _attribute(v, name)
    if found is MISSING and name.startswith("__") and not name.endswith("__"):
        for c in _class_mro(type(v)):
            found = _attribute(v, "_%s%s" % (_class_name(c).lstrip("_"), name))
            if found is not MISSING:
                return found
    if found is MISSING and not issubclass(type(v), types.ModuleType):
        cls = type(v)
        if _find(cls, "__getattr__")[0] is not MISSING or _find(cls, "__getattribute__")[0] is not _GETATTRIBUTE_OF_OBJECT:
            if not issubclass(cls, type):
                raise ProbeError("“%s” would be computed by the object, which the debugger doesn’t run" % name)
    return found


def _attribute(v: Any, name: str) -> Any:
    cls = type(v)
    if issubclass(cls, enum.Enum) and name in ("name", "value"):
        name = "_%s_" % name
    if issubclass(cls, type):
        own = type.__dict__.get(name) if name in ("__name__", "__qualname__", "__module__") else None
        if own is not None:
            return own.__get__(v)
        found = _find(v, name)[0]
        if type(found) is staticmethod or type(found) is classmethod:
            return found.__func__
        return MISSING if type(found) is types.GetSetDescriptorType else found
    found, owner = _find(cls, name)
    kind = type(found)
    if kind is types.MemberDescriptorType or (kind is types.GetSetDescriptorType and _origin(owner) != "app"):
        try:
            return found.__get__(v, cls)
        except _FAILURES:
            return MISSING
    if issubclass(kind, property):
        if _origin(cls) == "stdlib":
            try:
                return found.__get__(v, cls)
            except _FAILURES:
                return MISSING
        raise _property(name)
    fields = _instance_dict(v)
    if fields is not None:
        value = dict.get(fields, name, MISSING)
        if value is not MISSING:
            return value
    if found is MISSING or issubclass(kind, _FUNCTIONS):
        return found
    if kind is _TUPLE_FIELD:
        return found.__get__(v, cls)
    if kind is staticmethod or kind is classmethod:
        return found.__func__
    if _find(kind, "__get__")[0] is not MISSING:
        raise _property(name)
    return found


def _property(name: str) -> ProbeError:
    return ProbeError("“%s” is a property, which the debugger doesn’t run" % name)


# ---------------------------------------------------------------------------------------- variables

_get_var: Any = None


def prepare() -> None:
    """Python 3.12 has no way to read a variable that leaves ``locals()`` of the application alone,
    except in its C API. Loading ``ctypes`` is left to the thread that starts the debugger (exporter.py)."""
    global _get_var
    if sys.version_info < (3, 13) and _get_var is None:
        try:
            import ctypes

            get = ctypes.pythonapi.PyFrame_GetVar
            get.restype = ctypes.py_object
            get.argtypes = (ctypes.py_object, ctypes.py_object)
            _get_var = get
        except (ImportError, AttributeError):
            pass


def _local(frame: Any, name: str) -> Any:
    try:
        return _get_var(frame, name) if _get_var is not None else frame.f_locals[name]
    except (NameError, KeyError):
        return MISSING


class Scope:
    """The variables that a line of code sees; calling it reads one."""

    __slots__ = ("frame",)

    def __init__(self, frame: Any) -> None:
        self.frame = frame

    def __call__(self, name: str) -> Any:
        frame = self.frame
        code = frame.f_code
        if code.co_flags & inspect.CO_OPTIMIZED:
            if name in code.co_varnames or name in code.co_cellvars or name in code.co_freevars:
                value = _local(frame, name)
                if value is MISSING:
                    raise ProbeError("“%s” has no value yet in this line" % name)
                return value
            places = (frame.f_globals, frame.f_builtins)
        else:
            places = (frame.f_locals, frame.f_globals, frame.f_builtins)
        for names in places:
            value = dict.get(names, name, MISSING) if issubclass(type(names), dict) else MISSING
            if value is not MISSING:
                return value
        raise ProbeError("there is no variable “%s” in this line" % name)

    def variables(self) -> List[Tuple[str, Any]]:
        """What to show of them: arguments first, without functions and classes from outside."""
        frame = self.frame
        code = frame.f_code
        found: List[Tuple[str, Any]] = []
        if code.co_flags & inspect.CO_OPTIMIZED:
            for name in dict.fromkeys(code.co_varnames + code.co_cellvars + code.co_freevars):
                value = MISSING if name == "__class__" or name.startswith(".") else _local(frame, name)
                if value is MISSING or (name in code.co_freevars and issubclass(type(value), (*_FUNCTIONS, type))):
                    continue
                found.append((name, value))
            return found[:MAX_FIELDS]
        names = frame.f_locals
        for name, value in list(dict.items(names)) if issubclass(type(names), dict) else ():
            if type(name) is str and not name.startswith("_") and not issubclass(type(value), (*_FUNCTIONS, type, types.ModuleType)):
                found.append((name, value))
        return found[-MAX_FIELDS:]


# -------------------------------------------------------------------------------------- expressions


def plain(v: Any) -> Any:
    """Turns what stands for a number or a text into one; other values stay as they are."""
    cls = type(v)
    if v is None or cls in (bool, int, float, str):
        return v
    v = unwrap(v)
    cls = type(v)
    if issubclass(cls, enum.Enum):
        return plain(attribute(v, "value"))
    if issubclass(cls, str):
        return str.__str__(v)
    if issubclass(cls, int):
        return int.__int__(v)
    if issubclass(cls, float):
        return float.__float__(v)
    if issubclass(cls, datetime.datetime):
        return _own_datetime(v).timestamp()
    if issubclass(cls, datetime.date):
        return datetime.datetime(_date(v, "year"), _date(v, "month"), _date(v, "day")).timestamp()
    if issubclass(cls, datetime.timedelta):
        return _own_timedelta(v).total_seconds()
    if _is(v, "decimal", "Decimal"):
        return sys.modules["decimal"].Decimal.__float__(v)
    if _is(v, "fractions", "Fraction"):
        return attribute(v, "_numerator") / attribute(v, "_denominator")
    if _is(v, "uuid", "UUID") or _is(v, "pathlib", "PurePath"):
        text = special_text(v)
        return v if text is None else text
    if _class_module(cls) == "numpy" and _is(v, "numpy", "generic"):
        return plain(v.item())
    return v


def _date(v: Any, name: str) -> Any:
    return datetime.date.__dict__[name].__get__(v)


def _own_datetime(v: Any) -> datetime.datetime:
    """The same moment as a plain ``datetime``, which subclasses and foreign time zones can't change."""
    zone = datetime.datetime.__dict__["tzinfo"].__get__(v)
    if zone is not None and str(_class_module(type(zone))).split(".")[0] not in _TIMEZONES:
        zone = None
    time_of = [datetime.datetime.__dict__[n].__get__(v) for n in ("hour", "minute", "second", "microsecond")]
    fold = datetime.datetime.__dict__["fold"].__get__(v)
    return datetime.datetime(_date(v, "year"), _date(v, "month"), _date(v, "day"), *time_of, tzinfo=zone, fold=fold)


def _own_timedelta(v: Any) -> datetime.timedelta:
    d = datetime.timedelta.__dict__
    return datetime.timedelta(d["days"].__get__(v), d["seconds"].__get__(v), d["microseconds"].__get__(v))


def _kind(v: Any) -> str:
    cls = type(v)
    if v is None:
        return "None"
    if issubclass(cls, bool):
        return "a boolean"
    if issubclass(cls, (int, float)):
        return "a number"
    for base, name in ((str, "a string"), (list, "a list"), (tuple, "a tuple"), (dict, "a dict"), ((set, frozenset), "a set")):
        if issubclass(cls, base):  # type: ignore[arg-type]
            return name
    return "an object (%s)" % _class_name(cls)[:80]


def true(v: Any) -> bool:
    """Whether a value counts as true. Objects do, also those whose class decides it with code."""
    v = plain(v)
    if v is None or type(v) in (bool, int, float, str):
        return bool(v)
    size = _native(type(v), "__len__")
    return bool(size(v)) if size is not None else True


def _simple(v: Any) -> str:
    cls = type(v)
    return "number" if cls in (bool, int, float) else "text" if cls is str else "bytes" if cls is bytes else ""


def _equal(a: Any, b: Any) -> bool:
    a, b = plain(a), plain(b)
    if a is None or b is None:
        return a is b
    kind = _simple(a)
    return bool(a == b) if kind and kind == _simple(b) else a is b


def _number(v: Any, op: str) -> Any:
    n = plain(v)
    if type(n) in (bool, int, float):
        return n
    raise ProbeError("“%s” needs numbers, not %s" % (op, _kind(v)))


def _length(v: Any) -> int:
    v = unwrap(v)
    if v is None:
        return 0
    cls = type(v)
    size = _native(cls, "__len__")
    if size is not None:
        return int(size(v))
    if _find(cls, "__len__")[0] is not MISSING:
        raise ProbeError("the length of %s would be computed by its own code, which the debugger doesn’t run" % _kind(v))
    raise ProbeError("%s has no length" % _kind(v))


def _contains(a: Any, b: Any) -> bool:
    a = unwrap(a)
    if a is None:
        return False
    cls = type(a)
    text = plain(a)
    b = plain(b)
    if type(text) is str:
        return type(b) is str and b in text
    if issubclass(cls, (bytes, bytearray)):
        base: Any = bytes if issubclass(cls, bytes) else bytearray
        return type(b) in (str, bytes) and bool(base.__contains__(a, b.encode("utf-8", "replace") if type(b) is str else b))
    if issubclass(cls, dict):
        return _simple(b) != "" and dict.__contains__(a, b)
    for base in _SEQUENCES:
        if issubclass(cls, base):
            return any(_equal(x, b) for x in list(itertools.islice(base.__iter__(a), MAX_SEARCHED)))
    if type(text) in (bool, int, float) or is_proxy(a):
        raise ProbeError("contains() can’t search %s" % _kind(a))
    return type(b) is str and attribute(a, b) is not MISSING


def _field(v: Any, name: str, hidden: Hidden) -> Any:
    if v is REDACTED:
        return REDACTED
    v = unwrap(v)
    if v is None:
        return None
    if is_proxy(v):
        raise ProbeError("a proxy (%s) can’t be read" % _class_name(type(v))[:80])
    if issubclass(type(v), dict):
        value = dict.get(v, name, MISSING)
        if value is MISSING:
            value = _attribute(v, name)
            if issubclass(type(value), _FUNCTIONS):
                value = MISSING
    else:
        value = attribute(v, name)
    if value is MISSING:
        return None
    return REDACTED if hidden.hides(name, value) else value


def _element(v: Any, index: Any, hidden: Hidden) -> Any:
    v = unwrap(v)
    index = plain(index)
    if v is None or index is None:
        return None
    if type(index) is float and index.is_integer():
        index = int(index)
    if issubclass(type(v), dict) and _simple(index) and type(index) is not str:
        return dict.get(v, index)
    if type(index) is str:
        return _field(v, index, hidden)
    item = _native(type(v), "__getitem__")
    if item is None or type(index) is not int:
        return None
    try:
        value = item(v, index)
    except (IndexError, TypeError):
        return None
    try:
        before = _name_in_pair(item(v, index - 1)) if index else ""
    except (IndexError, TypeError):
        before = ""
    return REDACTED if before and hidden.hides(before, value) else value


def _name_in_pair(x: Any) -> str:
    """The name that the first of a pair such as (b"cookie", b"sid=…") gives to the value after it."""
    return x[:MAX_NAME] if type(x) is str else x[:MAX_NAME].decode("latin-1") if type(x) is bytes else ""


def evaluate(ast: List[Any], read: Callable[[str], Any], hidden: Hidden) -> Any:
    """The value of an expression. ``read`` gives a variable and raises ProbeError when there is none."""
    try:
        return _evaluate(ast, read, hidden)
    except (ArithmeticError, ValueError, OSError) as e:
        raise ProbeError(str(e)[:200])


def _evaluate(ast: List[Any], read: Callable[[str], Any], hidden: Hidden) -> Any:
    op = ast[0]
    if op == "lit":
        return ast[1]
    if op == "var":
        value = read(ast[1])
        return REDACTED if hidden.hides(ast[1], value) else value
    a = _evaluate(ast[1], read, hidden)
    if op == "get":
        return _field(a, ast[2], hidden)
    if a is REDACTED:
        raise ProbeError("a hidden value can’t be used in a calculation or condition")
    if op == "!":
        return not true(a)
    if op == "&&" and not true(a):
        return False
    if op == "||" and true(a):
        return True
    if op == "len":
        return _length(a)
    if op == "neg":
        return None if a is None else -_number(a, "-")
    b = _evaluate(ast[2], read, hidden)
    if b is REDACTED:
        raise ProbeError("a hidden value can’t be used in a calculation or condition")
    if op in ("&&", "||"):
        return true(b)
    if op == "at":
        return _element(a, b, hidden)
    if op == "contains":
        return _contains(a, b)
    if op == "==":
        return _equal(a, b)
    if op == "!=":
        return not _equal(a, b)
    a, b = plain(a), plain(b)
    both = type(a) is str and type(b) is str
    if op == "startsWith":
        return both and a.startswith(b)
    if op == "endsWith":
        return both and a.endswith(b)
    none = a is None or b is None
    if op in ("<", "<=", ">", ">="):
        if none:
            return False
        x, y = (a, b) if both else (_number(a, op), _number(b, op))
        return x < y if op == "<" else x <= y if op == "<=" else x > y if op == ">" else x >= y
    if none:
        return None
    if op == "+" and both:
        return a + b
    x, y = _number(a, op), _number(b, op)
    if op == "+":
        return x + y
    if op == "-":
        return x - y
    if op == "*":
        return x * y
    if op == "/":
        return None if y == 0 else x / y
    if op == "%":
        return None if y == 0 else x % y
    raise ProbeError("this version of the SDK doesn’t know “%s”" % op)


# ---------------------------------------------------------------------------------------- recording


def _number_text(v: Any) -> str:
    if issubclass(type(v), int):
        return int.__repr__(v) if int.bit_length(v) <= 1024 else "a number of %d bits" % int.bit_length(v)
    return float.__repr__(v)


def special_text(v: Any) -> Optional[str]:
    """The text of values that people know by their text: dates, amounts, ids, paths, functions."""
    cls = type(v)
    if issubclass(cls, datetime.datetime):
        return _own_datetime(v).isoformat()
    if issubclass(cls, datetime.date):
        return datetime.date.isoformat(v)
    if cls is datetime.time:
        zone = v.tzinfo
        return v.isoformat() if zone is None or type(zone) is datetime.timezone else v.replace(tzinfo=None).isoformat()
    if issubclass(cls, datetime.timedelta):
        return str(_own_timedelta(v))
    if issubclass(cls, complex):
        return complex.__repr__(v)
    if issubclass(cls, _FUNCTIONS) or issubclass(cls, type):
        return _qualified_name(v)
    if issubclass(cls, types.ModuleType):
        name = dict.get(_instance_dict(v) or {}, "__name__")
        return name if type(name) is str else ""
    if cls in (types.GeneratorType, types.CoroutineType, types.AsyncGeneratorType):
        name = v.__qualname__
        return name if type(name) is str else ""
    for module, name in _TEXTS:
        if _is(v, module, name):
            known = getattr(sys.modules[module], name)
            if name == "Decimal":
                return str(known.__str__(v))
            if name == "Fraction":
                return "%s/%s" % (attribute(v, "_numerator"), attribute(v, "_denominator"))
            if name == "Pattern":
                return v.pattern if type(v.pattern) is str else repr(v.pattern[:MAX_TEXT])
            return str(v) if _origin(cls) != "app" else None
    if _class_module(cls) == "numpy" and _class_name(cls) == "ndarray" and _is(v, "numpy", "ndarray"):
        return "%s %s" % (" × ".join(str(n) for n in v.shape) or "scalar", v.dtype)
    return None


def _qualified_name(v: Any) -> str:
    if issubclass(type(v), type):
        name, module = _class_name(v), _class_module(v)
    elif type(v) is types.MethodType:
        return _qualified_name(v.__func__) if issubclass(type(v.__func__), _FUNCTIONS) else ""
    else:
        name, module = getattr(v, "__qualname__", ""), getattr(v, "__module__", None)
    if type(name) is not str:
        return ""
    return "%s.%s" % (module, name) if type(module) is str and module != "builtins" else name


def fields_of(v: Any, limit: int) -> Tuple[List[Tuple[str, Any]], int]:
    """The fields of an object: at most ``limit`` of them, and how many there are."""
    found: List[Tuple[str, Any]] = []
    cls = type(v)
    names = _find(cls, "_fields")[0]
    if issubclass(cls, tuple) and type(names) is tuple and len(names) == tuple.__len__(v):
        found.extend((n, x) for n, x in zip(names, tuple.__iter__(v)) if type(n) is str)
    for c in reversed(_class_mro(cls)):
        for name, d in list(_class_dict(c).items()):
            if type(d) is types.MemberDescriptorType and not name.startswith("__"):
                try:
                    found.append((name, d.__get__(v, cls)))
                except _FAILURES:
                    continue
    d = _instance_dict(v)
    if d is not None:
        rest = list(itertools.islice(dict.items(d), limit + 2))
        found.extend((n, x) for n, x in rest if type(n) is str and not _is_bookkeeping(n, x))
        return found[:limit], max(len(found), dict.__len__(d))
    return found[:limit], len(found)


def _is_bookkeeping(name: str, v: Any) -> bool:
    """What object mappers keep next to the columns."""
    return name == "_sa_instance_state" or (name == "_state" and _class_name(type(v)) == "ModelState")


class Recorder:
    """Copies values into a form that can be sent, within limits of depth, size and time."""

    def __init__(self, hidden: Hidden, depth: int = MAX_DEPTH) -> None:
        self.hidden = hidden
        self.depth = depth
        self.left = MAX_VALUES
        self.until = time.monotonic() + MAX_SECONDS

    def full(self) -> bool:
        return self.left <= 0 or time.monotonic() > self.until

    def named(self, name: str, v: Any, depth: int) -> Dict[str, Any]:
        if self.hidden.hides(name, v):
            return {"type": _label(type(v)), "skipped": "redacted"}
        return self.value(v, depth)

    def value(self, v: Any, depth: Optional[int] = None) -> Dict[str, Any]:
        self.left -= 1
        cls = type(v)
        try:
            v = unwrap(v)
            cls = type(v)
            return self._value(v, cls, self.depth if depth is None else depth)
        except ProbeError:
            return {"type": _label(cls), "skipped": "getter"}
        except _FAILURES:
            return {"type": _label(cls), "skipped": "error"}

    def _value(self, v: Any, cls: type, depth: int) -> Dict[str, Any]:
        if v is None or cls is bool:
            return {"type": _label(cls), "value": "None" if v is None else "True" if v else "False"}
        if issubclass(cls, enum.Enum):
            return {"type": _label(cls), "value": _cut("%s (%s)" % (attribute(v, "name"), display(attribute(v, "value"), self.hidden)), MAX_TEXT)}
        if issubclass(cls, str):
            text = str.__str__(v)
            shown = {"type": "string", "value": mask(text[:MAX_TEXT])}
            return dict(shown, size=len(text)) if len(text) > MAX_TEXT else shown
        if issubclass(cls, (int, float)):
            return {"type": _label(cls), "value": _number_text(v)}
        text_of = special_text(v)
        if text_of is not None:
            return {"type": _label(cls), "value": mask(text_of[:MAX_TEXT])}
        if issubclass(cls, (bytes, bytearray)):
            base: Any = bytes if issubclass(cls, bytes) else bytearray
            head = bytes(base.__getitem__(v, slice(0, MAX_MESSAGE_VALUE)))
            return {"type": _label(cls), "value": mask(repr(head)[:MAX_TEXT]), "size": base.__len__(v)}
        if is_proxy(v):
            return {"type": _label(cls), "skipped": "proxy"}
        if issubclass(cls, dict):
            return self._dict(v, cls, depth)
        if _class_module(cls) == "numpy" and _is(v, "numpy", "generic"):
            return dict(self.value(v.item(), depth), type=_label(cls))
        record = _find(cls, "_fields")[0] if issubclass(cls, tuple) else None
        if type(record) is not tuple:
            for base in _SEQUENCES:
                if issubclass(cls, base):
                    return self._items(v, cls, base, depth)
        return self._object(v, cls, depth)

    def _items(self, v: Any, cls: type, base: Any, depth: int) -> Dict[str, Any]:
        try:
            size = base.__len__(v)
        except OverflowError:
            size = 2**53 - 1
        if depth <= 0 or self.full():
            return {"type": _label(cls), "size": size, "skipped": "depth" if depth <= 0 else "limit"}
        items: List[Dict[str, Any]] = []
        before = ""
        for x in list(itertools.islice(base.__iter__(v), MAX_ITEMS)):
            if self.full():
                break
            items.append(self.named(before, x, depth - 1) if before else self.value(x, depth - 1))
            before = _name_in_pair(x)
        return {"type": _label(cls), "size": size, "items": items}

    def _dict(self, v: Any, cls: type, depth: int) -> Dict[str, Any]:
        size = dict.__len__(v)
        if depth <= 0 or self.full():
            return {"type": _label(cls), "size": size, "skipped": "depth" if depth <= 0 else "limit"}
        pairs = list(itertools.islice(dict.items(v), MAX_FIELDS))
        if all(issubclass(type(k), str) for k, _ in pairs):
            fields: Dict[str, Any] = {}
            for k, x in pairs:
                if self.full():
                    break
                name = str.__str__(k)
                fields[name[:MAX_NAME]] = self.named(name, x, depth - 1)
            return {"type": _label(cls), "fields": fields, "size": size}
        entries: List[Any] = []
        for k, x in pairs[:MAX_ITEMS]:
            if self.full():
                break
            named = issubclass(type(k), str)
            entries.append([self.value(k, 1), self.named(str.__str__(k), x, depth - 1) if named else self.value(x, depth - 1)])
        return {"type": _label(cls), "entries": entries, "size": size}

    def _object(self, v: Any, cls: type, depth: int) -> Dict[str, Any]:
        if depth <= 0 or self.full():
            return {"type": _label(cls), "skipped": "depth" if depth <= 0 else "limit"}
        fields: Dict[str, Any] = {}
        if issubclass(cls, BaseException):
            args = BaseException.__dict__["args"].__get__(v)
            if len(args) == 1 and issubclass(type(args[0]), str):
                fields["message"] = self.value(args[0], 0)
            elif args:
                fields["args"] = self.value(args, 1)
        found, size = fields_of(v, MAX_FIELDS)
        if issubclass(cls, BaseException):
            found = [(n, x) for n, x in found if x is not None]
            size = len(found)
        for name, x in found:
            if self.full():
                break
            fields[name[:MAX_NAME]] = self.named(name, x, depth - 1)
        out: Dict[str, Any] = {"type": _label(cls), "fields": fields}
        return dict(out, size=size) if size > len(fields) else out


def _label(cls: type) -> str:
    return "string" if cls is str else _class_name(cls)[:80]


def _cut(text: str, limit: int) -> str:
    return text[:limit]


def _short(v: Dict[str, Any], depth: int = 1) -> str:
    """A recorded value in one line, as the server writes it: ``{id: 7, items: list(2)}``."""
    if "skipped" in v:
        return "•••" if v["skipped"] == "redacted" else v["type"]
    kind = v["type"]
    if "value" in v:
        text = v["value"]
        if kind != "string":
            return text
        return json.dumps(text[:60] + "…" if len(text) > 60 else text, ensure_ascii=False)
    if "items" in v:
        if depth > 0 and v["size"] <= 4:
            return "[%s]" % ", ".join(_short(x, depth - 1) for x in v["items"])
        return "%s(%d)" % (kind, v["size"])
    if "entries" in v:
        return "%s(%d)" % (kind, v["size"])
    names = list(v["fields"])
    if not names:
        return "%s {}" % kind
    if depth <= 0:
        return "%s {…}" % kind
    shown = ["%s: %s" % (n, _short(v["fields"][n], depth - 1)) for n in names[:4]]
    more = ", …" if len(names) > 4 or v.get("size", 0) > len(names) else ""
    return "%s{%s%s}" % ("" if kind == "dict" else kind + " ", ", ".join(shown), more)


def display(v: Any, hidden: Hidden) -> str:
    """A value inside a message."""
    if v is REDACTED:
        return "•••"
    v = unwrap(v)
    if issubclass(type(v), enum.Enum):
        v = attribute(v, "value")
    if issubclass(type(v), str):
        text = str.__str__(v)
        return mask(text[:MAX_MESSAGE_VALUE]) + ("…" if len(text) > MAX_MESSAGE_VALUE else "")
    return _short(Recorder(hidden, 2).value(v))
