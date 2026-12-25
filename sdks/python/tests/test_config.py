import logging
import unittest

from tests import support  # noqa: F401  (clears OPSVORN_/OTEL_/DD_ variables)
from opsvorn_sdk.config import (
    DEFAULT_ENDPOINT,
    default_service,
    load_config,
    normalize_endpoint,
    parse_instrumentations,
    parse_propagation,
    parse_tags,
)


class PrecedenceTest(unittest.TestCase):
    def test_service_init_then_opsvorn_then_otel_then_dd(self):
        env = {"OPSVORN_SERVICE": "opsvorn", "OTEL_SERVICE_NAME": "otel", "DD_SERVICE": "dd"}
        self.assertEqual(load_config({"service": "init"}, env).service, "init")
        self.assertEqual(load_config({}, env).service, "opsvorn")
        del env["OPSVORN_SERVICE"]
        self.assertEqual(load_config({}, env).service, "otel")
        del env["OTEL_SERVICE_NAME"]
        self.assertEqual(load_config({}, env).service, "dd")
        self.assertTrue(load_config({}, env).service_explicit)

    def test_opsvorn_names_win_over_the_former_vigil_names(self):
        env = {"OPSVORN_SERVICE": "new", "VIGIL_SERVICE": "old", "VIGIL_ENV": "prod", "OPSVORN_INGEST_KEY": "vgi_new", "VIGIL_INGEST_KEY": "vgi_old"}
        cfg = load_config({}, env)
        self.assertEqual((cfg.service, cfg.env, cfg.ingest_key), ("new", "prod", "vgi_new"))

    def test_service_from_tags_and_resource_attributes(self):
        self.assertEqual(load_config({}, {"OTEL_RESOURCE_ATTRIBUTES": "service.name=billing,team=core"}).service, "billing")
        self.assertEqual(load_config({}, {"DD_TAGS": "service:legacy,team:core"}).service, "legacy")
        self.assertEqual(load_config({}, {"OPSVORN_TAGS": "service:tagged", "DD_SERVICE": "dd"}).service, "tagged")

    def test_inferred_service_is_not_explicit(self):
        cfg = load_config({}, {})
        self.assertFalse(cfg.service_explicit)
        self.assertTrue(cfg.service)

    def test_env_and_version(self):
        env = {"OPSVORN_ENV": "prod", "DD_ENV": "staging", "OTEL_RESOURCE_ATTRIBUTES": "deployment.environment.name=qa,service.version=9"}
        cfg = load_config({}, env)
        self.assertEqual(cfg.env, "prod")
        self.assertEqual(cfg.version, "9")
        self.assertEqual(load_config({"env": "dev", "version": "1.0"}, env).env, "dev")
        self.assertEqual(load_config({}, {"DD_ENV": "staging", "DD_VERSION": "3"}).version, "3")

    def test_sample_rate_sources(self):
        env = {
            "OPSVORN_SAMPLE_RATE": "0.25",
            "OTEL_TRACES_SAMPLER": "parentbased_traceidratio",
            "OTEL_TRACES_SAMPLER_ARG": "0.5",
            "DD_TRACE_SAMPLE_RATE": "0.75",
        }
        self.assertEqual(load_config({"sample_rate": 0.1}, env).sample_rate, 0.1)
        self.assertEqual(load_config({}, env).sample_rate, 0.25)
        del env["OPSVORN_SAMPLE_RATE"]
        self.assertEqual(load_config({}, env).sample_rate, 0.5)
        del env["OTEL_TRACES_SAMPLER"]
        self.assertEqual(load_config({}, env).sample_rate, 0.75)
        self.assertEqual(load_config({}, {"OTEL_TRACES_SAMPLER": "always_off"}).sample_rate, 0.0)
        self.assertIsNone(load_config({}, {}).sample_rate)
        self.assertEqual(load_config({}, {}).effective_sample_rate, 1.0)

    def test_invalid_values_fall_through(self):
        cfg = load_config({}, {"OPSVORN_SAMPLE_RATE": "lots", "DD_TRACE_SAMPLE_RATE": "0.75", "OPSVORN_FLUSH_INTERVAL": "-1", "OPSVORN_REDACT": "("})
        self.assertEqual(cfg.sample_rate, 0.75)
        self.assertEqual(cfg.flush_interval, 5.0)
        self.assertNotEqual(cfg.redact, "(")
        self.assertEqual(load_config({}, {"OPSVORN_SAMPLE_RATE": "7"}).sample_rate, 1.0)

    def test_booleans(self):
        self.assertFalse(load_config({}, {"OPSVORN_ENABLED": "false"}).enabled)
        self.assertFalse(load_config({}, {"OTEL_SDK_DISABLED": "true"}).enabled)
        self.assertFalse(load_config({}, {"DD_TRACE_ENABLED": "0"}).enabled)
        self.assertTrue(load_config({"enabled": True}, {"OPSVORN_ENABLED": "false"}).enabled)
        self.assertFalse(load_config({}, {"DD_LOGS_INJECTION": "false"}).logs_injection)
        self.assertTrue(load_config({}, {"OPSVORN_LOGS_INJECTION": "yes", "DD_LOGS_INJECTION": "false"}).logs_injection)
        self.assertFalse(load_config({}, {"DD_RUNTIME_METRICS_ENABLED": "off"}).runtime_metrics)
        self.assertTrue(load_config({}, {"OPSVORN_DEBUG": "maybe"}).enabled)

    def test_endpoint_and_auth(self):
        self.assertEqual(load_config({}, {}).endpoint, DEFAULT_ENDPOINT)
        cfg = load_config({}, {"OTEL_EXPORTER_OTLP_ENDPOINT": "https://opsvorn.example.com/v1/traces/", "OTEL_EXPORTER_OTLP_HEADERS": "x-team=core,Authorization=Bearer%20abc"})
        self.assertEqual(cfg.endpoint, "https://opsvorn.example.com")
        self.assertEqual(cfg.headers, {"x-team": "core", "Authorization": "Bearer abc"})
        self.assertEqual(load_config({}, {"OPSVORN_ENDPOINT": "opsvorn:3000", "OTEL_EXPORTER_OTLP_ENDPOINT": "http://other"}).endpoint, "http://opsvorn:3000")
        self.assertEqual(load_config({"ingest_key": "k1"}, {"OPSVORN_INGEST_KEY": "k2"}).ingest_key, "k1")
        self.assertEqual(load_config({}, {"OPSVORN_INGEST_KEY": " k2 "}).ingest_key, "k2")

    def test_tags_merge_without_reserved_keys(self):
        env = {"DD_TAGS": "team:dd,region:eu", "OTEL_RESOURCE_ATTRIBUTES": "team=otel,host.name=h1", "OPSVORN_TAGS": "team:opsvorn,service:x,tier:gold"}
        cfg = load_config({"tags": {"tier": "platinum"}}, env)
        self.assertEqual(cfg.tags, {"team": "opsvorn", "region": "eu", "host.name": "h1", "tier": "platinum"})
        self.assertEqual(cfg.hostname, "h1")
        self.assertEqual(load_config({"tags": ["a:1", "b:2"]}, {}).tags, {"a": "1", "b": "2"})

    def test_propagation_and_instrumentations(self):
        self.assertEqual(load_config({}, {}).propagation, ["tracecontext", "datadog"])
        self.assertEqual(load_config({}, {"OTEL_PROPAGATORS": "b3multi,tracecontext,baggage"}).propagation, ["b3multi", "tracecontext"])
        self.assertEqual(load_config({}, {"DD_TRACE_PROPAGATION_STYLE": "datadog"}).propagation, ["datadog"])
        self.assertEqual(load_config({"propagation": ["b3"]}, {"OPSVORN_PROPAGATION": "datadog"}).propagation, ["b3"])
        self.assertEqual(parse_propagation("none"), [])
        cfg = load_config({}, {"OPSVORN_INSTRUMENTATIONS": "-sqlite3, -redis"})
        self.assertFalse(cfg.instrumentation_enabled("sqlite3"))
        self.assertTrue(cfg.instrumentation_enabled("flask"))
        cfg = load_config({"instrumentations": ["flask", "requests"]}, {})
        self.assertTrue(cfg.instrumentation_enabled("flask"))
        self.assertFalse(cfg.instrumentation_enabled("django"))
        self.assertEqual(parse_instrumentations("all,-psycopg"), ({"psycopg"}, None))

    def test_misc_parsing(self):
        self.assertEqual(parse_tags("a:1 b=2,c, :x"), {"a": "1", "b": "2"})
        self.assertEqual(normalize_endpoint("http://h:1/v1/logs"), "http://h:1")
        self.assertEqual(load_config({}, {"OPSVORN_LOGS_LEVEL": "warn"}).logs_level, logging.WARNING)
        self.assertEqual(load_config({"logs_level": "DEBUG"}, {}).logs_level, logging.DEBUG)
        self.assertEqual(load_config({"batch_size": "64", "max_retries": "x"}, {}).batch_size, 64)
        cfg = load_config({"git_repository_url": None}, {"DD_GIT_REPOSITORY_URL": "https://github.com/acme/shop", "OPSVORN_TAGS": "git.commit.sha:abc123"})
        self.assertEqual(cfg.git_repository_url, "https://github.com/acme/shop")
        self.assertEqual(cfg.git_commit_sha, "abc123")

    def test_as_dict_hides_secrets(self):
        cfg = load_config({"ingest_key": "secret", "headers": {"Authorization": "Bearer x"}}, {"OPSVORN_INSTRUMENTATIONS": "-redis"})
        d = cfg.as_dict()
        self.assertEqual(d["ingest_key"], "***")
        self.assertEqual(d["headers"], {"Authorization": "***"})
        self.assertEqual(d["instrumentations_disabled"], ["redis"])

    def test_key_status_accepts_a_key_in_otlp_headers(self):
        from opsvorn_sdk.sdk import key_status

        self.assertEqual(key_status(load_config({}, {"OPSVORN_INGEST_KEY": "k"})), "set")
        self.assertEqual(key_status(load_config({}, {"OTEL_EXPORTER_OTLP_HEADERS": "x-opsvorn-key=k"})), "set (OTEL_EXPORTER_OTLP_HEADERS)")
        self.assertEqual(key_status(load_config({}, {"OTEL_EXPORTER_OTLP_HEADERS": "x-team=a"})), "MISSING (set OPSVORN_INGEST_KEY)")


class DefaultServiceTest(unittest.TestCase):
    def test_script_and_launchers(self):
        self.assertEqual(default_service(["/srv/shop/checkout.py"]), "checkout")
        self.assertEqual(default_service(["/usr/bin/gunicorn", "-w", "4", "shop.wsgi:application"]), "shop")
        self.assertEqual(default_service(["uvicorn", "billing.main:app", "--port", "8000"]), "billing")
        self.assertEqual(default_service(["/srv/inventory/manage.py", "runserver"]), "inventory")
        self.assertEqual(default_service(["-c"]), "python-app")
        self.assertEqual(default_service([]), "python-app")
        self.assertEqual(default_service(["my app!.py"]), "my-app")

    def test_option_values_are_not_taken_for_the_app(self):
        self.assertEqual(default_service(["gunicorn", "--bind", "0.0.0.0:8000", "shop.wsgi:application"]), "shop")
        self.assertEqual(default_service(["gunicorn", "-b", "localhost:8000", "-k", "uvicorn.workers.UvicornWorker", "billing.asgi:app"]), "billing")
        self.assertEqual(default_service(["gunicorn", "--bind=0.0.0.0:8000", "--preload", "shop.wsgi"]), "shop")
        self.assertEqual(default_service(["uvicorn", "--host", "0.0.0.0", "orders.main:create_app()", "--factory"]), "orders")
        self.assertEqual(default_service(["celery", "-A", "payments", "worker", "-l", "info"]), "payments")
        self.assertEqual(default_service(["flask", "--app=reports.app", "run"]), "reports")
        self.assertEqual(default_service(["uvicorn", "--port", "8000"]), "uvicorn")
        self.assertEqual(default_service(["celery", "worker"]), "celery")


if __name__ == "__main__":
    unittest.main()
