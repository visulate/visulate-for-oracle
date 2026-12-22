import csv
import sys
import re
import simplejson as json
import oracledb
import psycopg2
import psycopg2.extras
import sqlparse
from sqlparse import tokens as sql_tokens
import base64
import time
import datetime
import os

from flask import (
    Blueprint, Response, request, abort, current_app, make_response
)

bp = Blueprint('sql2csv', __name__, url_prefix='/')

def fail_request(code, description):
    current_app.logger.error(description)
    abort(code, description=description)

class Line(object):
    def __init__(self):
        self._line = None
    def write(self, line):
        self._line = line
    def read(self):
        return self._line

def format_bytes(num):
    """Convert bytes to KB, MB, GB or TB"""
    step_unit = 1024
    for x in ['bytes', 'KB', 'MB', 'GB', 'TB']:
        if num < step_unit:
            return "%3.1f %s" % (num, x)
        num /= step_unit

_FORBIDDEN_SQL_KEYWORDS = frozenset({
    'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT', 'REPLACE',
    'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'COMMENT',
    'GRANT', 'REVOKE', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'LOCK',
    'COPY', 'CALL', 'DO', 'EXEC', 'EXECUTE', 'BEGIN', 'DECLARE',
    'PRAGMA', 'VACUUM', 'ANALYZE', 'CLUSTER', 'SET', 'PURGE',
    'FLASHBACK', 'AUDIT', 'NOAUDIT', 'INTO', 'EXPLAIN',
    'FUNCTION', 'PROCEDURE', 'PACKAGE', 'TRIGGER', 'SHARING',
})


def _iter_significant_tokens(statement):
    """Yield non-whitespace, non-comment leaf tokens from a sqlparse Statement."""
    for tok in statement.flatten():
        if tok.is_whitespace:
            continue
        if tok.ttype in sql_tokens.Comment:
            continue
        yield tok


def validate_readonly_sql(sql_query):
    """
    Strictly validates that `sql_query` is a single, read-only SELECT (or read-only WITH ... SELECT) statement.
    Rejects:
      - Multi-statement payloads (e.g. `SELECT 1; DROP TABLE ...`)
      - Any DML/DDL/DCL/TCL/PLSQL keywords (including Postgres data-modifying CTEs and Oracle WITH FUNCTION/PROCEDURE)
      - SELECT ... FOR UPDATE / FOR SHARE locking clauses
      - SELECT ... INTO
    Returns True if valid, False otherwise.
    """
    if not isinstance(sql_query, str) or not sql_query.strip():
        return False

    parsed = sqlparse.parse(sql_query)
    if not parsed:
        return False

    # Collect statements that actually contain non-whitespace, non-comment tokens
    non_empty_stmts = []
    for stmt in parsed:
        sig = [t for t in _iter_significant_tokens(stmt) if not (t.ttype is sql_tokens.Punctuation and t.value == ';')]
        if sig:
            non_empty_stmts.append((stmt, sig))

    # Reject empty or multi-statement SQL
    if len(non_empty_stmts) != 1:
        return False

    main_stmt, sig_tokens = non_empty_stmts[0]
    first_tok = sig_tokens[0]
    first_upper = first_tok.value.upper()

    # Must begin with SELECT or WITH (CTEs)
    if first_upper not in ('SELECT', 'WITH'):
        return False

    # If starting with WITH, ensure a SELECT keyword actually appears
    has_select = (first_upper == 'SELECT')

    for idx, tok in enumerate(sig_tokens):
        # Skip string literals and quoted identifiers
        if tok.ttype in sql_tokens.String or tok.ttype in sql_tokens.Literal:
            continue

        upper_val = tok.value.upper()

        # Check keyword / DML / DDL tokens (and also unquoted identifiers that sqlparse may classify as Name for Oracle/PG commands like COPY/DO/PRAGMA/EXEC/TRUNCATE)
        is_kw = tok.is_keyword or tok.ttype in (sql_tokens.Keyword, sql_tokens.DML, sql_tokens.DDL, sql_tokens.Keyword.DML, sql_tokens.Keyword.DDL, sql_tokens.Keyword.CTE)
        if is_kw and upper_val == 'SELECT':
            has_select = True

        if is_kw and upper_val in _FORBIDDEN_SQL_KEYWORDS:
            return False

        # Catch keywords that some sqlparse versions classify as Name when not preceded by dot (not table.column)
        prev_is_dot = idx > 0 and sig_tokens[idx - 1].value == '.'
        if not prev_is_dot and upper_val in ('COPY', 'PRAGMA', 'EXECUTE', 'EXEC', 'TRUNCATE', 'DECLARE', 'BEGIN', 'MERGE', 'DO', 'CALL'):
            if tok.ttype not in sql_tokens.String and not (tok.value.startswith('"') and tok.value.endswith('"')):
                return False

        # Reject locking clauses: FOR UPDATE / FOR SHARE / FOR NO KEY UPDATE / FOR KEY SHARE
        if is_kw and upper_val == 'FOR' and idx + 1 < len(sig_tokens):
            next_upper = sig_tokens[idx + 1].value.upper()
            if next_upper in ('UPDATE', 'SHARE', 'NO', 'KEY'):
                return False

    return has_select


def get_option(option, default):
    """Return an option from the query options dictionary"""
    query = request.json or {}
    options = query.get('options')
    if options is not None:
        return options.get(option, default)
    else:
        return default

def dump_oracle_object_to_dict(obj):
    """Recursively converts an oracledb.Object into a dictionary or list."""
    if not isinstance(obj, oracledb.Object):
        return obj

    if obj.type.iscollection:
        result = []
        if hasattr(obj, 'aslist'):
            for value in obj.aslist():
                result.append(dump_oracle_object_to_dict(value))
        return result
    else:
        result = {}
        for attr in obj.type.attributes:
            try:
                value = getattr(obj, attr.name)
                result[attr.name] = dump_oracle_object_to_dict(value)
            except AttributeError:
                result[attr.name] = f"Error: Attribute '{attr.name}' not found/accessible"
        return result

def convert_db_value(value, download_lobs_flag):
    """Converts a database value to a Python-friendly format."""
    if isinstance(value, oracledb.LOB):
        if download_lobs_flag.upper() == 'Y':
            try:
                lob_data = value.read()
                if value.type == oracledb.DB_TYPE_BLOB:
                    return base64.b64encode(lob_data).decode('utf-8')
                return lob_data
            except Exception as e:
                return f"ERROR_LOB_DOWNLOAD: {str(e)}"
        else:
            lobsize = sys.getsizeof(value)
            return f'LOB (size: {format_bytes(lobsize)})'
    elif isinstance(value, bytes):
        return value.decode('utf-8', errors='replace')
    elif isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    elif isinstance(value, oracledb.Object):
        return dump_oracle_object_to_dict(value)
    else:
        return value

def output_type_handler(cursor, name, default_type, size, precision, scale):
    """Modify the fetched data types for LOB and OBJECT columns (Oracle only)."""
    if default_type == oracledb.DB_TYPE_CLOB:
        return cursor.var(oracledb.DB_TYPE_LONG_STR, arraysize=cursor.arraysize)
    if default_type == oracledb.DB_TYPE_BLOB:
        return cursor.var(oracledb.DB_TYPE_LONG_RAW, arraysize=cursor.arraysize)
    return None

def pipe_results_as_csv(connection, cursor, start_time, download_lobs):
    """Loop through a SQL statement's result set and return as a CSV stream"""
    if cursor is None:
        connection.close()
        return Response('Statement processed', mimetype='text/csv')

    csv_header = get_option('csv_header', 'n').lower()

    def generate(download_lobs_arg):
        line = Line()
        writer = csv.writer(line, lineterminator='\n', quoting=csv.QUOTE_NONNUMERIC)
        
        is_postgres = hasattr(connection, 'cursor_factory')
        if is_postgres:
            columns = [desc[0] for desc in cursor.description]
        else:
            columns = [col[0] for col in cursor.description]

        if csv_header == 'y':
            writer.writerow(columns)
            yield line.read()

        try:
            for row in cursor:
                # If row is a dict (Postgres with RealDictCursor), convert to list
                if isinstance(row, dict):
                    row_values = [convert_db_value(row[col], download_lobs_arg) for col in columns]
                else:
                    row_values = [convert_db_value(val, download_lobs_arg) for val in row]
                
                writer.writerow(row_values)
                yield line.read()
            
            connection.close()
        except Exception as e:
            current_app.logger.error(f"Error during CSV streaming: {str(e)}")
            yield f"ERROR: {str(e)}"
        finally:
            try:
                cursor.close()
            except:
                pass
            try:
                connection.close()
            except:
                pass

    return Response(generate(download_lobs), mimetype='text/csv')

def pipe_results_as_json(connection, cursor, start_time, download_lobs):
    """Loop through a SQL statement's result set and return as a JSON object"""
    if cursor is None:
        connection.close()
        return Response('{"message": "Statement processed"}', mimetype='application/json')

    is_postgres = hasattr(connection, 'cursor_factory')

    def generate(download_lobs_arg):
        if is_postgres:
            columns = [desc[0] for desc in cursor.description]
        else:
            columns = [col[0] for col in cursor.description]

        yield('{\n')
        yield(f'"columns":{json.dumps(columns)}, \n')
        yield('"rows": [\n')
        try:
            firstRow = True
            for row in cursor:
                if firstRow:
                    firstRow = False
                else:
                    yield (',\n')

                row_dict = {}
                if is_postgres:
                    # row is already a dict-like object if using RealDictCursor
                    for k, v in row.items():
                        row_dict[k] = convert_db_value(v, download_lobs_arg)
                else:
                    for i, col_value in enumerate(row):
                        col_name = columns[i]
                        row_dict[col_name] = convert_db_value(col_value, download_lobs_arg)

                yield(json.dumps(row_dict, default=str))

            yield('\n],')
            yield(f'"executionTime":{json.dumps(time.time() - start_time)} \n')
            yield('}')
        except Exception as e:
            current_app.logger.error(f"Error during JSON streaming: {str(e)}")
            yield(json.dumps({"error": f"Internal Server Error: {str(e)}"}))
        finally:
            try:
                cursor.close()
            except:
                pass
            try:
                connection.close()
            except:
                pass

    return Response(generate(download_lobs), mimetype='application/json')

def _build_oracle_tls_dsn(dsn, tls_cfg):
    """Normalizes an Oracle Easy Connect DSN to TCPS when one-way TLS is configured."""
    if not dsn or not tls_cfg:
        return dsn
    dsn_str = str(dsn).strip()
    if dsn_str.lower().startswith('tcps://') or '(protocol=tcps)' in dsn_str.lower():
        return dsn_str
    if '(' in dsn_str:
        return dsn_str
    clean = re.sub(r'^tcp://', '', dsn_str, flags=re.IGNORECASE)
    if ':' not in clean.split('/')[0] and '/' in clean:
        host, svc = clean.split('/', 1)
        port = tls_cfg.get('port', 2484) if isinstance(tls_cfg, dict) else 2484
        return f"tcps://{host}:{port}/{svc}"
    return f"tcps://{clean}"


def get_connection(username, password, params):
    """Get a database connection (Oracle or Postgres) with TLS/TCPS and read-only session enforcement."""
    db_type = params.get("dbType", "oracle")
    timeout_ms = int(os.getenv("QUERY_TIMEOUT_MS", "60000"))
    try:
        if db_type == "postgres":
            dsn = params.get("dsn")
            tls_cfg = params.get("tls") or params.get("ssl")
            sslmode = params.get("sslmode") or params.get("sslMode") or os.getenv("DB_SSL_MODE") or os.getenv("PGSSLMODE")
            sslrootcert = params.get("sslrootcert") or os.getenv("PGSSLROOTCERT")
            if isinstance(tls_cfg, dict):
                if tls_cfg.get("enabled", True):
                    sslmode = sslmode or tls_cfg.get("sslmode") or tls_cfg.get("sslMode") or ("verify-full" if tls_cfg.get("caCertFile") else "require")
                    sslrootcert = sslrootcert or tls_cfg.get("caCertFile") or tls_cfg.get("sslrootcert")
            elif tls_cfg is True and not sslmode:
                sslmode = "require"

            connect_kwargs = {
                "user": username,
                "password": password,
                "cursor_factory": psycopg2.extras.RealDictCursor,
                "options": f"-c statement_timeout={timeout_ms} -c default_transaction_read_only=on",
            }
            if sslmode:
                connect_kwargs["sslmode"] = sslmode
            if sslrootcert:
                connect_kwargs["sslrootcert"] = sslrootcert

            if '/' in dsn and ':' in dsn and ' ' not in dsn and '=' not in dsn:
                host_port, dbname = dsn.split('/')
                host, port = host_port.split(':')
                connect_kwargs.update({"host": host, "port": port, "database": dbname})
                connection = psycopg2.connect(**connect_kwargs)
            else:
                connection = psycopg2.connect(dsn, **connect_kwargs)
            connection.set_session(readonly=True, autocommit=False)
            return connection
        else:
            dsn = params.get("dsn")
            tls_cfg = params.get("tls") or params.get("ssl")
            connect_kwargs = {
                "user": username,
                "password": password,
            }
            # One-way TLS/TCPS support (no Oracle Wallet / mTLS required)
            if tls_cfg is True or (isinstance(tls_cfg, dict) and tls_cfg.get("enabled", True)):
                dsn = _build_oracle_tls_dsn(dsn, tls_cfg if isinstance(tls_cfg, dict) else {})
                if isinstance(tls_cfg, dict):
                    if tls_cfg.get("serverCertDn"):
                        connect_kwargs["ssl_server_cert_dn"] = tls_cfg["serverCertDn"]
                    if "matchServerDn" in tls_cfg:
                        connect_kwargs["ssl_server_dn_match"] = bool(tls_cfg["matchServerDn"])
            if params.get("ssl_server_cert_dn"):
                connect_kwargs["ssl_server_cert_dn"] = params["ssl_server_cert_dn"]
            if "ssl_server_dn_match" in params:
                connect_kwargs["ssl_server_dn_match"] = bool(params["ssl_server_dn_match"])

            connect_kwargs["dsn"] = dsn
            connection = oracledb.connect(**connect_kwargs)
            connection.call_timeout = timeout_ms
            connection.outputtypehandler = output_type_handler
            return connection
    except Exception as e:
        fail_request(401, description=str(e))

def get_cursor(connection, sql, binds):
    """Create a cursor and execute a SQL statement in read-only transaction mode."""
    is_postgres = hasattr(connection, 'cursor_factory')
    try:
        cursor = connection.cursor()
        if not is_postgres:
            cursor.execute("set transaction read only")
            
        if binds is None or not binds:
            cursor.execute(sql)
        else:
            if is_postgres:
                # Convert Oracle-style binds to Postgres
                if isinstance(binds, dict):
                    # Convert :name to %(name)s
                    pg_sql = re.sub(r':(\w+)', r'%(\1)s', sql)
                    cursor.execute(pg_sql, binds)
                else:
                    # Convert :1, :2 or :any to %s for positional binds
                    pg_sql = re.sub(r':\w+', '%s', sql)
                    cursor.execute(pg_sql, binds)
            else:
                cursor.execute(sql, binds)
        return cursor
    except Exception as e:
        fail_request(400, description=str(e))

@bp.route('/healthz')
@bp.route('/')
def healthz():
    return "healthy"

@bp.route('/sql/<endpoint>', methods=['GET'])
def get_endpoint(endpoint):
    params = current_app.endpoints.get(endpoint)
    if params is None:
        return ""
    if isinstance(params, str):
        return params
    return params.get('dsn', '')

@bp.route('/sql', methods=['POST'])
@bp.route('/sql/<endpoint>', methods=['POST'])
def run_sql(endpoint=None):
    """Main entry point for running SQL and streaming results"""
    start_time = time.time()
    if not request.json or 'sql' not in request.json:
        fail_request(400, description="Missing 'sql' in request body")
    
    sql = request.json.get('sql')
    if endpoint is None:
        endpoint = request.json.get('endpoint')
    
    # Get credentials from X-DB-Credentials header or similar
    auth = request.headers.get('X-DB-Credentials')
    if auth:
        try:
            decoded_auth = base64.b64decode(auth).decode('utf-8')
            if ':' in decoded_auth:
                username, password = decoded_auth.split(':', 1)
            elif '/' in decoded_auth:
                parts = decoded_auth.split('/', 1)
                username = parts[0]
                if '@' in parts[1]:
                    password, _ = parts[1].split('@', 1)
                else:
                    password = parts[1]
            else:
                username = decoded_auth
                password = ""
        except Exception as e:
            fail_request(401, description=f"Invalid X-DB-Credentials header: {str(e)}")
    else:
        # Fallback to basic auth
        if request.authorization:
            username = request.authorization.username
            password = request.authorization.password
        else:
            fail_request(401, description="Missing database credentials")

    params = get_connection_params(endpoint)
    options = validate_options(request.json.get('options'))
    
    # Strictly validate SQL - single read-only SELECT statement only
    if not validate_readonly_sql(sql):
        fail_request(403, description="SQL statement is not of type SELECT")

    # Validate binds
    binds = request.json.get('binds')
    if binds:
        if isinstance(binds, list):
            for item in binds:
                if isinstance(item, dict):
                    fail_request(400, description="Bind variables must be a simple array")
        elif not isinstance(binds, dict):
            fail_request(400, description="Bind variables must be a simple array or object")

    download_lobs = get_option('download_lobs', 'N')
    
    # Determine output format
    output_format = get_option('format', None)
    if not output_format:
        if request.headers.get('Accept') == 'application/json':
            output_format = 'json'
        else:
            output_format = 'csv'

    connection = get_connection(username, password, params)
    cursor = get_cursor(connection, sql, binds)

    if output_format == 'csv':
        return pipe_results_as_csv(connection, cursor, start_time, download_lobs)
    else:
        return pipe_results_as_json(connection, cursor, start_time, download_lobs)

def execute_sql_internal(endpoint, sql_query, username, password):
    """Internal function to execute read-only SQL queries for MCP endpoints."""
    connection = None
    cursor = None
    try:
        conn_params = get_connection_params(endpoint)
        sql_query_clean = (sql_query or "").strip()
        if not validate_readonly_sql(sql_query_clean):
            raise ValueError("SQL statement is not of type SELECT")
        sql_query_for_execution = sql_query_clean.rstrip(';')

        connection = get_connection(username, password, conn_params)
        is_postgres = hasattr(connection, 'cursor_factory')
        
        cursor = get_cursor(connection, sql_query_for_execution, None)

        max_rows = int(os.getenv("MCP_MAX_ROWS", "10000"))
        if is_postgres:
            rows = cursor.fetchmany(max_rows)
            result = []
            for row in rows:
                processed_row = {k: convert_db_value(v, 'Y') for k, v in row.items()}
                result.append(processed_row)
        else:
            columns = [desc[0] for desc in cursor.description]
            rows = cursor.fetchmany(max_rows)
            result = []
            for row in rows:
                row_dict = {}
                for i, value in enumerate(row):
                    row_dict[columns[i]] = convert_db_value(value, 'Y')
                result.append(row_dict)

        return result
    except Exception as e:
        current_app.logger.error(f"Error executing SQL internally for endpoint '{endpoint}': {e}")
        raise
    finally:
        if cursor is not None:
            try:
                cursor.close()
            except Exception:
                pass
        if connection is not None:
            try:
                connection.close()
            except Exception:
                pass

def get_connection_params(endpoint):
    """Get the connection parameters for a registered endpoint"""
    params = current_app.endpoints.get(endpoint)
    if params is None:
        fail_request(404, description=f"Endpoint '{endpoint}' not found")
    if isinstance(params, str):
        return {"dsn": params, "dbType": "oracle"}
    return params

def validate_binds(binds):
    if isinstance(binds, list) and all(isinstance(item, (str, int, float)) for item in binds):
        return binds
    elif isinstance(binds, dict) and all(isinstance(item, (str, int, float)) for item in binds.values()):
        return binds
    elif binds is None:
        return []
    else:
        fail_request(400, description="Invalid bind variables")

def validate_options(options):
    if isinstance(options, dict):
        return options
    elif options is None:
        return {}
    else:
        fail_request(400, description="Options must be a JSON object")