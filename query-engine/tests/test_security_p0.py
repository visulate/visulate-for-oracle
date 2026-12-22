import os
import stat
import json
import shutil
import pytest

from sql2csv import create_app
from sql2csv.sql2csv import validate_readonly_sql, execute_sql_internal, _build_oracle_tls_dsn
from sql2csv.secure_credentials import SharedCredentialManager, SecureCredentialManager


class TestReadOnlySqlValidation:
    @pytest.mark.parametrize("query", [
        "SELECT 1 FROM dual",
        "select banner from v$version",
        "SELECT * FROM emp WHERE status = 'DELETE' AND action = 'DROP TABLE'",
        "SELECT updated_at, created_by FROM orders WHERE type = 'FUNCTION'",
        "WITH active AS (SELECT id, name FROM users WHERE active = 1) SELECT * FROM active;",
        "/* leading comment */ SELECT count(*) FROM dba_objects -- trailing comment",
    ])
    def test_allows_valid_readonly_selects(self, query):
        assert validate_readonly_sql(query) is True

    @pytest.mark.parametrize("query", [
        "",
        "   ",
        "DELETE FROM users",
        "UPDATE users SET admin = 1",
        "INSERT INTO users VALUES (1, 'a')",
        "DROP TABLE users",
        "TRUNCATE TABLE users",
        "ALTER TABLE users ADD col INT",
        "CREATE TABLE evil (id INT)",
        "GRANT DBA TO visulate",
        "SELECT 1; DROP TABLE users;",
        "SELECT 1; DELETE FROM users",
        "SELECT 1; COMMIT;",
        "SELECT * FROM users FOR UPDATE",
        "SELECT * FROM users FOR SHARE",
        "SELECT * INTO new_tbl FROM users",
        "WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d",
        "WITH u AS (UPDATE users SET x = 1 RETURNING *) SELECT * FROM u",
        "WITH FUNCTION f RETURN NUMBER IS PRAGMA AUTONOMOUS_TRANSACTION; BEGIN RETURN 1; END; SELECT f FROM dual",
        "BEGIN EXECUTE IMMEDIATE 'DROP TABLE users'; END;",
        "DECLARE x NUMBER; BEGIN x := 1; END;",
        "COPY users TO PROGRAM 'id'",
        "CALL dangerous_proc()",
        "DO $$ BEGIN PERFORM 1; END $$;",
    ])
    def test_rejects_non_select_and_bypass_attempts(self, query):
        assert validate_readonly_sql(query) is False

    def test_execute_sql_internal_rejects_write_queries_before_connecting(self, monkeypatch):
        app = create_app()
        with app.app_context():
            app.endpoints = {"testdb": {"dsn": "localhost:1521/test", "dbType": "oracle"}}
            with pytest.raises(ValueError, match="not of type SELECT"):
                execute_sql_internal("testdb", "DROP TABLE users", "u", "p")
            with pytest.raises(ValueError, match="not of type SELECT"):
                execute_sql_internal("testdb", "SELECT 1; DELETE FROM users", "u", "p")


class TestCredentialManagerHardening:
    def test_shared_manager_uses_full_sha256_and_mandatory_session_and_0600(self, tmp_path):
        mgr = SharedCredentialManager()
        mgr.storage_dir = str(tmp_path)

        token = mgr.create_credential_token("alice", "s3cr3t", "pdb21", "sess-abc-123")
        token_path = mgr._get_token_file_path(token)
        basename = os.path.basename(token_path)

        # Full 64-char SHA-256 hex digest in filename (not truncated 16-char prefix)
        assert basename.startswith("token_") and basename.endswith(".json")
        hex_part = basename[len("token_"):-len(".json")]
        assert len(hex_part) == 64

        # File permissions must be strictly 0o600
        mode = stat.S_IMODE(os.stat(token_path).st_mode)
        assert mode == 0o600

        # Mandatory session_id: None or empty string must NOT bypass session binding
        assert mgr.get_credentials(token, None) is None
        assert mgr.get_credentials(token, "") is None
        assert mgr.get_credentials(token, "wrong-session") is None
        assert mgr.get_credentials(token, "sess-abc-123") == ("alice", "s3cr3t", "pdb21")

        # Tampered stored token_hash must fail constant-time hash verification
        with open(token_path, "r") as f:
            payload = json.load(f)
        assert payload["token_hash"] == hex_part
        payload["token_hash"] = "0" * 64
        with open(token_path, "w") as f:
            json.dump(payload, f)
        assert mgr.get_credentials(token, "sess-abc-123") is None

    def test_in_memory_manager_requires_session_id(self):
        mgr = SecureCredentialManager()
        token = mgr.create_credential_token("bob", "pw", "pdb21", "sess-xyz")
        assert mgr.get_credentials(token, None) is None
        assert mgr.get_credentials(token, "") is None
        assert mgr.get_credentials(token, "sess-xyz") == ("bob", "pw", "pdb21")

    def test_instance_info_omits_sensitive_token_list(self, tmp_path):
        mgr = SharedCredentialManager()
        mgr.storage_dir = str(tmp_path)
        mgr.create_credential_token("alice", "pw", "pdb21", "sess-1")
        info = mgr.get_instance_info()
        assert "token_list" not in info
        assert "storage_dir" not in info
        assert info["active_tokens"] == 1


class TestMcpEndpointsHardening:
    def test_debug_credentials_endpoint_removed_and_status_sanitized(self):
        app = create_app()
        with app.test_client() as client:
            resp_debug = client.get("/mcp-sql/debug/credentials")
            assert resp_debug.status_code == 404

            resp_status = client.get("/mcp-sql/status")
            assert resp_status.status_code == 200
            body = resp_status.get_json()
            assert "credential_manager" not in body
            assert "token_list" not in json.dumps(body)

    def test_list_databases_does_not_leak_dsn_or_wallet_password(self):
        app = create_app()
        app.endpoints = {
            "secretdb": {
                "dsn": "10.0.0.5:2484/prod",
                "dbType": "oracle",
                "wallet_password": "SUPER_SECRET_WALLET_PW"
            }
        }
        with app.test_client() as client:
            resp = client.post("/mcp-sql/call_tool", json={"name": "list_databases", "arguments": {}})
            assert resp.status_code == 200
            text = resp.get_json()["content"][0]["text"]
            assert "secretdb: oracle" in text
            assert "SUPER_SECRET_WALLET_PW" not in text
            assert "10.0.0.5" not in text


class TestOracleTlsDsn:
    def test_build_oracle_tls_dsn(self):
        assert _build_oracle_tls_dsn("db.internal/orclpdb", True) == "tcps://db.internal:2484/orclpdb"
        assert _build_oracle_tls_dsn("db.internal:2484/orclpdb", True) == "tcps://db.internal:2484/orclpdb"
        assert _build_oracle_tls_dsn("tcps://db.internal:2484/orclpdb", True) == "tcps://db.internal:2484/orclpdb"


class TestUnifiedEndpointsConfig:
    def test_unified_format_enforces_sql_enabled_fail_closed_and_strips_secrets(self, tmp_path, monkeypatch):
        from sql2csv import parse_endpoints_config

        unified = {
            "endpoints": [
                {
                    "namespace": "dev-oracle",
                    "description": "Dev Oracle",
                    "sqlEnabled": True,
                    "connect": {
                        "poolAlias": "dev-oracle",
                        "dbType": "oracle",
                        "user": "visulate",
                        "password": "SHOULD_NEVER_BE_COPIED",
                        "passwordFile": "/run/secrets/dev_pw",
                        "passwordEnv": "VISULATE_DB_PASSWORD_DEV",
                        "connectString": "db.internal:2484/devpdb",
                        "tls": {"enabled": True, "matchServerDn": True},
                        "poolMin": 2,
                        "poolMax": 4,
                    },
                },
                {
                    "namespace": "prod-oracle",
                    "sqlEnabled": False,
                    "connect": {
                        "dbType": "oracle",
                        "connectString": "prod.internal:2484/prodpdb",
                    },
                },
                {
                    "namespace": "default-off-pg",
                    # sqlEnabled omitted -> fail-closed (disabled)
                    "connect": {
                        "dbType": "postgres",
                        "connectString": "pg.internal:5432/appdb",
                    },
                },
                {
                    "namespace": "string-true-rejected",
                    "sqlEnabled": "true",  # Must be strict boolean True
                    "connect": {
                        "dbType": "postgres",
                        "connectString": "pg.internal:5432/otherdb",
                    },
                },
                {
                    "namespace": "dev-pg",
                    "sqlEnabled": True,
                    "connect": {
                        "dbType": "postgres",
                        "user": "visulate",
                        "passwordEnv": "VISULATE_DB_PASSWORD_DEV_PG",
                        "connectString": "localhost:5432/odoo",
                        "tls": {"enabled": True, "sslMode": "verify-full", "caCertFile": "/etc/ssl/ca.pem"},
                    },
                },
            ]
        }

        parsed = parse_endpoints_config(unified)
        assert set(parsed.keys()) == {"dev-oracle", "dev-pg"}
        assert parsed["dev-oracle"]["dsn"] == "db.internal:2484/devpdb"
        assert parsed["dev-oracle"]["dbType"] == "oracle"
        assert parsed["dev-oracle"]["tls"] == {"enabled": True, "matchServerDn": True}
        for forbidden_key in ("user", "password", "passwordFile", "passwordEnv", "poolAlias", "poolMin", "poolMax"):
            assert forbidden_key not in parsed["dev-oracle"]
            assert forbidden_key not in parsed["dev-pg"]

        # End-to-end Flask app test via ENDPOINTS_FILE
        cfg_file = tmp_path / "endpoints.json"
        cfg_file.write_text(json.dumps(unified))
        monkeypatch.setenv("ENDPOINTS_FILE", str(cfg_file))
        app = create_app()
        with app.test_client() as client:
            assert client.get("/sql/dev-oracle").data == b"db.internal:2484/devpdb"
            assert client.get("/sql/dev-pg").data == b"localhost:5432/odoo"
            # Disabled / omitted endpoints return empty string on GET /sql/<ep> (hiding UI SQL editor)
            assert client.get("/sql/prod-oracle").data == b""
            assert client.get("/sql/default-off-pg").data == b""
            assert client.get("/sql/string-true-rejected").data == b""

    def test_legacy_flat_format_remains_supported(self):
        from sql2csv import parse_endpoints_config

        legacy = {
            "pdb21": "192.168.1.170:1522/pdb21.goldthorp.org",
            "odoo": {"dsn": "localhost:5432/odoo", "dbType": "postgres"},
            "disabled-legacy": {"dsn": "localhost:5432/secret", "dbType": "postgres", "sqlEnabled": False},
        }
        parsed = parse_endpoints_config(legacy)
        assert parsed["pdb21"] == "192.168.1.170:1522/pdb21.goldthorp.org"
        assert parsed["odoo"] == {"dsn": "localhost:5432/odoo", "dbType": "postgres"}
        assert "disabled-legacy" not in parsed
