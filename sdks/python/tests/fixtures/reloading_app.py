"""Apps for development servers that restart when files change.

* ``python reloading_app.py PORT`` runs Django's ``runserver``
* ``flask --app tests.fixtures.reloading_app:flask_app run --debug`` serves ``flask_app()``
* ``uvicorn --reload tests.fixtures.reloading_app:app`` serves the plain ASGI ``app``
"""

import sys


async def app(scope, receive, send):
    if scope["type"] != "http":
        return
    await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"text/plain")]})
    await send({"type": "http.response.body", "body": b"hello"})


def flask_app():
    from flask import Flask

    web = Flask(__name__)
    web.add_url_rule("/hello/", "hello", lambda: "hello")
    return web


def runserver(port):
    from django.conf import settings
    from django.core.management import execute_from_command_line
    from django.http import HttpResponse
    from django.urls import path

    settings.configure(DEBUG=False, ALLOWED_HOSTS=["127.0.0.1"], ROOT_URLCONF=__name__, SECRET_KEY="reloading-app", MIDDLEWARE=[])
    globals()["urlpatterns"] = [path("hello/", lambda request: HttpResponse("hello"))]
    execute_from_command_line([sys.argv[0], "runserver", "127.0.0.1:%d" % port])


if __name__ == "__main__":
    runserver(int(sys.argv[1]))
