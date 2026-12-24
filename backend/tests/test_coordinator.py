import sqlite3
import tempfile
import unittest
from pathlib import Path

from backend import coordinator


class CoordinatorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "state.db"
        self.conn = self.open_db()
        self.conn.executescript("""
            CREATE TABLE tasks (
                id TEXT PRIMARY KEY, title TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'planned',
                done INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL, details TEXT
            );
            CREATE TABLE task_steps (
                id TEXT PRIMARY KEY, task_id TEXT NOT NULL, step_key TEXT NOT NULL,
                title TEXT NOT NULL, role TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'queued', position INTEGER NOT NULL,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                UNIQUE(task_id, step_key),
                FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
            );
            CREATE TABLE step_dependencies (
                step_id TEXT NOT NULL, depends_on_step_id TEXT NOT NULL,
                PRIMARY KEY(step_id, depends_on_step_id),
                FOREIGN KEY(step_id) REFERENCES task_steps(id) ON DELETE CASCADE,
                FOREIGN KEY(depends_on_step_id) REFERENCES task_steps(id) ON DELETE CASCADE
            );
            INSERT INTO tasks(id,title,status,created_at,updated_at)
            VALUES ('t1','test task','planned','now','now');
            INSERT INTO task_steps(id,task_id,step_key,title,role,status,position,created_at,updated_at)
            VALUES
              ('s1','t1','research','Research','research','queued',0,'now','now'),
              ('s2','t1','build','Build','development','queued',1,'now','now');
            INSERT INTO step_dependencies(step_id,depends_on_step_id) VALUES ('s2','s1');
        """)
        coordinator.initialize(self.conn)

    def tearDown(self):
        self.conn.close()
        self.tmp.cleanup()

    def open_db(self):
        conn = sqlite3.connect(self.db_path, timeout=10)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    def test_dependency_scheduler_only_claims_ready_steps(self):
        ready = coordinator.ready_steps(self.conn, "t1")
        self.assertEqual([row["step_key"] for row in ready], ["research"])
        claimed = coordinator.claim_next_step(self.conn, "t1")
        self.assertEqual(claimed["step_key"], "research")
        self.assertIsNone(coordinator.claim_next_step(self.conn, "t1"))
        coordinator.complete_step(self.conn, "s1", {"facts": ["one"]})
        self.conn.commit()
        ready = coordinator.ready_steps(self.conn, "t1")
        self.assertEqual([row["step_key"] for row in ready], ["build"])
        self.assertEqual(coordinator.claim_next_step(self.conn, "t1")["step_key"], "build")

    def test_retry_cap_is_persisted(self):
        self.conn.execute("UPDATE task_steps SET max_attempts=2 WHERE id='s1'")
        self.conn.commit()
        first = coordinator.claim_next_step(self.conn, "t1")
        self.assertEqual(first["attempts"], 1)
        self.assertEqual(coordinator.fail_step(self.conn, "s1", "temporary")["status"], "queued")
        self.conn.commit()
        second = coordinator.claim_next_step(self.conn, "t1")
        self.assertEqual(second["attempts"], 2)
        failed = coordinator.fail_step(self.conn, "s1", "still broken")
        self.conn.commit()
        self.assertEqual(failed["status"], "failed")
        self.assertIsNone(coordinator.claim_next_step(self.conn, "t1"))

    def test_restart_reuses_idempotency_key_for_interrupted_attempt(self):
        first = coordinator.claim_next_step(self.conn, "t1")
        key = first["idempotency_key"]
        attempts = first["attempts"]
        self.conn.close()

        self.conn = self.open_db()
        coordinator.initialize(self.conn)
        self.assertEqual(coordinator.recover_interrupted(self.conn), 1)
        self.conn.commit()
        resumed = coordinator.claim_next_step(self.conn, "t1")
        self.assertEqual(resumed["attempts"], attempts)
        self.assertEqual(resumed["idempotency_key"], key)

    def test_review_rejection_requeues_until_review_cap(self):
        self.conn.execute("UPDATE task_steps SET max_review_rounds=1 WHERE id='s1'")
        self.conn.commit()
        coordinator.claim_next_step(self.conn, "t1")
        coordinator.complete_step(self.conn, "s1", {"draft": "v1"}, require_review=True)
        self.conn.commit()
        rejected = coordinator.submit_review(self.conn, "s1", False, "unsafe output")
        self.conn.commit()
        self.assertEqual(rejected["status"], "queued")
        self.assertEqual(rejected["review_round"], 1)
        coordinator.claim_next_step(self.conn, "t1")
        coordinator.complete_step(self.conn, "s1", {"draft": "v2"}, require_review=True)
        self.conn.commit()
        final = coordinator.submit_review(self.conn, "s1", False, "still unsafe")
        self.conn.commit()
        self.assertEqual(final["status"], "failed")

    def test_approval_survives_reopen_and_resumes_step(self):
        approval = coordinator.request_approval(
            self.conn, "s1", "publish_change", {"target": "production"}
        )
        self.conn.commit()
        self.assertEqual(approval["status"], "pending")
        self.conn.close()

        self.conn = self.open_db()
        coordinator.initialize(self.conn)
        resolved = coordinator.resolve_approval(self.conn, approval["id"], True, "approved")
        self.assertEqual(resolved["status"], "approved")
        self.conn.commit()
        step = self.conn.execute("SELECT status FROM task_steps WHERE id='s1'").fetchone()
        self.assertEqual(step["status"], "queued")
        self.assertEqual(coordinator.claim_next_step(self.conn, "t1")["step_key"], "research")

    def test_fastapi_coordinator_routes_register(self):
        from backend.main import app
        paths = {route.path for route in app.routes}
        self.assertIn("/api/tasks/{task_id}/claim-next", paths)
        self.assertIn("/api/approvals/{approval_id}/resolve", paths)

    def test_audit_is_append_only(self):
        coordinator.claim_next_step(self.conn, "t1")
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute("UPDATE coordinator_audit SET detail='tampered' WHERE id=1")
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute("DELETE FROM coordinator_audit WHERE id=1")


if __name__ == "__main__":
    unittest.main()
