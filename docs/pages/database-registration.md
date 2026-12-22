* TOC
{:toc id="toc"}

# Database Setup and Registration

This guide describes how to prepare Oracle and PostgreSQL databases for use with Visulate and register them in the application catalog.

## Step 1: Database Account Setup
Visulate needs to read the data dictionary in each registered database. Create a dedicated user with the minimum required privileges in each database you want to catalog.

### Create the VISULATE user
Login to SQL*Plus as SYSTEM and create a database user called "VISULATE" and grant CREATE SESSION, SELECT_CATALOG_ROLE and SELECT ANY DICTIONARY privileges:

```sql
create user visulate identified by &password;
alter user visulate account unlock;
grant create session to visulate;
grant select any dictionary to visulate;
grant select_catalog_role to visulate;
```

### Why these privileges?
- **CREATE SESSION**: Required for database connections.
- **SELECT ANY DICTIONARY**: Grants Read access on Data Dictionary tables owned by SYS (excluding sensitive password/history tables). Visulate accesses some tables directly for performance.
- **SELECT_CATALOG_ROLE**: Required for `DBMS_METADATA` calls used by the DDL download and AI documentation features.

### PostgreSQL Setup
Create a dedicated role with access to the metadata catalogs. For PostgreSQL 14+, use the predefined `pg_read_all_data` and `pg_read_all_stats` roles.

```sql
CREATE ROLE visulate WITH LOGIN PASSWORD 'your_secure_password';
GRANT pg_read_all_data TO visulate;
GRANT pg_read_all_stats TO visulate;
```

For older versions, manually grant USAGE on schemas and SELECT on tables:
```sql
GRANT USAGE ON SCHEMA public TO visulate;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO visulate;
```

> [!IMPORTANT]
> For security, the account must be called "VISULATE" and must not have additional privileges. The API server verifies these privileges on startup and will reject connections that are over-privileged.

---

## Step 2: Database Registration
Each database in the Visulate catalog must be registered. The API server resolves credentials dynamically at runtime when initializing each connection pool—so passwords never need to be stored in plaintext inside the registration file.

### Unified Registration File (`endpoints.json`)
Both the **API Server** and the **SQL Query Engine** share a single pure JSON file called `endpoints.json` (no plaintext passwords). The API Server locates the file in the following order:
1. `DB_CONFIG_FILE` or `ENDPOINTS_FILE` environment variable (if set).
2. `config/endpoints.json` (recommended pure JSON — parsed strictly with `JSON.parse()` without executing JavaScript).
3. `config/database.json` or legacy `config/database.js` (backward-compatible fallback).

The SQL Query Engine reads the exact same file (via `ENDPOINTS_FILE` / `DB_CONFIG_FILE` or `sql2csv/config/endpoints.json`), ignores all API-server credential and pool fields, and **only enables SQL access for endpoints where `"sqlEnabled": true`** (fail-closed — defaults to `false`).

See `api-server/config/endpoints.example.json` for a complete template.

### Runtime Credential Resolution
For each endpoint, `user` and `password` are resolved at connection-pool creation time using vendor-agnostic mechanisms (no Oracle Wallet or cloud-specific SDK dependencies required):

1. **Secret file (`passwordFile` / `userFile` — Recommended for Production):** Reads the secret at runtime from an in-memory or read-only mounted file (e.g. **GCP Secret Manager via Kubernetes Secrets Store CSI Driver**, Cloud Run Secret volume, Kubernetes Secret volume mounts, Docker Secrets `/run/secrets/*`, Vault Agent files, or a `0600` file on a VM). Rotated secret files are picked up when pools reconnect.
2. **Environment variable (`passwordEnv` / `userEnv`):** Reads a named environment variable at runtime (e.g. Cloud Run Secret Manager env injection, Kubernetes `secretKeyRef`, or an untracked `.env` file).
3. **Convention fallbacks:** If neither `passwordFile` nor `passwordEnv` is set, Visulate checks `VISULATE_DB_PASSWORD_FILE_<ID>`, `VISULATE_DB_PASSWORD_<ID>` (where `<ID>` is the uppercased, underscore-normalized `poolAlias`/`namespace`), `VISULATE_DB_PASSWORD_FILE`, and `VISULATE_DB_PASSWORD`.
4. **Legacy inline `password`:** Disabled by default whenever `NODE_ENV=production` or `ALLOW_PLAINTEXT_DB_PASSWORDS=false`.

**Sample `endpoints.json`:**
```json
{
  "endpoints": [
    {
      "namespace": "prod_oracle",
      "description": "Oracle Production (One-Way TLS/TCPS, catalog only)",
      "sqlEnabled": false,
      "connect": {
        "poolAlias": "prod_oracle",
        "dbType": "oracle",
        "user": "visulate",
        "passwordFile": "/run/secrets/visulate_prod_oracle_password",
        "connectString": "prod-scan.internal:2484/PROD",
        "tls": {
          "enabled": true,
          "matchServerDn": true,
          "serverCertDn": "CN=prod-scan.internal,O=Example"
        },
        "poolMin": 4,
        "poolMax": 4,
        "poolIncrement": 0
      }
    },
    {
      "namespace": "dev_postgres",
      "description": "Postgres Development (One-Way TLS, SQL Editor enabled)",
      "sqlEnabled": true,
      "connect": {
        "poolAlias": "dev_postgres",
        "dbType": "postgres",
        "user": "visulate",
        "passwordEnv": "VISULATE_DB_PASSWORD_DEV_POSTGRES",
        "connectString": "pg-host.internal:5432/postgres",
        "tls": {
          "enabled": true,
          "sslMode": "verify-full",
          "caCertFile": "/etc/ssl/certs/db-ca.pem"
        }
      }
    }
  ]
}
```

### One-Way TLS / TCPS (No mTLS or Oracle Wallet Required)
Visulate supports encrypted database transport using standard one-way TLS without client wallets or mTLS:

- **Oracle (`tcps`):**
  - Set `"tls": true` (defaults to port `2484` if omitted and wraps Easy Connect strings as `tcps://host:port/service`), or provide `"tls": { "enabled": true, "port": 2484, "serverCertDn": "CN=...", "matchServerDn": true }` to verify the server certificate DN.
  - `api-server/database-setup/sqlnet.ora` configures `SSL_CLIENT_AUTHENTICATION = FALSE` (one-way TLS), `SSL_SERVER_DN_MATCH = ON`, and `SQLNET.ENCRYPTION_CLIENT = REQUESTED` for Native Network Encryption on TCP connections.
- **PostgreSQL (`ssl`):**
  - Set `"tls": true` (defaults to `verify-full`) or `"tls": { "enabled": true, "sslMode": "verify-full", "caCertFile": "/path/to/ca.pem" }`.
  - Global environment fallbacks `DB_SSL_MODE`, `PGSSLMODE`, and `PGSSLROOTCERT` are also honored.

---

## Step 3: Registration on VM
In a VM deployment, both `visapi` and `vissql` mount `/home/visulate/config`. Follow these steps to register a new connection:

1. **SSH into the VM**: Connect to your Visulate instance.
2. **Store the password in a `0600` secret file (or `/home/visulate/.env`)**:
   ```bash
   sudo mkdir -p /home/visulate/secrets
   printf '%s' 'YourSecurePassword' | sudo tee /home/visulate/secrets/visulate_prod_oracle_password >/dev/null
   sudo chmod 600 /home/visulate/secrets/visulate_prod_oracle_password
   ```
   Ensure `/home/visulate/secrets:/run/secrets:ro` is mounted in `docker-compose.yaml` (or use `passwordEnv` with `/home/visulate/.env`).
3. **Edit the Unified Config**:
   ```bash
   cd /home/visulate
   sudo vi config/endpoints.json
   ```
4. **Add Connection Details**: Add a new object to the `endpoints` array following the sample above. Set `"sqlEnabled": true` if you want to enable the SQL Query Editor and NL2SQL tools for that database, or `"sqlEnabled": false` to restrict it to catalog browsing only.
5. **Restart Services**:
   ```bash
   docker-compose down && docker-compose up -d
   ```

---

## Specialized Environments

### Oracle Autonomous Database (ADB) — One-Way TLS (Walletless)
Oracle Autonomous Database supports **one-way TLS (TCPS)** without downloading or managing an Oracle mTLS Wallet. Enable one-way TLS in the OCI Console (Access Control List / private endpoint) and copy the walletless TCPS connect string into `endpoints.json` (set `"sqlEnabled": true` if you also want NL2SQL / SQL Query Editor access):

```json
{
  "namespace": "my_adb",
  "description": "Autonomous Database (One-Way TLS)",
  "sqlEnabled": true,
  "connect": {
    "poolAlias": "my_adb",
    "dbType": "oracle",
    "user": "visulate",
    "passwordFile": "/run/secrets/visulate_my_adb_password",
    "connectString": "(description=(retry_count=20)(retry_delay=3)(address=(protocol=tcps)(port=1521)(host=example.adb.us-ashburn-1.oraclecloud.com))(connect_data=(service_name=example_my_adb_tp.adb.oraclecloud.com))(security=(ssl_server_dn_match=yes)))",
    "poolMin": 4,
    "poolMax": 4,
    "poolIncrement": 0
  }
}
```

### Oracle E-Business Suite (EBS)
EBS databases contain thousands of schemas and tens of thousands of packages. Visulate provides a specialized **Product Prefix Navigation Filter** to handle this volume.

- **Object Search**: Access EBS objects directly by name (e.g., `AP_BANK_ACCOUNTS_ALL`).
- **Product Filtering**: Select a product prefix (e.g., `AR_` for Receivables) to limit the schema and object lists to relevant items, significantly improving navigation speed in high-density environments.

---

## Verification
Call the `endpoints` API or check the UI dropdown:
```bash
curl http://localhost/endpoints/
```
