import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path


BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))

from server import (  # noqa: E402
    JsonCursorStore,
    RequestDeadlineExceeded,
    create_server,
    invoke_rpc,
)


class EchoRpc:
    def echo(self, value):
        time.sleep(value.get("delay", 0))
        return value


class SlowRpc:
    def ingest(self, params):
        time.sleep(params.get("delay", 1))
        return {"cursor": params.get("cursor")}


class ProductionServerTests(unittest.TestCase):
    def start_server(self, rpc=None, cursor_store=None, workers=4):
        server = create_server(
            "127.0.0.1",
            0,
            workers=workers,
            queue_depth=8,
            rpc_client=rpc or EchoRpc(),
            cursor_store=cursor_store,
        )
        thread = threading.Thread(target=server.serve_forever, daemon=False)
        thread.start()
        self.addCleanup(self.stop_server, server, thread)
        return server, f"http://127.0.0.1:{server.server_port}"

    def stop_server(self, server, thread):
        if not server.draining:
            server.request_shutdown()
        thread.join(timeout=5)
        server._shutdown_complete.wait(timeout=5)

    def get(self, url):
        with urllib.request.urlopen(url, timeout=3) as response:
            return response.status, json.load(response)

    def test_concurrent_requests_do_not_share_state(self):
        server, base = self.start_server()
        results = {}
        errors = []

        def call(name, delay):
            try:
                request = urllib.request.Request(
                    base + "/api/rpc",
                    data=json.dumps({"method": "echo", "params": {"name": name, "delay": delay}}).encode(),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(request, timeout=3) as response:
                    results[name] = json.load(response)["result"]
            except Exception as exc:
                errors.append(exc)

        threads = [threading.Thread(target=call, args=(name, 0.15)) for name in ("a", "b", "c")]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=3)
        self.assertFalse(errors)
        self.assertEqual(set(results), {"a", "b", "c"})
        self.assertEqual({name: value["name"] for name, value in results.items()}, {"a": "a", "b": "b", "c": "c"})

    def test_health_and_readiness_are_separate(self):
        _, base = self.start_server()
        self.assertEqual(self.get(base + "/api/health")[0], 200)
        self.assertEqual(self.get(base + "/api/ready")[0], 200)

    def test_ingestion_persists_cursor_only_after_rpc_success(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "cursors.json"
            store = JsonCursorStore(path)
            server, base = self.start_server(rpc=SlowRpc(), cursor_store=store)
            request = urllib.request.Request(
                base + "/api/ingest",
                data=json.dumps({
                    "method": "ingest",
                    "params": {"cursor": 22},
                    "cursor_key": "invoice",
                    "cursor_value": 22,
                }).encode(),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(request, timeout=3) as response:
                self.assertEqual(response.status, 200)
            self.assertEqual(json.loads(path.read_text()), {"invoice": 22})

    def test_rpc_deadline(self):
        with self.assertRaises(RequestDeadlineExceeded):
            invoke_rpc(SlowRpc(), "ingest", {"delay": 1}, timeout=0.05)


class SigtermTest(unittest.TestCase):
    def test_sigterm_persists_cursors(self):
        with tempfile.TemporaryDirectory() as directory:
            cursor = Path(directory) / "cursors.json"
            cursor.write_text(json.dumps({"invoice": 7}))
            env = os.environ.copy()
            env["KARIS_PORT"] = "0"
            env["KARIS_CURSOR_STORE"] = str(cursor)
            process = subprocess.Popen(
                [sys.executable, str(BACKEND / "server.py")],
                cwd=str(BACKEND.parent),
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            time.sleep(0.3)
            process.send_signal(signal.SIGTERM)
            self.assertEqual(process.wait(timeout=5), 0)
            self.assertEqual(json.loads(cursor.read_text()), {"invoice": 7})


if __name__ == "__main__":
    unittest.main()
