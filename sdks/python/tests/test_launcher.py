import json
import os
import sys
import unittest

from tests import support

HELLO = os.path.join(support.FIXTURES, "hello.py")
USERSITE = os.path.join(support.FIXTURES, "usersite")
BADSITE = os.path.join(support.FIXTURES, "badsite")
VENV_BIN = os.path.join(support.FIXTURES, "venv-bin")
PATH_BIN = os.path.join(support.FIXTURES, "path-bin")


def launcher_env(collector, **extra):
    env = {
        "OPSVORN_ENDPOINT": collector.url,
        "OPSVORN_INGEST_KEY": "test-key",
        "OPSVORN_STARTUP_LOGS": "false",
        "OPSVORN_REMOTE_SAMPLING": "false",
        "OPSVORN_RUNTIME_METRICS": "false",
    }
    env.update(extra)
    return env


def with_path(*dirs):
    return os.pathsep.join([support.SDK_ROOT] + list(dirs))


def report(proc):
    lines = [line for line in proc.stdout.splitlines() if line.startswith("{")]
    if not lines:
        raise AssertionError("no report; stderr:\n" + proc.stderr)
    return json.loads(lines[-1])


def opsvorn_run(args, env=None):
    return support.run_python(["-m", "opsvorn_sdk"] + list(args), env=env)


class LauncherTest(unittest.TestCase):
    def setUp(self):
        self.collector = support.Collector()
        self.addCleanup(self.collector.close)

    def test_every_python_process_gets_the_sdk_and_the_exit_code_passes_through(self):
        env = launcher_env(self.collector, PYTHONPATH=with_path(USERSITE))
        proc = support.run_python([HELLO, "7"], env=env, launcher=True)
        self.assertEqual(proc.returncode, 7, proc.stderr)
        self.assertEqual(proc.stderr, "")
        self.assertEqual(
            report(proc),
            {"enabled": True, "service": "hello", "argv": ["7"], "user_sitecustomize": True, "child_has_sdk": True},
        )
        spans = support.spans_named(self.collector.spans(), "hello.work")
        self.assertEqual(len(spans), 1)
        self.assertEqual(spans[0]["resource"]["service.name"], "hello")
        self.assertEqual(spans[0]["attributes"]["hello.argv"], "7")

        plain = support.run_python([HELLO, "7"], env={"PYTHONPATH": with_path(USERSITE)})
        self.assertEqual(plain.returncode, 7)
        self.assertEqual(
            report(plain),
            {"enabled": False, "service": None, "argv": ["7"], "user_sitecustomize": True, "child_has_sdk": False},
        )

    def test_a_script_path_runs_with_this_interpreter(self):
        proc = opsvorn_run([os.path.relpath(HELLO, support.SDK_ROOT)], env=launcher_env(self.collector, OPSVORN_SERVICE="greeter"))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(report(proc)["service"], "greeter")
        self.assertTrue(report(proc)["enabled"])

    @unittest.skipIf(os.name == "nt", "the fixture command is a shell script")
    def test_commands_next_to_opsvorn_run_need_no_activated_virtualenv(self):
        # /srv/venv/bin/opsvorn-run gunicorn app:app from a systemd unit or a Docker CMD whose PATH
        # does not include the virtualenv.
        env = launcher_env(self.collector, PATH=os.path.join(support.FIXTURES, "not-a-dir"), VIRTUAL_ENV="")
        launcher = os.path.join(VENV_BIN, "opsvorn-run")
        sibling = support.run_python([launcher, "opsvorn-hello", "a", "b"], env=env)
        self.assertEqual((sibling.returncode, sibling.stdout), (3, "opsvorn-hello a b\n"), sibling.stderr)
        python = support.run_python([launcher, "python", HELLO, "5"], env=env)
        self.assertEqual(python.returncode, 5, python.stderr)
        self.assertTrue(report(python)["enabled"])
        missing = support.run_python([launcher, "gunicorn-nowhere"], env=env)
        self.assertEqual(missing.returncode, 127)
        self.assertIn("command not found: gunicorn-nowhere (searched %s, " % VENV_BIN, missing.stderr)
        self.assertTrue(missing.stderr.rstrip().endswith(", PATH)"), missing.stderr)

    @unittest.skipIf(os.name == "nt", "the fixture commands are shell scripts")
    def test_opsvorn_run_started_by_path_prefers_its_own_environment_over_path(self):
        # CMD ["/opt/venv/bin/opsvorn-run", "python", "app.py"] in an image whose PATH has the system
        # python: the virtualenv's commands win, unless a virtualenv is activated or opsvorn-run's
        # directory is on PATH.
        launcher = os.path.join(VENV_BIN, "opsvorn-run")
        inactive = launcher_env(self.collector, PATH=PATH_BIN, VIRTUAL_ENV="")
        sibling = support.run_python([launcher, "opsvorn-hello", "x"], env=inactive)
        self.assertEqual((sibling.returncode, sibling.stdout), (3, "opsvorn-hello x\n"), sibling.stderr)
        python = support.run_python([launcher, "python", HELLO, "5"], env=inactive)
        self.assertEqual(python.returncode, 5, python.stdout + python.stderr)
        self.assertTrue(report(python)["enabled"])
        for env in (
            launcher_env(self.collector, PATH=os.pathsep.join([PATH_BIN, VENV_BIN]), VIRTUAL_ENV=""),
            launcher_env(self.collector, PATH=PATH_BIN, VIRTUAL_ENV=os.path.dirname(VENV_BIN)),
        ):
            first_on_path = support.run_python([launcher, "opsvorn-hello", "x"], env=env)
            self.assertEqual((first_on_path.returncode, first_on_path.stdout), (4, "path opsvorn-hello x\n"), first_on_path.stderr)

    def test_a_failing_sitecustomize_is_reported_like_python_does(self):
        # The environment opsvorn-run gives the command (the launcher is a Python process too, so a
        # broken sitecustomize also reports itself there before the exec).
        bootstrap = os.path.join(support.SDK_ROOT, "opsvorn_sdk", "bootstrap")
        env = launcher_env(self.collector, PYTHONPATH=os.pathsep.join([bootstrap, with_path(BADSITE)]))
        code = "import sys; print('started', 'opsvorn_sdk.sdk' in sys.modules)"
        plain = support.run_python(["-c", code], env={"PYTHONPATH": with_path(BADSITE)})
        traced = support.run_python(["-c", code], env=env)
        self.assertIn("Error in sitecustomize", plain.stderr)
        self.assertEqual(plain.stdout, "started False\n")
        self.assertEqual((traced.returncode, traced.stdout, traced.stderr), (plain.returncode, "started True\n", plain.stderr))

    def test_disabled(self):
        env = launcher_env(self.collector, OPSVORN_ENABLED="false")
        proc = support.run_python([HELLO], env=env, launcher=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse(report(proc)["enabled"])
        self.assertEqual(self.collector.requests, [])

    def test_import_auto(self):
        code = "import opsvorn_sdk.auto, opsvorn_sdk\nwith opsvorn_sdk.tracer.start_as_current_span('auto.work'): pass\nprint(opsvorn_sdk.is_enabled())"
        proc = support.run_python(["-c", code], env=launcher_env(self.collector, OPSVORN_SERVICE="auto-app"))
        self.assertEqual((proc.returncode, proc.stdout.strip()), (0, "True"), proc.stderr)
        spans = support.spans_named(self.collector.spans(), "auto.work")
        self.assertEqual([s["resource"]["service.name"] for s in spans], ["auto-app"])

    def test_info(self):
        proc = opsvorn_run(["--info"], env=launcher_env(self.collector, OPSVORN_ENV="staging"))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("test-key", proc.stdout)
        info = json.loads(proc.stdout)
        self.assertEqual(info["python"], sys.version.split()[0])
        self.assertEqual(info["config"]["endpoint"], self.collector.url)
        self.assertEqual(info["config"]["env"], "staging")
        self.assertEqual(info["config"]["ingest_key"], "***")
        self.assertTrue(os.path.isfile(os.path.join(info["bootstrap"], "sitecustomize.py")))
        rows = {row["integration"]: row for row in info["integrations"]}
        self.assertEqual(rows["sqlite3"]["installed"], "stdlib")
        self.assertTrue(rows["sqlite3"]["enabled"])
        self.assertEqual(self.collector.requests, [])

    def test_check(self):
        proc = opsvorn_run(["--check"], env=launcher_env(self.collector))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("result:      OK", proc.stdout)
        self.assertNotIn("test log", proc.stdout + proc.stderr)
        self.assertEqual([s["resource"]["service.name"] for s in support.spans_named(self.collector.spans(), "opsvorn-run.check")], ["opsvorn-check"])
        self.assertIn("opsvorn-run --check test log", [r["body"] for r in self.collector.logs()])
        self.assertIn("opsvorn.check", [m["name"] for m in self.collector.metrics()])

        self.collector.clear()
        self.collector.responses.extend([(401, {"Content-Type": "application/json"}, b'{"error":"invalid ingest key"}')] * 6)
        proc = opsvorn_run(["--check"], env=launcher_env(self.collector, OPSVORN_INGEST_KEY="wrong"))
        self.assertEqual(proc.returncode, 1)
        self.assertIn("result:      FAILED", proc.stderr)

    def test_usage_errors(self):
        self.assertEqual(opsvorn_run([]).returncode, 2)
        bad = opsvorn_run(["--frobnicate", "python"])
        self.assertEqual(bad.returncode, 2)
        self.assertIn("unknown option --frobnicate", bad.stderr)
        missing = opsvorn_run(["no-such-command-opsvorn"])
        self.assertEqual(missing.returncode, 127)
        self.assertIn("command not found", missing.stderr)
        version = opsvorn_run(["--version"])
        self.assertRegex(version.stdout, r"^opsvorn-sdk \d+\.\d+\.\d+")


if __name__ == "__main__":
    unittest.main()
