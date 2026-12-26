"""Standard-library test suite for Personal AI Hub (v0.4.0).

Uses a local loopback HTTP mock server simulating Ollama's /api/tags and /api/chat
endpoints. Runs without Ollama installed and without extra test packages.
FastAPI endpoint tests run automatically when FastAPI and httpx are installed.
"""
from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from backend.calculator import (
    MAX_EXPRESSION_LENGTH,
    CalculatorError,
    calculate,
    extract_calculator_expression,
)
from backend.ollama_provider import (
    InvalidConfigError,
    ModelNotFoundError,
    ProviderError,
    ProviderUnreachableError,
    check_ollama,
    run_ollama_chat,
    validate_loopback_url,
)


class _MockOllamaState:
    def __init__(self) -> None:
        self.models: list[str] = ["qwen3:8b", "llama3.2:3b"]
        self.chat_status: int = 200
        self.chat_body: Any = {
            "model": "qwen3:8b",
            "message": {"role": "assistant", "content": "Mocked local response."},
            "done": True,
        }
        self.raw_body: str | None = None
        self.last_chat_request: dict[str, Any] | None = None
        self.chat_calls: int = 0


def _start_mock_server(state: _MockOllamaState) -> tuple[ThreadingHTTPServer, str]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/api/tags":
                payload = {"models": [{"name": name} for name in state.models]}
                body = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:  # noqa: N802
            if self.path == "/api/chat":
                state.chat_calls += 1
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length).decode("utf-8")
                state.last_chat_request = json.loads(raw)
                if state.raw_body is not None:
                    body = state.raw_body.encode("utf-8")
                else:
                    body = json.dumps(state.chat_body).encode("utf-8")
                self.send_response(state.chat_status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}"


def _unused_port_url() -> str:
    server = ThreadingHTTPServer(("127.0.0.1", 0), BaseHTTPRequestHandler)
    port = server.server_address[1]
    server.server_close()
    return f"http://127.0.0.1:{port}"


class CalculatorTests(unittest.TestCase):
    def test_exact_arithmetic_and_symbols(self) -> None:
        self.assertEqual(calculate("0.1 + 0.2")["result"], "0.3")
        self.assertEqual(calculate("(128 * 64) + 19")["result"], "8211")
        self.assertEqual(calculate("1,000 × 64 ÷ 8")["result"], "8000")
        self.assertEqual(calculate("2^10")["result"], "1024")
        self.assertEqual(calculate("25 // 4")["result"], "6")
        self.assertEqual(calculate("25 % 4")["result"], "1")
        self.assertEqual(calculate("-(-5 + 2)")["result"], "3")
        self.assertEqual(calculate("25000 / 64")["result"], "390.625")

    def test_rejects_injection_and_bounds(self) -> None:
        bad_expressions = [
            "",
            "   ",
            "__import__('os').system('echo hi')",
            "open('/etc/passwd')",
            "eval('1+1')",
            "True + 1",
            "1 / 0",
            "10 % 0",
            "10 // 0",
            "2 ** 1001",
            "10 ** 101",
            "(-2) ** 0.5",
            "a + b",
            "1 + " * 40 + "1",
            "(" * 25 + "1" + ")" * 25,
            "1" * (MAX_EXPRESSION_LENGTH + 1),
        ]
        for expr in bad_expressions:
            with self.assertRaises(CalculatorError, msg=f"Should reject {expr!r}"):
                calculate(expr)

    def test_extract_calculator_expression(self) -> None:
        self.assertEqual(extract_calculator_expression("= 128 * 64"), "128 * 64")
        self.assertEqual(extract_calculator_expression("calc: 12 + 34"), "12 + 34")
        self.assertEqual(extract_calculator_expression("Calculate: (5+5)*2"), "(5+5)*2")
        self.assertEqual(extract_calculator_expression("(12 + 8) * 3.5"), "(12 + 8) * 3.5")
        self.assertIsNone(extract_calculator_expression("How many stacks of oak planks do I need in Minecraft?"))
        self.assertIsNone(extract_calculator_expression("Line 1\n= 2 + 2"))
        self.assertIsNone(extract_calculator_expression("42"))


class OllamaProviderTests(unittest.TestCase):
    def setUp(self) -> None:
        self.state = _MockOllamaState()
        self.server, self.url = _start_mock_server(self.state)

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def test_validate_loopback_url_allows_loopback(self) -> None:
        self.assertEqual(validate_loopback_url("http://127.0.0.1:11434/"), "http://127.0.0.1:11434")
        self.assertEqual(validate_loopback_url("http://localhost:11434"), "http://localhost:11434")
        self.assertEqual(validate_loopback_url("http://[::1]:11434"), "http://[::1]:11434")

    def test_validate_loopback_url_blocks_remote_and_bad_urls(self) -> None:
        for bad in (
            "",
            "https://api.openai.com/v1",
            "http://192.168.1.50:11434",
            "http://user:pass@127.0.0.1:11434",
            "http://127.0.0.1:11434?x=1",
            "ftp://127.0.0.1:11434",
        ):
            with self.assertRaises(InvalidConfigError, msg=f"Should reject {bad}"):
                validate_loopback_url(bad)

    def test_check_ollama_ready_and_missing_model(self) -> None:
        ok = check_ollama(self.url, "qwen3:8b")
        self.assertTrue(ok.reachable)
        self.assertTrue(ok.model_ready)
        self.assertIsNone(ok.error)
        self.assertEqual(ok.models, ["qwen3:8b", "llama3.2:3b"])

        missing = check_ollama(self.url, "does-not-exist:1b")
        self.assertTrue(missing.reachable)
        self.assertFalse(missing.model_ready)
        self.assertIn("not installed", missing.error or "")

        unset = check_ollama(self.url, "")
        self.assertTrue(unset.reachable)
        self.assertFalse(unset.model_ready)
        self.assertIn("Select an installed model", unset.error or "")

    def test_check_ollama_unreachable(self) -> None:
        offline = check_ollama(_unused_port_url(), "qwen3:8b")
        self.assertFalse(offline.reachable)
        self.assertFalse(offline.model_ready)
        self.assertIn("Cannot reach Ollama", offline.error or "")

    def test_run_ollama_chat_success_sends_role_and_memory(self) -> None:
        result = run_ollama_chat(
            base_url=self.url,
            model="qwen3:8b",
            task_title="Outline study plan",
            role="research",
            context_notes=["Exam is on Friday"],
        )
        self.assertEqual(result["output"], "Mocked local response.")
        self.assertEqual(result["model"], "qwen3:8b")
        self.assertEqual(result["role"], "research")
        sent = self.state.last_chat_request
        assert sent is not None
        self.assertFalse(sent["stream"])
        self.assertIn("Research specialist", sent["messages"][0]["content"])
        self.assertIn("Exam is on Friday", sent["messages"][1]["content"])

    def test_run_ollama_chat_errors(self) -> None:
        self.state.chat_status = 404
        self.state.chat_body = {"error": "model 'missing' not found"}
        with self.assertRaises(ModelNotFoundError):
            run_ollama_chat(base_url=self.url, model="missing", task_title="Test")

        self.state.chat_status = 200
        self.state.raw_body = "{not valid json"
        with self.assertRaises(ProviderError):
            run_ollama_chat(base_url=self.url, model="qwen3:8b", task_title="Test")

        self.state.raw_body = None
        self.state.chat_body = {"model": "qwen3:8b", "message": {"content": "   "}}
        with self.assertRaises(ProviderError):
            run_ollama_chat(base_url=self.url, model="qwen3:8b", task_title="Test")

        with self.assertRaises(ProviderUnreachableError):
            run_ollama_chat(base_url=_unused_port_url(), model="qwen3:8b", task_title="Test")


try:
    import fastapi  # noqa: F401
    from fastapi.testclient import TestClient

    HAS_FASTAPI = True
except ImportError:
    HAS_FASTAPI = False


@unittest.skipUnless(HAS_FASTAPI, "fastapi not installed in this environment")
class CoordinatorApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_dir = Path(self.tmpdir.name)
        os.environ["AI_HUB_DATA_DIR"] = str(self.db_dir)

        # Create a legacy v0.2.0 SQLite DB first to verify safe additive migration.
        legacy_db = self.db_dir / "state.db"
        conn = sqlite3.connect(legacy_db)
        conn.executescript("""
        CREATE TABLE tasks (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'awaiting_execution',
            done INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            details TEXT
        );
        INSERT INTO tasks VALUES ('legacy-1', 'Old v0.2 task', 'awaiting_execution', 0,
                                  '2026-12-20T00:00:00+00:00', '2026-12-20T00:00:00+00:00',
                                  'Received by local coordinator.');
        """)
        conn.commit()
        conn.close()

        import importlib
        import backend.main as main_mod

        self.main_mod = importlib.reload(main_mod)
        self.main_mod.DATA_DIR = self.db_dir
        self.main_mod.DB_PATH = legacy_db
        self.main_mod.initialize()
        self.client = TestClient(self.main_mod.app)

        self.mock_state = _MockOllamaState()
        self.mock_server, self.mock_url = _start_mock_server(self.mock_state)

    def tearDown(self) -> None:
        self.mock_server.shutdown()
        self.mock_server.server_close()
        self.tmpdir.cleanup()

    def test_migration_multiline_calc_and_run_lifecycle(self) -> None:
        # Legacy task survives migration.
        tasks = self.client.get("/api/tasks").json()
        self.assertEqual(len(tasks), 1)
        self.assertEqual(tasks[0]["id"], "legacy-1")
        self.assertEqual(tasks[0]["role"], "coordinator")

        # Reject non-loopback URL.
        bad = self.client.put("/api/provider/settings", json={"ollama_base_url": "https://example.com"})
        self.assertEqual(bad.status_code, 400)

        # Configure mock loopback Ollama and verify health.
        cfg = self.client.put(
            "/api/provider/settings",
            json={"ollama_base_url": self.mock_url, "ollama_model": "qwen3:8b", "default_role": "development"},
        )
        self.assertEqual(cfg.status_code, 200)
        self.assertTrue(cfg.json()["status"]["model_ready"])

        health = self.client.get("/api/health").json()
        self.assertTrue(health["ok"])
        self.assertEqual(health["version"], "0.5.0")
        self.assertEqual(health["max_task_length"], 8000)
        self.assertTrue(health["calculator"]["enabled"])
        self.assertTrue(health["provider"]["model_ready"])

        # Direct /api/calc endpoint works and blocks unsafe input.
        calc_ok = self.client.post("/api/calc", json={"expression": "(128 * 64) + 19"})
        self.assertEqual(calc_ok.status_code, 200)
        self.assertEqual(calc_ok.json()["result"], "8211")
        calc_bad = self.client.post("/api/calc", json={"expression": "__import__('os')"})
        self.assertEqual(calc_bad.status_code, 400)

        # Task creation accepts multi-line prompts up to 8,000 chars and rejects >8,000.
        long_prompt = ("Line one with details.\n" * 60) + "Final question."
        self.assertGreater(len(long_prompt), 1000)
        created = self.client.post("/api/tasks", json={"title": long_prompt}).json()
        self.assertEqual(created["status"], "awaiting_execution")
        self.assertEqual(created["role"], "development")
        self.assertEqual(created["title"], long_prompt.strip())
        self.assertEqual(created["run_count"], 0)
        self.assertIsNone(created["output"])

        too_long = self.client.post("/api/tasks", json={"title": "x" * 8001})
        self.assertEqual(too_long.status_code, 422)

        # Explicit calculator task bypasses Ollama entirely.
        calc_task = self.client.post("/api/tasks", json={"title": "= 0.1 + 0.2"}).json()
        calls_before = self.mock_state.chat_calls
        calc_run = self.client.post(f"/api/tasks/{calc_task['id']}/run", json={})
        self.assertEqual(calc_run.status_code, 200)
        self.assertEqual(self.mock_state.chat_calls, calls_before)
        self.assertEqual(calc_run.json()["provider"], "calculator")
        self.assertEqual(calc_run.json()["task"]["model"], "deterministic-calculator")
        self.assertIn("Result: 0.3", calc_run.json()["task"]["output"])

        # Explicit invalid calculator task persists honest failed state.
        bad_calc_task = self.client.post("/api/tasks", json={"title": "calc: 1 / 0"}).json()
        bad_calc_run = self.client.post(f"/api/tasks/{bad_calc_task['id']}/run", json={})
        self.assertEqual(bad_calc_run.status_code, 400)
        self.assertEqual(bad_calc_run.json()["error_code"], "calculator_error")
        self.assertEqual(bad_calc_run.json()["task"]["status"], "failed")
        self.assertIn("Division by zero", bad_calc_run.json()["task"]["error"])

        # Manual run on normal task calls Ollama and persists output + artifact.
        run_res = self.client.post(f"/api/tasks/{created['id']}/run", json={})
        self.assertEqual(run_res.status_code, 200)
        body = run_res.json()
        self.assertEqual(body["task"]["status"], "completed")
        self.assertEqual(body["task"]["output"], "Mocked local response.")
        self.assertEqual(body["task"]["run_count"], 1)

        # Simulate Ollama failure -> persists honest failed state and preserves prior output.
        self.mock_state.chat_status = 404
        self.mock_state.chat_body = {"error": "model 'qwen3:8b' not found"}
        fail_res = self.client.post(f"/api/tasks/{created['id']}/run", json={})
        self.assertEqual(fail_res.status_code, 400)
        failed_task = fail_res.json()["task"]
        self.assertEqual(failed_task["status"], "failed")
        self.assertIn("not found", failed_task["error"])
        self.assertEqual(failed_task["output"], "Mocked local response.")
        self.assertEqual(failed_task["run_count"], 2)


    def test_widgets_api_and_legacy_artifact_migration(self):
        import sqlite3
        from backend import main as hub_main
        from backend.widgets import STARTER_HOURGLASS_ID

        # Confirm starter widget was seeded once
        widgets = self.client.get("/api/artifacts?kind=widget_html").json()
        self.assertTrue(any(w["id"] == STARTER_HOURGLASS_ID for w in widgets))

        # Confirm health reports v0.5.0 and widget capabilities
        health = self.client.get("/api/health").json()
        self.assertEqual(health["version"], "0.5.0")
        self.assertTrue(health["widgets"]["enabled"])
        self.assertEqual(health["widgets"]["sandbox_attr"], "allow-scripts")

        # Preview starter widget
        prev = self.client.post(f"/api/artifacts/{STARTER_HOURGLASS_ID}/preview")
        self.assertEqual(prev.status_code, 200)
        pdata = prev.json()
        self.assertEqual(pdata["sandbox"], "allow-scripts")
        self.assertNotIn("allow-same-origin", pdata["sandbox"])
        self.assertIn("Content-Security-Policy", pdata["srcdoc"])
        self.assertIn("02:00", pdata["srcdoc"])

        # Manual widget save + list + delete
        created = self.client.post(
            "/api/widgets",
            json={"title": "Test Counter", "html": "<div><button id='b'>0</button><script>b.onclick=()=>b.textContent++</script></div>"},
        )
        self.assertEqual(created.status_code, 201)
        wid = created.json()["id"]
        self.assertEqual(created.json()["kind"], "widget_html")
        self.assertEqual(created.json()["source"], "manual")
        del_res = self.client.delete(f"/api/artifacts/{wid}")
        self.assertEqual(del_res.status_code, 204)

        # Reject invalid / plain-text widget
        bad = self.client.post("/api/widgets", json={"title": "Bad", "html": "just text"})
        self.assertEqual(bad.status_code, 400)

        # Configure mock Ollama URL & model first
        self.client.put(
            "/api/provider/settings",
            json={"ollama_base_url": self.mock_url, "ollama_model": "qwen3:8b"},
        )

        # Widget builder task returning fenced HTML saves as widget_html
        self.mock_state.chat_status = 200
        self.mock_state.chat_body = {
            "message": {"content": "```html\n<!doctype html><html><body><h1>Hi</h1></body></html>\n```"}
        }
        wtask = self.client.post("/api/tasks", json={"title": "Make a greeting widget", "role": "widget"}).json()
        wrun = self.client.post(f"/api/tasks/{wtask['id']}/run", json={})
        self.assertEqual(wrun.status_code, 200)
        self.assertEqual(wrun.json()["artifact_kind"], "widget_html")

        # Widget builder task returning prose saves honestly as text with note
        self.mock_state.chat_body = {"message": {"content": "Use two bottles and dry sand."}}
        ptask = self.client.post("/api/tasks", json={"title": "Build a sand timer", "role": "widget"}).json()
        prun = self.client.post(f"/api/tasks/{ptask['id']}/run", json={})
        self.assertEqual(prun.status_code, 200)
        self.assertEqual(prun.json()["artifact_kind"], "text")
        self.assertTrue(prun.json()["note"])

        # Legacy artifact migration preserves old text rows
        with sqlite3.connect(hub_main.DB_PATH) as conn:
            conn.execute(
                "INSERT INTO artifacts(id, task_id, title, content, created_at) VALUES (?, NULL, ?, ?, ?)",
                ("legacy-art-1", "Old note", "Preserved content", "2026-12-24T00:00:00+00:00"),
            )
            conn.commit()
        hub_main.initialize()
        legacy = self.client.get("/api/artifacts/legacy-art-1")
        self.assertEqual(legacy.status_code, 200)
        self.assertEqual(legacy.json()["content"], "Preserved content")
        self.assertEqual(legacy.json()["kind"], "text")





class WidgetTests(unittest.TestCase):
    def test_extract_fenced_html_and_ignore_prose(self):
        from backend.widgets import extract_widget_html

        prose = "Get two plastic bottles and fill one with dry sand."
        self.assertIsNone(extract_widget_html(prose))

        fenced = "Here you go:\n```html\n<!doctype html><html><body><div>Hi</div></body></html>\n```"
        extracted = extract_widget_html(fenced)
        self.assertIsNotNone(extracted)
        self.assertIn("<div>Hi</div>", extracted)

        svg = "<svg viewBox='0 0 10 10'><circle cx='5' cy='5' r='4'/></svg>"
        self.assertEqual(extract_widget_html(svg), svg)

    def test_validate_starter_hourglass_clean(self):
        from backend.widgets import STARTER_HOURGLASS_HTML, validate_widget_html

        report = validate_widget_html(STARTER_HOURGLASS_HTML)
        self.assertTrue(report["ok"])
        self.assertEqual(report["warning_count"], 0)
        self.assertEqual(report["sandbox_attr"], "allow-scripts")
        self.assertNotIn("allow-same-origin", report["sandbox_attr"])
        self.assertIn("connect-src 'none'", report["csp_policy"])
        self.assertTrue(any("CPU" in lim or "infinite" in lim for lim in report["limitations"]))

    def test_validate_flags_risky_patterns_and_size_cap(self):
        from backend.widgets import MAX_WIDGET_BYTES, validate_widget_html

        risky = (
            "<html><head><meta http-equiv='refresh' content='0;url=https://evil.example'>"
            "<base href='https://evil.example/'></head><body>"
            "<script>fetch('http://127.0.0.1:8000/api/tasks'); localStorage.getItem('x'); "
            "window.parent.postMessage('hi','*'); eval('1+1');</script>"
            "<img src='https://cdn.example/a.png'></body></html>"
        )
        report = validate_widget_html(risky)
        self.assertTrue(report["ok"])  # Advisory warnings, sandbox enforces boundary
        codes = {w["code"] for w in report["warnings"]}
        self.assertTrue({"network_api", "external_url", "parent_access", "storage_access", "dynamic_eval", "meta_refresh", "base_tag"}.issubset(codes))

        too_big = "<div>" + ("a" * MAX_WIDGET_BYTES) + "</div>"
        big_report = validate_widget_html(too_big)
        self.assertFalse(big_report["ok"])
        self.assertTrue(any("limit" in e for e in big_report["errors"]))

        empty_report = validate_widget_html("   ")
        self.assertFalse(empty_report["ok"])

        plain_report = validate_widget_html("just plain text, no tags")
        self.assertFalse(plain_report["ok"])

    def test_wrap_widget_srcdoc_injects_csp_and_strips_refresh_and_base(self):
        from backend.widgets import wrap_widget_srcdoc

        raw = (
            "<!doctype html><html><head>"
            "<meta http-equiv='refresh' content='0;url=https://evil.example'>"
            "<base href='https://evil.example/'>"
            "</head><body><div>Safe</div></body></html>"
        )
        wrapped = wrap_widget_srcdoc(raw)
        self.assertIn('http-equiv="Content-Security-Policy"', wrapped)
        self.assertIn("default-src &#x27;none&#x27;", wrapped)
        self.assertIn("connect-src &#x27;none&#x27;", wrapped)
        self.assertNotIn("http-equiv='refresh'", wrapped.lower())
        self.assertNotIn("<base ", wrapped.lower())

        frag = wrap_widget_srcdoc("<div id='box'>Hello</div>")
        self.assertIn("<!doctype html>", frag.lower())
        self.assertIn('http-equiv="Content-Security-Policy"', frag)
        self.assertIn("<div id='box'>Hello</div>", frag)



if __name__ == "__main__":
    unittest.main()
