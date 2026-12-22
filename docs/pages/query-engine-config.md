* TOC
{:toc id="toc"}
# SQL Query Engine Configuration

The SQL Query Engine exposes a REST API to generate CSV files from user supplied SQL. An HTTP POST request is made to the SQL Query endpoint passing the SQL statement. The SQL Query Engine makes a database connection, executes the query and then closes the connection. Results are returned to the user as CSV or JSON.

![Database Connections](/images/database-connections.png)

Access to this feature is controlled by a configuration file. This allows a DBA to limit the list of database environments that allow SQL access. For example, they may wish to allow access for development databases but not production.

## endpoints.json file

Both the **API Server** and the **SQL Query Engine** share a single pure JSON `endpoints.json` file. Per-environment SQL access is controlled by the `"sqlEnabled"` boolean flag on each entry (fail-closed: defaults to `false` if omitted). The SQL Query Engine ignores all API-server credential (`user`, `passwordFile`, `passwordEnv`) and connection-pool fields, and only exposes endpoints where `"sqlEnabled": true`.

```json
{
  "endpoints": [
    {
      "namespace": "oracle_dev",
      "description": "Development Oracle Database (One-Way TLS/TCPS)",
      "sqlEnabled": true,
      "connect": {
        "poolAlias": "oracle_dev",
        "dbType": "oracle",
        "user": "visulate",
        "passwordFile": "/run/secrets/visulate_oracle_dev_password",
        "connectString": "db.internal:2484/ORCLPDB1",
        "tls": {
          "enabled": true,
          "matchServerDn": true,
          "serverCertDn": "CN=db.internal,O=Example"
        }
      }
    },
    {
      "namespace": "postgres_prod",
      "description": "Production PostgreSQL (Catalog Only — SQL Disabled)",
      "sqlEnabled": false,
      "connect": {
        "poolAlias": "postgres_prod",
        "dbType": "postgres",
        "user": "visulate",
        "passwordFile": "/run/secrets/visulate_postgres_prod_password",
        "connectString": "pg.internal:5432/appdb",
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

### One-Way TLS / TCPS Connections (Oracle and PostgreSQL)

- `connectString`: Easy Connect string (`host:port/service`, `tcps://host:2484/service`) or TNS descriptor.
- `dbType`: `"oracle"` (default) or `"postgres"`.
- `sqlEnabled`: Set to `true` to enable the SQL Query Editor and MCP SQL tools for this database; omit or set to `false` to disable SQL access.
- `tls` (Oracle): `true` (converts Easy Connect to `tcps://` with default port `2484`) or `{ "enabled": true, "port": 2484, "matchServerDn": true, "serverCertDn": "..." }`.
- `tls` (PostgreSQL): `true` (`sslmode=require`) or `{ "enabled": true, "sslMode": "verify-full", "caCertFile": "/path/to/ca.pem" }`. Global fallbacks `DB_SSL_MODE`, `PGSSLMODE`, and `PGSSLROOTCERT` are also supported.

*(Backward compatibility: the legacy flat key-value `endpoints.json` format such as `{"oracle18XE": "host:1521/XEPDB1"}` continues to be accepted by the SQL Query Engine if you have not yet migrated to the unified format.)*

### Read-Only Enforcement and Query Limits

Both `/sql` and MCP `execute_sql` enforce strict read-only execution:
- Only a single `SELECT` (or read-only `WITH ... SELECT`) statement is permitted; multi-statement SQL, DDL/DML/PLSQL blocks, data-modifying CTEs, `FOR UPDATE`/`FOR SHARE`, and `SELECT ... INTO` are rejected.
- Oracle runs `SET TRANSACTION READ ONLY` with `call_timeout`; PostgreSQL enforces `connection.set_session(readonly=True, autocommit=False)`, `default_transaction_read_only=on`, and `statement_timeout`.
- Tune query execution limits with `QUERY_TIMEOUT_MS` (default `60000` ms) and `MCP_MAX_ROWS` (default `10000` rows).

## /endpoints API

The API server exposes an `/endpoints` endpoint which returns a list of valid endpoints based on the [database registration file](/pages/database-registration.html#database-registration-file). Use the /endpoints API to generate a default configuration file for your environment:

```shell
curl http://load-balancer-ip/endpoints/ > endpoints.json
```

Edit the generated file to remove any entries you don't want to expose. Note: Do not edit individual endpoint keys or connect string values. The UI will not enable the query editor for database endpoints where the API Server and SQL Query Engine values do not match.

## Edit the endpoints.json for a VM deployment

In a VM deployment the *endpoints.json* file is located in the **/home/visulate/config** directory. ssh into the VM to change its value and then restart the service using docker-compose:

```
cd /home/visulate
sudo vi config/endpoints.json
docker-compose down
docker-compose up -d
```

## Apply the endpoints.json file as a new secret for a Kubernetes deployment

Generate a kubernetes secret from the file with a key of `endpoints.json`:

```shell
kubectl create secret generic sql-endpoints --from-file=endpoints.json=./endpoints.json
```

Note: the secret name is not important but it's key must be `endpoints.json`

use kubectl to verify the secret has been applied

```
kubectl get secret
NAME                                            TYPE                                  DATA   AGE
other entries ...

sql-endpoints                                   Opaque                                1      10d
```

## Update the SQL Query Engine deployment

Find the deployment name:

```shell
kubectl get deploy
NAME                                               READY   UP-TO-DATE   AVAILABLE   AGE
visulate-for-oracle-1107-visulate-for-oracle-api   1/1     1            1           3d1h
visulate-for-oracle-1107-visulate-for-oracle-sql   1/1     1            1           3d1h
visulate-for-oracle-1107-visulate-for-oracle-ui    1/1     1            1           3d1h
```

Download the deployment manifest:

```shell
kubectl get deploy visulate-for-oracle-1107-visulate-for-oracle-sql \
 -oyaml > sql-deployment.yaml
```

Edit the config-endpoints-volume entry in the manifest:

```yaml
      volumes:
      - name: config-endpoints-volume
        secret:
          defaultMode: 420
          secretName: sql-endpoints
```

Validate the edited file:

```shell
$ kubectl apply --dry-run=client --validate -f sql-deployment.yaml
```

Apply the file:

```shell
$ kubectl apply --validate -f sql-deployment.yaml
```

## Test the connections

Use curl to verify the connections. A GET request for a given endpoint should return its connect string. For example, with the endpoints.json example shown above:

```shell
$ curl http:\\load-balancer-ip/sql/vis115
db135.visulate.net:88521/vis115
```

## Timeout Duration

By default, SQL Query Engine database calls time out after 60 seconds (`QUERY_TIMEOUT_MS=60000`) and load balancer backends after 30–300 seconds. Both can be adjusted via environment variables and your load balancer backend configuration.