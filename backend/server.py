import base64
import json
import logging
import os
import signal
import socket
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeoutError
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit


HOST = os.environ.get("KARIS_HOST", "127.0.0.1")
PORT = int(os.environ.get("KARIS_PORT", "8000"))
DEFAULT_REQUEST_DEADLINE = float(os.environ.get("KARIS_REQUEST_DEADLINE_SECONDS", "30"))
DEFAULT_WORKERS = int(os.environ.get("KARIS_HTTP_WORKERS", "32"))
DEFAULT_QUEUE_DEPTH = int(os.environ.get("KARIS_HTTP_QUEUE_DEPTH", "64"))


class RequestDeadlineExceeded(TimeoutError):
    pass


def invoke_rpc(rpc_client, method, *args, timeout=DEFAULT_REQUEST_DEADLINE, executor=None, **kwargs):
    """Invoke an RPC with a deadline.

    The RPC result is only visible to the caller after it completes within the
    deadline. Callers must therefore persist cursors only after this function
    returns successfully.
    """
    if not timeout or timeout <= 0:
        raise ValueError("RPC timeout must be positive")

    def call():
        target = getattr(rpc_client, method) if method is not None else rpc_client
        return target(*args, **kwargs)

    own_executor = executor is None
    pool = executor or ThreadPoolExecutor(max_workers=1)
    future = pool.submit(call)
    try:
        return future.result(timeout=timeout)
    except FuturesTimeoutError as exc:
        future.cancel()
        cancel = getattr(rpc_client, "cancel", None)
        if callable(cancel):
            try:
                cancel(method)
            except Exception:
                pass
        raise RequestDeadlineExceeded(f"RPC {method or 'call'} exceeded {timeout}s") from exc
    finally:
        if own_executor:
            pool.shutdown(wait=False, cancel_futures=True)


class JsonCursorStore:
    def __init__(self, path):
        self.path = Path(path)

    def load(self):
        if not self.path.exists():
            return {}
        with self.path.open("r", encoding="utf-8") as handle:
            value = json.load(handle)
        if not isinstance(value, dict):
            raise ValueError("cursor store must contain a JSON object")
        return value

    def persist(self, cursors):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, temporary = tempfile.mkstemp(prefix=f".{self.path.name}.", dir=str(self.path.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(cursors, handle, sort_keys=True)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, self.path)
        except Exception:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass
            raise


class ProductionThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = False
    allow_reuse_address = True

    def __init__(self, server_address, handler_class, *, workers=DEFAULT_WORKERS,
                 queue_depth=DEFAULT_QUEUE_DEPTH, rpc_client=None, cursor_store=None,
                 rpc_executor=None):
        if workers < 1 or queue_depth < 0:
            raise ValueError("workers must be positive and queue_depth non-negative")
        self.worker_limit = workers
        self.queue_depth = queue_depth
        self._worker_slots = threading.Semaphore(workers)
        self._request_lock = threading.Lock()
        self._tracked_requests = 0
        self.draining = False
        self.ready = True
        self.rpc_client = rpc_client
        self.cursor_store = cursor_store
        self.rpc_executor = rpc_executor or ThreadPoolExecutor(max_workers=workers)
        self.cursors = {}
        self._cursors_lock = threading.Lock()
        self._ingestion_lock = threading.Lock()
        self._shutdown_complete = threading.Event()
        if cursor_store is not None:
            self.cursors = cursor_store.load()
        super().__init__(server_address, handler_class)

    def process_request(self, request, client_address):
        with self._request_lock:
            if self._tracked_requests >= self.worker_limit + self.queue_depth:
                rejected = True
            else:
                rejected = False
                self._tracked_requests += 1
        if rejected:
            try:
                request.sendall(
                    b"HTTP/1.1 503 Service Unavailable\r\n"
                    b"Content-Type: application/json\r\n"
                    b"Retry-After: 1\r\n"
                    b"Connection: close\r\n\r\n"
                    b"{\"error\":\"server capacity unavailable\"}"
                )
            except OSError:
                pass
            self.close_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            with self._request_lock:
                self._tracked_requests -= 1
            raise

    def process_request_thread(self, request, client_address):
        try:
            self._worker_slots.acquire()
            try:
                self.finish_request(request, client_address)
            except Exception:
                self.handle_error(request, client_address)
        finally:
            try:
                self.shutdown_request(request)
            finally:
                self._worker_slots.release()
                with self._request_lock:
                    self._tracked_requests -= 1

    def execute_ingestion(self, method, params, cursor_key=None, cursor_value=None, timeout=DEFAULT_REQUEST_DEADLINE):
        # Serializing mutations prevents concurrent requests from committing
        # cursors out of order.
        with self._ingestion_lock:
            result = invoke_rpc(
                self.rpc_client,
                method,
                params,
                timeout=timeout,
                executor=self.rpc_executor,
            )
            if cursor_key is not None:
                with self._cursors_lock:
                    candidate = dict(self.cursors)
                    candidate[cursor_key] = cursor_value
                    if self.cursor_store is not None:
                        self.cursor_store.persist(candidate)
                    self.cursors = candidate
            return result

    def persist_cursors(self):
        if self.cursor_store is not None:
            with self._cursors_lock:
                self.cursor_store.persist(dict(self.cursors))

    def request_shutdown(self):
        if self.draining:
            return
        self.draining = True
        self.ready = False

        def shutdown_worker():
            try:
                self.shutdown()
                self.server_close()
                self.persist_cursors()
            finally:
                self.rpc_executor.shutdown(wait=True, cancel_futures=True)
                self._shutdown_complete.set()

        threading.Thread(target=shutdown_worker, name="karis-graceful-shutdown", daemon=False).start()

    def shutdown_gracefully(self):
        self.request_shutdown()
        self._shutdown_complete.wait()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        return

    def _allowed_origin(self):
        origin = self.headers.get("Origin")
        configured = os.environ.get("KARIS_CORS_ALLOWED_ORIGINS", "*")
        allowed = {item.strip() for item in configured.split(",") if item.strip()}
        if "*" in allowed:
            return "*"
        if origin in allowed:
            return origin
        return None

    def _send_json(self, status, payload, request_id=None):
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        origin = self._allowed_origin()
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Vary", "Origin")
        if request_id:
            self.send_header("X-Request-ID", request_id)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _request_id(self):
        return self.headers.get("X-Request-ID") or str(uuid.uuid4())

    def _log(self, status, started, request_id):
        record = {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "level": "info",
            "event": "http_request",
            "request_id": request_id,
            "method": self.command,
            "path": urlsplit(self.path).path,
            "status": status,
            "duration_ms": round((time.monotonic() - started) * 1000, 3),
        }
        print(json.dumps(record, separators=(",", ":")), flush=True)

    def do_OPTIONS(self):
        request_id = self._request_id()
        self.send_response(204)
        origin = self._allowed_origin()
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Request-ID")
        self.send_header("Content-Length", "0")
        self.end_headers()
        self._log(204, time.monotonic(), request_id)

    def do_GET(self):
        started = time.monotonic()
        request_id = self._request_id()
        path = urlsplit(self.path).path
        if path == "/api/health":
            status, payload = 200, {"status": "ok", "service": "karis-ky-backend"}
        elif path in ("/api/ready", "/api/readiness"):
            if self.server.ready and not self.server.draining:
                status, payload = 200, {"status": "ready"}
            else:
                status, payload = 503, {"status": "not_ready"}
        elif path == "/api/contract-summary":
            status, payload = 200, {
                "name": "karis-ky Escrow Contracts",
                "description": "Soroban smart contracts for invoice liquidity on Stellar.",
                "entrypoints": ["init", "fund", "settle", "withdraw"],
            }
        else:
            status, payload = 404, {"error": "not found"}
        self._send_json(status, payload, request_id)
        self._log(status, started, request_id)

    def do_POST(self):
        started = time.monotonic()
        request_id = self._request_id()
        path = urlsplit(self.path).path
        if path not in ("/api/rpc", "/api/ingest"):
            self._send_json(404, {"error": "not found"}, request_id)
            self._log(404, started, request_id)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length) or b"{}")
            if not isinstance(body, dict):
                raise ValueError("request body must be a JSON object")
            method = body.get("method")
            params = body.get("params", [])
            timeout = float(body.get("timeout", DEFAULT_REQUEST_DEADLINE))
            if not isinstance(method, str) or not method:
                raise ValueError("method is required")
            if path == "/api/ingest":
                cursor_key = body.get("cursor_key")
                cursor_value = body.get("cursor_value")
                result = self.server.execute_ingestion(
                    method, params, cursor_key, cursor_value, timeout
                )
            else:
                result = invoke_rpc(
                    self.server.rpc_client,
                    method,
                    params,
                    timeout=timeout,
                    executor=self.server.rpc_executor,
                )
            status, payload = 200, {"result": result}
        except RequestDeadlineExceeded as exc:
            status, payload = 504, {"error": str(exc)}
        except (json.JSONDecodeError, ValueError, TypeError) as exc:
            status, payload = 400, {"error": str(exc)}
        except Exception as exc:
            status, payload = 502, {"error": str(exc)}
        self._send_json(status, payload, request_id)
        self._log(status, started, request_id)


def create_server(host=HOST, port=PORT, *, workers=DEFAULT_WORKERS,
                  queue_depth=DEFAULT_QUEUE_DEPTH, rpc_client=None,
                  cursor_store=None):
    return ProductionThreadingHTTPServer(
        (host, port),
        Handler,
        workers=workers,
        queue_depth=queue_depth,
        rpc_client=rpc_client,
        cursor_store=cursor_store,
    )


def main():
    cursor_path = os.environ.get("KARIS_CURSOR_STORE", "data/cursors.json")
    server = create_server(cursor_store=JsonCursorStore(cursor_path))

    def handle_signal(signum, frame):
        server.request_shutdown()

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)
    print(f"Backend listening on http://{HOST}:{PORT}", flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        server.request_shutdown()
        server._shutdown_complete.wait()


if __name__ == "__main__":
    main()
