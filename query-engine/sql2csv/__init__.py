import os
import json
import logging
from flask import Flask, jsonify, request, current_app
from flask_cors import CORS
from werkzeug.exceptions import HTTPException
from logging.config import dictConfig
from flask.logging import default_handler
from datetime import datetime as dt

class _ExcludeErrorsFilter(logging.Filter):
    def filter(self, record):
        """Filters out log messages with log level ERROR (numeric value: 40) or higher."""
        return record.levelno < 40


def parse_endpoints_config(raw_data, logger=None):
    """
    Normalizes either:
      1. Unified endpoints.json format:
         { "endpoints": [ { "namespace": "...", "sqlEnabled": true, "connect": { "dbType": "...", "connectString": "...", "tls": ... } } ] }
         (or a top-level list of endpoint entries)
         Only entries with `sqlEnabled === True` (strict boolean) are enabled for SQL execution (fail-closed).
         All API-server credential and pool fields (user, passwordFile, passwordEnv, password, pool*) are ignored.
      2. Legacy flat map format:
         { "pdb21": "host:port/svc", "odoo": { "dsn": "localhost:5432/odoo", "dbType": "postgres" } }
    """
    if isinstance(raw_data, list):
        entries = raw_data
    elif isinstance(raw_data, dict) and isinstance(raw_data.get('endpoints'), list):
        entries = raw_data['endpoints']
    elif isinstance(raw_data, dict):
        # Legacy flat dictionary format
        normalized = {}
        for name, cfg in raw_data.items():
            if isinstance(cfg, dict):
                if cfg.get('sqlEnabled') is False:
                    continue
                sanitized = {}
                for k in ('dsn', 'dbType', 'tls', 'ssl', 'sslmode', 'sslMode', 'sslrootcert',
                          'ssl_server_cert_dn', 'ssl_server_dn_match'):
                    if k in cfg:
                        sanitized[k] = cfg[k]
                normalized[name] = sanitized
            elif isinstance(cfg, str):
                normalized[name] = cfg
        return normalized
    else:
        return {}

    normalized = {}
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        namespace = entry.get('namespace')
        if not isinstance(namespace, str) or not namespace.strip():
            continue
        namespace = namespace.strip()

        # Fail-closed: SQL execution is disabled unless explicitly opted in with boolean true
        if entry.get('sqlEnabled') is not True:
            if logger:
                logger.info(f"SQL access disabled for endpoint '{namespace}' (sqlEnabled is not true)")
            continue

        connect = entry.get('connect')
        if not isinstance(connect, dict):
            continue

        dsn = connect.get('connectString') or connect.get('dsn')
        if not isinstance(dsn, str) or not dsn.strip():
            continue

        ep_params = {
            'dsn': dsn.strip(),
            'dbType': str(connect.get('dbType') or 'oracle').strip().lower(),
        }

        # Forward only non-secret TLS/SSL transport configuration (never user/password/passwordFile/passwordEnv/pool*)
        for tls_key in ('tls', 'ssl', 'sslmode', 'sslMode', 'sslrootcert', 'ssl_server_cert_dn', 'ssl_server_dn_match'):
            if tls_key in connect and connect[tls_key] is not None:
                ep_params[tls_key] = connect[tls_key]

        normalized[namespace] = ep_params

    return normalized


def create_app(test_config=None):
    basedir = os.path.abspath(os.path.dirname(__file__))
    endpoints_file = os.path.join(basedir, 'config/endpoints.json')

    dictConfig({
        'version': 1,
        'filters': {
            'exclude_errors': {
                '()': _ExcludeErrorsFilter
            }
        },
        'formatters': {'default': {
            'format': '%(levelname)s in %(module)s: %(message)s',
        }},
        'handlers': {
            'wsgi-stderr': {
                'class': 'logging.StreamHandler',
                'level': 'ERROR',
                'stream': 'ext://flask.logging.wsgi_errors_stream',
                'formatter': 'default'
            },
            'wsgi-stdout': {
                'class': 'logging.StreamHandler',
                'level': 'DEBUG',
                'stream': 'ext://sys.stdout',
                'formatter': 'default',
                'filters': ['exclude_errors']
            }
        },
        'root': {
            'level': 'NOTSET',
            'handlers': ['wsgi-stderr', 'wsgi-stdout']
        }
    })

    app = Flask(__name__, instance_relative_config=True)
    app.logger.removeHandler(default_handler)

    origin_str = os.getenv('CORS_ORIGIN_WHITELIST')
    if origin_str is not None:
        origin_list = [o.strip() for o in origin_str.split(',') if o.strip()]
    else:
        origin_list = 'false'
    CORS(app, resources={r"/sql/*": {"origins": origin_list}})
    app.logger.log(10, f"CORS enabled with origins: {origin_list}")
    print(f"CORS enabled with origins: {origin_list}")


    if os.getenv('ENDPOINTS_FILE'):
        endpoints_file = os.getenv('ENDPOINTS_FILE')
    elif os.getenv('DB_CONFIG_FILE'):
        endpoints_file = os.getenv('DB_CONFIG_FILE')

    app.logger.info(f"Loading endpoints from: {endpoints_file}")
    try:
        with open(endpoints_file, "r") as file:
            raw_endpoints = json.loads(file.read())
            app.endpoints = parse_endpoints_config(raw_endpoints, logger=app.logger)
    except FileNotFoundError:
        app.logger.error(f"Endpoints file not found at: {endpoints_file}")
        # Initialize with empty endpoints to allow app startup, or re-raise if critical
        app.endpoints = {}
        raise
    except json.JSONDecodeError as e:
        app.logger.error(f"Invalid JSON in endpoints file: {e}")
        app.endpoints = {}
        raise

    @app.after_request
    def after_request(response):
        """ Log every request. """
        current_app.logger.info(
            "%s [%s] %s %s %s %s %s %s %s",
            request.remote_addr,
            dt.utcnow().strftime("%d/%b/%Y:%H:%M:%S.%f")[:-3],
            request.method,
            request.path,
            request.scheme,
            response.status,
            response.content_length,
            request.referrer,
            request.user_agent,
        )
        return response

    @app.errorhandler(Exception)
    def handle_error(e):
        code = 500
        if isinstance(e, HTTPException):
            code = e.code
        return jsonify(error=str(e)), code

    from . import sql2csv
    app.register_blueprint(sql2csv.bp)

    from . import mcp
    app.register_blueprint(mcp.bp)

    return app