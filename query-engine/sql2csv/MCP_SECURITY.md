# MCP Security Architecture

## Overview

The Query Engine's MCP (Model Context Protocol) implementation provides temporary, session-bound credential tokens and strict read-only SQL validation to eliminate plaintext password reuse in API calls and logs while protecting target databases from unauthorized writes.

## Solution Architecture

### SharedCredentialManager

The query engine stores encrypted credential tokens in `/dev/shm` (RAM-only `tmpfs`) so multiple Gunicorn workers can validate tokens without writing credentials to persistent disk.

#### Key Security Controls

1. **RAM-Only Encrypted Storage**:
   - Passwords are encrypted with Fernet (`cryptography.fernet.Fernet`) using an ephemeral in-memory key before being written to `/dev/shm/mcp_credentials/`.
   - No persistent disk storage; `/dev/shm/mcp_credentials/` is cleared on startup and container restart.
   - Multi-worker Gunicorn shares the ephemeral key via `--preload` and `MCP_CREDENTIAL_KEY` (generated in RAM by `start.sh` if unset).
2. **Full 256-Bit Token Hashing & Constant-Time Verification**:
   - Tokens are generated with `secrets.token_urlsafe(32)` (256 bits of entropy).
   - Token files are indexed by the full 64-character SHA-256 hex digest (`token_<sha256>.json`), and the full `token_hash` is stored in the payload and verified via `hmac.compare_digest()` on every lookup.
3. **Mandatory Session Binding**:
   - Every token is bound to a browser/client `session_id` at creation time.
   - Lookups require a matching non-empty `session_id` (verified with `hmac.compare_digest()`). Missing or mismatched session IDs are rejected.
4. **Atomic `0600` File Creation**:
   - Temporary files are created with `os.open(..., os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)` (no umask race window), exclusively locked via `fcntl.flock`, flushed, and atomically renamed.
5. **No Credential Debug Leaks**:
   - Debug endpoints that enumerate active tokens or session metadata are disabled/removed; `/mcp-sql/status` and `list_databases` return only non-sensitive database names and types (no DSNs, token prefixes, or active usernames).
6. **Strict Read-Only SQL Enforcement**:
   - Both `/sql` and MCP `execute_sql` enforce single-statement read-only SQL validation (`validate_readonly_sql`), rejecting multi-statement queries, DDL/DML/DCL/PLSQL blocks, Oracle `WITH FUNCTION`/`PROCEDURE`, PostgreSQL data-modifying CTEs, `FOR UPDATE`/`FOR SHARE`, and `SELECT ... INTO`.
   - Driver-level read-only sessions and timeouts (`QUERY_TIMEOUT_MS`, `MCP_MAX_ROWS`) are enforced for both Oracle and PostgreSQL.

## Workflow

### Token Creation
```text
1. Client calls /mcp-sql/call_tool with create_credential_token (database, username, password, session_id)
2. System generates 32-byte CSPRNG token and computes full 256-bit SHA-256 digest
3. Password is encrypted with the ephemeral Fernet key and written atomically (mode 0600) to /dev/shm/mcp_credentials/token_<sha256>.json
4. Opaque token is returned to the caller
```

### Token Usage
```text
1. Client calls execute_sql with database, sql, credential_token, and session_id
2. Query engine validates single-statement read-only SQL before opening any DB connection
3. System verifies full token_hash, expiry, mandatory session_id binding, and target database in constant time
4. Decrypted credentials are used to execute the read-only query and discarded when the connection closes
```

### Token Cleanup
- Expired tokens are removed automatically on creation and access.
- Tokens can be revoked immediately via `revoke_credential_token` or `revoke_session`.
- All `/dev/shm/mcp_credentials/` files are cleared on startup and container stop.

## Configuration

- **Default Expiry**: 30 minutes
- **Storage Location**: `/dev/shm/mcp_credentials/` (mode `0700` dir, `0600` files)
- **Ephemeral Encryption Key**: `MCP_CREDENTIAL_KEY` (auto-generated ephemerally in `start.sh` when unset)
- **Query Timeout**: `QUERY_TIMEOUT_MS` (default `60000` ms)
- **MCP Row Cap**: `MCP_MAX_ROWS` (default `10000` rows)

## Production Deployment

Run Gunicorn with `--preload` so all workers share the same in-memory ephemeral Fernet key:

```bash
gunicorn --preload --worker-tmp-dir /dev/shm --workers=2 --threads=4 \
    --worker-class=gthread --bind 0.0.0.0:5000 "sql2csv:create_app()"
```

## MCP Tool Usage

### `create_credential_token`
```json
{
  "name": "create_credential_token",
  "arguments": {
    "database": "pdb21",
    "username": "RNTMGR2",
    "password": "<password>",
    "session_id": "550e8400-e29b-41d4-a716-446655440000",
    "expiry_minutes": 30
  }
}
```

### `execute_sql`
```json
{
  "name": "execute_sql",
  "arguments": {
    "database": "pdb21",
    "credential_token": "<opaque-token>",
    "session_id": "550e8400-e29b-41d4-a716-446655440000",
    "sql": "SELECT COUNT(*) FROM user_tables"
  }
}
```

### `revoke_credential_token`
```json
{
  "name": "revoke_credential_token",
  "arguments": {
    "credential_token": "<opaque-token>"
  }
}
```
