"""
Deterministic database migration & codebase assessment engine.

Provides a pluggable (source_dialect, target_dialect) adapter registry so
Oracle -> PostgreSQL is implemented first while future paths (e.g. SQL Server
or cloud lift-and-shift) plug in cleanly without changing agents or UI.
"""

from __future__ import annotations

import os
import re
from abc import ABC, abstractmethod
from collections import Counter
from typing import Any, Dict, List, Optional, Tuple

try:
    import sqlglot
except ImportError:  # pragma: no cover - fallback if sqlglot not installed
    sqlglot = None


# ---------------------------------------------------------------------------
# Pluggable Dialect Adapter Base & Registry
# ---------------------------------------------------------------------------

class DialectMigrationAdapter(ABC):
    """Base contract for deterministic source -> target migration rules."""

    source_dialect: str = ""
    target_dialect: str = ""

    @property
    def adapter_id(self) -> str:
        return f"{self.source_dialect}->{self.target_dialect}"

    @abstractmethod
    def map_datatype(
        self,
        data_type: str,
        length: Optional[int] = None,
        precision: Optional[int] = None,
        scale: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Deterministically maps a source column datatype to the target dialect."""

    @abstractmethod
    def assess_schema(self, metadata: Dict[str, Any]) -> Dict[str, Any]:
        """Deterministically scores schema complexity, migration cost, constructs, and data volumes."""

    @abstractmethod
    def transpile_sql(self, sql_text: str) -> Dict[str, Any]:
        """Deterministically transpiles SQL statements using AST rules and emits warnings."""

    @abstractmethod
    def generate_target_ddl(
        self,
        table_name: str,
        columns: List[Dict[str, Any]],
        constraints: Optional[List[Dict[str, Any]]] = None,
        indexes: Optional[List[Dict[str, Any]]] = None,
        schema_name: Optional[str] = None,
        table_comment: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Generates deterministic target DDL for a table."""

    def detect_codebase_patterns(self, content: str, ext: str) -> Dict[str, List[str]]:
        """Detects source-dialect drivers and SQL idioms embedded in application code."""
        return {"drivers": [], "sql_idioms": []}


_ADAPTER_REGISTRY: Dict[Tuple[str, str], DialectMigrationAdapter] = {}


def register_adapter(adapter: DialectMigrationAdapter) -> None:
    key = (adapter.source_dialect.lower().strip(), adapter.target_dialect.lower().strip())
    _ADAPTER_REGISTRY[key] = adapter


def get_adapter(source_dialect: str = "oracle", target_dialect: str = "postgres") -> DialectMigrationAdapter:
    src = (source_dialect or "oracle").lower().strip()
    tgt = (target_dialect or "postgres").lower().strip()
    if tgt in ("postgresql", "pg"):
        tgt = "postgres"
    if src in ("mssql", "tsql", "sql_server", "sql-server"):
        src = "sqlserver"
    if tgt in ("mssql", "tsql", "sql_server", "sql-server"):
        tgt = "sqlserver"
    key = (src, tgt)
    if key in _ADAPTER_REGISTRY:
        return _ADAPTER_REGISTRY[key]
    raise ValueError(
        f"Unsupported migration dialect pair '{src} -> {tgt}'. "
        f"Supported pairs: {', '.join(list_supported_adapters())}"
    )


def list_supported_adapters() -> List[str]:
    return sorted(f"{src}->{tgt}" for (src, tgt) in _ADAPTER_REGISTRY.keys())


# ---------------------------------------------------------------------------
# Shared Oracle Construct Rules (Extracted & Modernized from Ora2Pg Rules)
# ---------------------------------------------------------------------------

ORACLE_OBJECT_BASE_COST: Dict[str, float] = {
    "TABLE": 0.1,
    "VIEW": 1.0,
    "MATERIALIZED VIEW": 3.0,
    "SEQUENCE": 0.1,
    "INDEX": 0.1,
    "SYNONYM": 0.5,
    "TRIGGER": 2.0,
    "FUNCTION": 2.0,
    "PROCEDURE": 2.0,
    "PACKAGE": 1.0,
    "PACKAGE BODY": 3.0,
    "TYPE": 2.0,
    "TYPE BODY": 3.0,
    "DATABASE LINK": 4.0,
    "JOB": 3.0,
    "SCHEDULER JOB": 3.0,
}

# Each rule: (id, regex, cost_weight, severity, category, hint, service_extraction_candidate)
ORACLE_CONSTRUCT_RULES: List[Tuple[str, re.Pattern, float, str, str, str, bool]] = [
    ("CONNECT_BY", re.compile(r"\bCONNECT\s+BY\b", re.IGNORECASE), 3.0, "high", "hierarchical_sql", "Rewrite using ANSI/PostgreSQL WITH RECURSIVE CTE.", False),
    ("START_WITH", re.compile(r"\bSTART\s+WITH\b", re.IGNORECASE), 1.0, "medium", "hierarchical_sql", "Move START WITH predicate into recursive CTE anchor query.", False),
    ("ROWNUM", re.compile(r"\bROWNUM\b", re.IGNORECASE), 1.0, "medium", "oracle_sql", "Replace with LIMIT/OFFSET or ROW_NUMBER() OVER (...).", False),
    ("OUTER_JOIN_PLUS", re.compile(r"\(\+\)"), 2.0, "high", "oracle_sql", "Convert legacy (+) outer join syntax to explicit ANSI LEFT/RIGHT OUTER JOIN.", False),
    ("DECODE", re.compile(r"\bDECODE\s*\(", re.IGNORECASE), 0.5, "low", "oracle_sql", "Convert to standard SQL CASE WHEN expression.", False),
    ("NVL_NVL2", re.compile(r"\bNVL2?\s*\(", re.IGNORECASE), 0.25, "low", "oracle_sql", "Convert NVL to COALESCE and NVL2 to CASE WHEN ... IS NOT NULL.", False),
    ("SYSDATE", re.compile(r"\bSYSDATE\b", re.IGNORECASE), 0.2, "low", "oracle_sql", "Replace with CURRENT_TIMESTAMP or clock_timestamp() depending on transaction semantics.", False),
    ("FROM_DUAL", re.compile(r"\bFROM\s+DUAL\b", re.IGNORECASE), 0.1, "low", "oracle_sql", "Omit FROM DUAL in PostgreSQL SELECT statements.", False),
    ("MERGE_INTO", re.compile(r"\bMERGE\s+INTO\b", re.IGNORECASE), 2.0, "medium", "oracle_sql", "Verify against PostgreSQL 15+ MERGE or INSERT ... ON CONFLICT.", False),
    ("AUTONOMOUS_TX", re.compile(r"\bPRAGMA\s+AUTONOMOUS_TRANSACTION\b", re.IGNORECASE), 5.0, "high", "plsql_tx", "PostgreSQL lacks native autonomous transactions; use dblink/external service or separate transaction boundary.", True),
    ("DBMS_OUTPUT", re.compile(r"\bDBMS_OUTPUT\.", re.IGNORECASE), 0.5, "low", "oracle_pkg", "Replace with RAISE NOTICE or application logging.", False),
    ("DBMS_SQL", re.compile(r"\bDBMS_SQL\.", re.IGNORECASE), 4.0, "high", "oracle_pkg", "Rewrite dynamic SQL with PL/pgSQL EXECUTE ... USING or move to application service.", True),
    ("DBMS_LOB", re.compile(r"\bDBMS_LOB\.", re.IGNORECASE), 3.0, "high", "oracle_pkg", "Replace with PostgreSQL bytea/text functions or object storage.", True),
    ("DBMS_SCHEDULER_JOB", re.compile(r"\bDBMS_(?:SCHEDULER|JOB)\.", re.IGNORECASE), 4.0, "high", "scheduling", "Move scheduled jobs to pg_cron, Kubernetes CronJobs, or application worker queue.", True),
    ("UTL_FILE", re.compile(r"\bUTL_FILE\.", re.IGNORECASE), 5.0, "high", "os_io", "Eliminate DB-server file I/O; move file processing into an application microservice / cloud storage.", True),
    ("UTL_HTTP", re.compile(r"\bUTL_HTTP\.", re.IGNORECASE), 5.0, "high", "network_io", "Move outbound HTTP calls out of the database into an application service.", True),
    ("UTL_SMTP_MAIL", re.compile(r"\bUTL_(?:SMTP|MAIL)\.", re.IGNORECASE), 5.0, "high", "network_io", "Move email dispatch out of PL/SQL into an application notification service.", True),
    ("SYS_REFCURSOR", re.compile(r"\bSYS_REFCURSOR\b|\bREF\s+CURSOR\b", re.IGNORECASE), 2.0, "medium", "plsql_cursor", "Convert to PostgreSQL REFCURSOR or RETURNS TABLE / SETOF, or replace with direct service queries.", False),
    ("BULK_COLLECT_FORALL", re.compile(r"\bBULK\s+COLLECT\b|\bFORALL\b", re.IGNORECASE), 2.5, "medium", "plsql_perf", "Replace with set-based SQL, UNNEST arrays, or batch application writes.", False),
    ("EXECUTE_IMMEDIATE", re.compile(r"\bEXECUTE\s+IMMEDIATE\b", re.IGNORECASE), 2.0, "medium", "dynamic_sql", "Convert to PL/pgSQL EXECUTE ... USING with bind parameters.", False),
    ("DB_LINK_REF", re.compile(r"@[A-Za-z][A-Za-z0-9_$.]{1,}"), 4.0, "high", "db_link", "Replace Oracle DB Links with API integration, postgres_fdw, or merged bounded context.", True),
    ("PIPELINED", re.compile(r"\bPIPELINED\b|\bPIPE\s+ROW\b", re.IGNORECASE), 3.0, "medium", "plsql_func", "Convert to PostgreSQL RETURNS SETOF / RETURN NEXT.", False),
    ("EXCEPTION_PRAGMA", re.compile(r"\bPRAGMA\s+EXCEPTION_INIT\b", re.IGNORECASE), 1.5, "medium", "plsql_err", "Map Oracle ORA- error codes to PostgreSQL SQLSTATE codes.", False),
    ("TYPE_ROWTYPE", re.compile(r"%ROWTYPE\b|%TYPE\b", re.IGNORECASE), 0.5, "low", "plsql_type", "Verify %TYPE/%ROWTYPE anchors exist in PostgreSQL or replace with explicit types.", False),
]

ORACLE_DRIVER_PATTERNS: List[Tuple[str, re.Pattern]] = [
    ("PHP OCI8 (oci_connect / oci_parse)", re.compile(r"\boci_(?:connect|pconnect|new_connect|parse|execute|fetch|bind_by_name)\b", re.IGNORECASE)),
    ("PHP PDO_OCI", re.compile(r"pdo\s*\(\s*['\"]oci:|['\"]oci:dbname=", re.IGNORECASE)),
    ("PHP ADOdb / PEAR Oracle", re.compile(r"ADONewConnection\s*\(\s*['\"]oci8|MDB2.*oci8", re.IGNORECASE)),
    ("Node.js oracledb", re.compile(r"require\(['\"]oracledb['\"]\)|from\s+['\"]oracledb['\"]", re.IGNORECASE)),
    ("Python oracledb / cx_Oracle", re.compile(r"\b(?:cx_Oracle|import\s+oracledb|from\s+oracledb)\b")),
    ("Java JDBC Oracle (ojdbc)", re.compile(r"jdbc:oracle:|oracle\.jdbc\.", re.IGNORECASE)),
    ("Oracle SQL*Plus / SQL*Loader", re.compile(r"\b(?:sqlplus|sqlldr)\b", re.IGNORECASE)),
    ("Oracle Pro*C / OCCI", re.compile(r"\bEXEC\s+SQL\b|#include\s*<occi\.h>", re.IGNORECASE)),
]

APP_ORACLE_SQL_PATTERNS: List[Tuple[str, re.Pattern]] = [
    ("NVL / NVL2", re.compile(r"\bNVL2?\s*\(", re.IGNORECASE)),
    ("DECODE()", re.compile(r"\bDECODE\s*\(", re.IGNORECASE)),
    ("ROWNUM", re.compile(r"\bROWNUM\b", re.IGNORECASE)),
    ("CONNECT BY", re.compile(r"\bCONNECT\s+BY\b", re.IGNORECASE)),
    ("FROM DUAL", re.compile(r"\bFROM\s+DUAL\b", re.IGNORECASE)),
    ("SYSDATE", re.compile(r"\bSYSDATE\b", re.IGNORECASE)),
    ("Legacy (+) Outer Join", re.compile(r"\(\+\)")),
    ("Sequence .NEXTVAL / .CURRVAL", re.compile(r"\.(?:NEXTVAL|CURRVAL)\b", re.IGNORECASE)),
    ("TO_DATE / TO_CHAR", re.compile(r"\bTO_(?:DATE|CHAR)\s*\(", re.IGNORECASE)),
    ("Anonymous PL/SQL Block", re.compile(r"\bBEGIN\b[\s\S]{1,400}?\bEND\s*;", re.IGNORECASE)),
]


def _classify_migration_level(total_cost: float) -> Tuple[str, str]:
    """Ora2Pg-compatible A-1..C-5 complexity classification."""
    if total_cost <= 20:
        return ("A-1", "Simple migration (minimal manual intervention)")
    if total_cost <= 60:
        return ("A-3", "Low-to-moderate effort (straightforward schema & SQL conversion)")
    if total_cost <= 150:
        return ("B-2", "Moderate complexity (targeted PL/SQL or application refactoring)")
    if total_cost <= 350:
        return ("B-4", "Significant complexity (substantial PL/SQL, triggers, or architecture changes)")
    return ("C-5", "High complexity (multi-phase modernization / subsystem decomposition recommended)")


def _classify_volume_tier(num_rows: Optional[int], size_bytes: Optional[int]) -> str:
    rows = num_rows or 0
    size_mb = (size_bytes or 0) / (1024 * 1024)
    if rows >= 10_000_000 or size_mb >= 1024:
        return "large"
    if rows >= 100_000 or size_mb >= 50:
        return "medium"
    return "small"


def _format_size(size_bytes: Optional[int]) -> str:
    if not size_bytes or size_bytes <= 0:
        return "unknown"
    mb = size_bytes / (1024 * 1024)
    if mb >= 1024:
        return f"{mb / 1024:.2f} GB"
    if mb >= 1:
        return f"{mb:.1f} MB"
    return f"{size_bytes / 1024:.1f} KB"


# ---------------------------------------------------------------------------
# Concrete Adapter 1: Oracle -> PostgreSQL
# ---------------------------------------------------------------------------

class OracleToPostgresAdapter(DialectMigrationAdapter):
    source_dialect = "oracle"
    target_dialect = "postgres"

    def map_datatype(
        self,
        data_type: str,
        length: Optional[int] = None,
        precision: Optional[int] = None,
        scale: Optional[int] = None,
    ) -> Dict[str, Any]:
        raw = (data_type or "").strip().upper()
        base = re.sub(r"\(.*\)", "", raw).strip()
        risk = "low"
        note = ""

        if base in ("VARCHAR2", "NVARCHAR2", "VARCHAR"):
            pg = f"varchar({length})" if length and length > 0 else "text"
        elif base in ("CHAR", "NCHAR"):
            pg = f"char({length})" if length and length > 0 else "char(1)"
        elif base == "NUMBER":
            if precision is not None and (scale is None or scale == 0):
                if precision <= 4:
                    pg = "smallint"
                elif precision <= 9:
                    pg = "integer"
                elif precision <= 18:
                    pg = "bigint"
                else:
                    pg = f"numeric({precision})"
            elif precision is not None and scale is not None:
                pg = f"numeric({precision},{scale})"
            else:
                pg = "numeric"
                note = "Unconstrained Oracle NUMBER; review whether integer, bigint, or numeric(p,s) is preferred."
        elif base in ("INTEGER", "INT", "SMALLINT"):
            pg = "integer" if base != "SMALLINT" else "smallint"
        elif base in ("FLOAT", "BINARY_DOUBLE"):
            pg = "double precision"
        elif base == "BINARY_FLOAT":
            pg = "real"
        elif base == "DATE":
            pg = "timestamp(0)"
            note = "Oracle DATE stores time-of-day; downgrade to date if time component is unused."
        elif base.startswith("TIMESTAMP"):
            if "WITH TIME ZONE" in raw:
                pg = "timestamptz"
            elif "WITH LOCAL TIME ZONE" in raw:
                pg = "timestamptz"
                note = "Verify session timezone behavior for TIMESTAMP WITH LOCAL TIME ZONE."
            else:
                pg = "timestamp"
        elif base.startswith("INTERVAL YEAR"):
            pg = "interval year to month"
        elif base.startswith("INTERVAL DAY"):
            pg = "interval day to second"
        elif base in ("CLOB", "NCLOB", "LONG"):
            pg = "text"
            if base == "LONG":
                risk = "medium"
                note = "Deprecated Oracle LONG column; verify extraction encoding and size."
        elif base in ("BLOB", "RAW", "LONG RAW"):
            pg = "uuid" if (base == "RAW" and length == 16) else "bytea"
            if base == "RAW" and length == 16:
                note = "RAW(16) mapped to uuid (verify if storing SYS_GUID() values; otherwise use bytea)."
            elif base == "LONG RAW":
                risk = "medium"
                note = "Deprecated Oracle LONG RAW column."
        elif base == "BFILE":
            pg = "text"
            risk = "high"
            note = "Oracle BFILE points to external OS files; migrate files to cloud/object storage and store URI."
        elif base == "XMLTYPE":
            pg = "xml"
            risk = "high"
            note = "Verify XML functions (EXTRACTVALUE/XMLTABLE) or consider migrating to jsonb."
        elif base == "JSON":
            pg = "jsonb"
        elif base in ("ROWID", "UROWID"):
            pg = "text"
            risk = "high"
            note = "Oracle ROWID has no stable equivalent in PostgreSQL; replace with surrogate/primary key."
        elif base == "SDO_GEOMETRY":
            pg = "geometry"
            risk = "high"
            note = "Requires PostGIS extension."
        else:
            pg = "text"
            risk = "medium"
            note = f"Custom or unmapped Oracle type '{raw}'; review manually."

        return {
            "source_type": raw,
            "target_type": pg,
            "risk": risk,
            "note": note,
        }

    def assess_schema(self, metadata: Dict[str, Any]) -> Dict[str, Any]:
        db = metadata.get("db", "unknown")
        owner = metadata.get("owner", "unknown")
        objects = metadata.get("objects", []) or []
        columns = metadata.get("columns", []) or []
        invalid_objects = metadata.get("invalid_objects", []) or []
        db_links = metadata.get("db_links", []) or []
        tables_volume = metadata.get("table_volumes", []) or []
        sources = metadata.get("sources", []) or []  # list of {name, type, text}

        # 1. Object inventory & base costs
        type_counts: Counter = Counter()
        for obj in objects:
            otype = str(obj.get("OBJECT_TYPE") or obj.get("type") or "UNKNOWN").upper()
            type_counts[otype] += 1

        object_cost_breakdown: List[Dict[str, Any]] = []
        base_cost_total = 0.0
        for otype, count in sorted(type_counts.items()):
            unit = ORACLE_OBJECT_BASE_COST.get(otype, 1.0)
            subtotal = round(unit * count, 2)
            base_cost_total += subtotal
            object_cost_breakdown.append({
                "object_type": otype,
                "count": count,
                "unit_cost": unit,
                "subtotal_cost": subtotal,
            })

        # 2. Data type risk scan
        datatype_counts: Counter = Counter()
        datatype_risks: List[Dict[str, Any]] = []
        lob_tables = set()
        for col in columns:
            dt = str(col.get("DATA_TYPE") or col.get("data_type") or "").upper()
            if not dt:
                continue
            datatype_counts[dt] += 1
            mapped = self.map_datatype(
                dt,
                length=col["DATA_LENGTH"] if col.get("DATA_LENGTH") is not None else col.get("data_length"),
                precision=col["DATA_PRECISION"] if col.get("DATA_PRECISION") is not None else col.get("data_precision"),
                scale=col["DATA_SCALE"] if col.get("DATA_SCALE") is not None else col.get("data_scale"),
            )
            tbl = col.get("TABLE_NAME") or col.get("table_name") or ""
            if any(k in dt for k in ("CLOB", "BLOB", "LONG", "BFILE", "XMLTYPE")):
                if tbl:
                    lob_tables.add(tbl)
            if mapped["risk"] in ("medium", "high"):
                datatype_risks.append({
                    "table": tbl,
                    "column": col.get("COLUMN_NAME") or col.get("column_name") or "",
                    "source_type": mapped["source_type"],
                    "target_type": mapped["target_type"],
                    "risk": mapped["risk"],
                    "note": mapped["note"],
                })

        # 3. PL/SQL & View construct scan
        construct_hits: Dict[str, Dict[str, Any]] = {}
        service_candidates: List[Dict[str, Any]] = []
        construct_cost_total = 0.0
        total_plsql_lines = 0

        for src_item in sources:
            name = src_item.get("name") or src_item.get("OBJECT_NAME") or "UNKNOWN"
            otype = str(src_item.get("type") or src_item.get("OBJECT_TYPE") or "PLSQL").upper()
            text = src_item.get("text") or ""
            lines = text.count("\n") + (1 if text else 0)
            total_plsql_lines += lines

            obj_service_reasons: List[str] = []
            for rule_id, pattern, weight, severity, category, hint, is_svc_cand in ORACLE_CONSTRUCT_RULES:
                matches = pattern.findall(text)
                if not matches:
                    continue
                cnt = len(matches)
                cost_add = round(weight * min(cnt, 25), 2)
                construct_cost_total += cost_add
                entry = construct_hits.setdefault(rule_id, {
                    "construct": rule_id,
                    "category": category,
                    "severity": severity,
                    "occurrences": 0,
                    "cost": 0.0,
                    "hint": hint,
                    "objects": [],
                    "service_extraction_candidate": is_svc_cand,
                })
                entry["occurrences"] += cnt
                entry["cost"] = round(entry["cost"] + cost_add, 2)
                if name not in entry["objects"]:
                    entry["objects"].append(name)
                if is_svc_cand:
                    obj_service_reasons.append(f"{rule_id} ({cnt}x)")

            if obj_service_reasons or (otype in ("PACKAGE BODY", "PROCEDURE", "FUNCTION") and lines >= 250):
                if lines >= 250 and not obj_service_reasons:
                    obj_service_reasons.append(f"Large procedural unit ({lines} LOC)")
                service_candidates.append({
                    "object": name,
                    "type": otype,
                    "lines": lines,
                    "reasons": obj_service_reasons,
                })

        # Add cost for DB links and invalid objects
        dblink_cost = round(len(db_links) * 4.0, 2)
        datatype_cost = round(sum(3.0 if r["risk"] == "high" else 1.0 for r in datatype_risks[:100]), 2)
        total_cost = round(base_cost_total + construct_cost_total + dblink_cost + datatype_cost, 2)
        level, level_desc = _classify_migration_level(total_cost)
        # Ora2Pg rule of thumb: ~10 cost units ~= 1 engineering day (minimum 1 day for non-empty schema)
        est_days = round(max(1.0, total_cost / 10.0), 1) if objects else 0.0

        # 4. Data Volume & Cutover Classification
        volume_summary = {"total_rows": 0, "total_bytes": 0, "large_tables": [], "medium_tables": [], "lob_tables": sorted(lob_tables)}
        for tv in tables_volume:
            tname = tv.get("TABLE_NAME") or tv.get("table_name") or ""
            rows = int(tv.get("NUM_ROWS") or tv.get("num_rows") or 0)
            size_b = int(tv.get("SIZE_BYTES") or tv.get("size_bytes") or 0)
            volume_summary["total_rows"] += rows
            volume_summary["total_bytes"] += size_b
            tier = _classify_volume_tier(rows, size_b)
            rec = {"table": tname, "rows": rows, "size_bytes": size_b, "size_human": _format_size(size_b), "has_lob": tname in lob_tables}
            if tier == "large":
                volume_summary["large_tables"].append(rec)
            elif tier == "medium":
                volume_summary["medium_tables"].append(rec)

        volume_summary["large_tables"].sort(key=lambda x: (x["size_bytes"], x["rows"]), reverse=True)
        volume_summary["medium_tables"].sort(key=lambda x: (x["size_bytes"], x["rows"]), reverse=True)
        volume_summary["total_size_human"] = _format_size(volume_summary["total_bytes"])

        return {
            "adapter": self.adapter_id,
            "db": db,
            "owner": owner,
            "summary": {
                "total_objects": len(objects),
                "total_columns": len(columns),
                "total_plsql_lines": total_plsql_lines,
                "invalid_object_count": len(invalid_objects),
                "db_link_count": len(db_links),
                "base_cost": round(base_cost_total, 2),
                "construct_cost": round(construct_cost_total, 2),
                "datatype_cost": datatype_cost,
                "dblink_cost": dblink_cost,
                "total_cost_units": total_cost,
                "complexity_level": level,
                "complexity_description": level_desc,
                "estimated_db_effort_days": est_days,
            },
            "object_breakdown": object_cost_breakdown,
            "datatype_counts": dict(datatype_counts.most_common()),
            "datatype_risks": datatype_risks[:100],
            "construct_findings": sorted(construct_hits.values(), key=lambda x: x["cost"], reverse=True),
            "service_extraction_candidates": sorted(service_candidates, key=lambda x: x["lines"], reverse=True)[:40],
            "invalid_objects": invalid_objects[:100],
            "db_links": db_links,
            "data_volumes": volume_summary,
        }

    def transpile_sql(self, sql_text: str) -> Dict[str, Any]:
        warnings: List[str] = []
        for rule_id, pattern, _, severity, _, hint, _ in ORACLE_CONSTRUCT_RULES:
            if severity in ("high", "medium") and pattern.search(sql_text):
                warnings.append(f"[{rule_id}] {hint}")

        if sqlglot is None:
            return {
                "adapter": self.adapter_id,
                "success": False,
                "target_sql": sql_text,
                "warnings": warnings + ["sqlglot is not installed in this Python environment."],
            }

        try:
            statements = sqlglot.transpile(sql_text, read="oracle", write="postgres", pretty=True)
            return {
                "adapter": self.adapter_id,
                "success": True,
                "target_sql": ";\n\n".join(statements) + (";" if statements else ""),
                "statement_count": len(statements),
                "warnings": warnings,
            }
        except Exception as err:
            return {
                "adapter": self.adapter_id,
                "success": False,
                "target_sql": "",
                "error": str(err),
                "warnings": warnings,
            }

    def generate_target_ddl(
        self,
        table_name: str,
        columns: List[Dict[str, Any]],
        constraints: Optional[List[Dict[str, Any]]] = None,
        indexes: Optional[List[Dict[str, Any]]] = None,
        schema_name: Optional[str] = None,
        table_comment: Optional[str] = None,
    ) -> Dict[str, Any]:
        constraints = constraints or []
        indexes = indexes or []
        warnings: List[str] = []

        tbl_ident = table_name.lower()
        qualified = f"{schema_name.lower()}.{tbl_ident}" if schema_name else tbl_ident

        col_lines: List[str] = []
        comment_stmts: List[str] = []
        if table_comment:
            safe_tc = table_comment.replace("'", "''")
            comment_stmts.append(f"COMMENT ON TABLE {qualified} IS '{safe_tc}';")

        for col in columns:
            cname = str(col.get("COLUMN_NAME") or col.get("column_name") or "").lower()
            if not cname:
                continue
            mapped = self.map_datatype(
                str(col.get("DATA_TYPE") or col.get("data_type") or "VARCHAR2"),
                length=col["DATA_LENGTH"] if col.get("DATA_LENGTH") is not None else col.get("data_length"),
                precision=col["DATA_PRECISION"] if col.get("DATA_PRECISION") is not None else col.get("data_precision"),
                scale=col["DATA_SCALE"] if col.get("DATA_SCALE") is not None else col.get("data_scale"),
            )
            if mapped["note"]:
                warnings.append(f"{tbl_ident}.{cname}: {mapped['note']}")

            nullable = str(col.get("NULLABLE") or col.get("nullable") or "Y").upper()
            default_raw = col.get("DATA_DEFAULT") if col.get("DATA_DEFAULT") is not None else col.get("data_default")
            parts = [f"    {cname} {mapped['target_type']}"]
            if default_raw is not None and str(default_raw).strip():
                # Rewrite Oracle pseudo-columns/functions only outside single-quoted string literals
                raw_default = str(default_raw).strip()
                segments = re.split(r"('(?:''|[^'])*')", raw_default)
                for idx_seg in range(0, len(segments), 2):
                    seg = segments[idx_seg]
                    seg = re.sub(r"\bSYSDATE\b", "CURRENT_TIMESTAMP", seg, flags=re.IGNORECASE)
                    seg = re.sub(r"\bSYSTIMESTAMP\b", "CURRENT_TIMESTAMP", seg, flags=re.IGNORECASE)
                    seg = re.sub(r"\bSYS_GUID\s*\(\s*\)", "gen_random_uuid()", seg, flags=re.IGNORECASE)
                    seg = re.sub(r"\bUSER\b", "CURRENT_USER", seg, flags=re.IGNORECASE)
                    segments[idx_seg] = seg
                default_pg = "".join(segments)
                parts.append(f"DEFAULT {default_pg}")
            if nullable == "N":
                parts.append("NOT NULL")
            col_lines.append(" ".join(parts))

            col_comment = col.get("COMMENTS") or col.get("comments")
            if col_comment:
                safe_cc = str(col_comment).replace("'", "''")
                comment_stmts.append(f"COMMENT ON COLUMN {qualified}.{cname} IS '{safe_cc}';")

        # Constraints (PK, UK, FK, CHECK)
        constraint_backed_names: set[str] = set()
        constraint_backed_col_tuples: set[tuple[str, ...]] = set()
        for con in constraints:
            ctype = str(con.get("CONSTRAINT_TYPE") or con.get("type") or "").upper()
            con_name = str(con.get("CONSTRAINT_NAME") or con.get("name") or "").lower()
            cols = [str(c).lower() for c in (con.get("columns") or []) if c]
            if ctype in ("P", "PRIMARY KEY") and cols:
                eff_name = con_name or f"pk_{tbl_ident}"
                constraint_backed_names.add(eff_name)
                constraint_backed_col_tuples.add(tuple(cols))
                col_lines.append(f"    CONSTRAINT {eff_name} PRIMARY KEY ({', '.join(cols)})")
            elif ctype in ("U", "UNIQUE") and cols:
                eff_name = con_name or f"uk_{tbl_ident}"
                constraint_backed_names.add(eff_name)
                constraint_backed_col_tuples.add(tuple(cols))
                col_lines.append(f"    CONSTRAINT {eff_name} UNIQUE ({', '.join(cols)})")
            elif ctype in ("R", "FOREIGN KEY") and cols and con.get("ref_table"):
                ref_tbl = str(con["ref_table"]).lower()
                ref_owner = str(con.get("ref_owner") or con.get("REF_OWNER") or "").strip().lower()
                if "." not in ref_tbl:
                    if ref_owner:
                        ref_tbl = f"{ref_owner}.{ref_tbl}"
                    elif schema_name:
                        ref_tbl = f"{schema_name.lower()}.{ref_tbl}"
                raw_ref_cols = con.get("ref_columns") or con.get("REF_COLUMNS") or []
                ref_cols = [str(c).lower() for c in raw_ref_cols if c] or cols
                on_del = str(con.get("delete_rule") or "").upper()
                del_clause = f" ON DELETE {on_del}" if on_del in ("CASCADE", "SET NULL") else ""
                col_lines.append(
                    f"    CONSTRAINT {con_name or f'fk_{tbl_ident}'} FOREIGN KEY ({', '.join(cols)}) "
                    f"REFERENCES {ref_tbl} ({', '.join(ref_cols)}){del_clause}"
                )
            elif ctype in ("C", "CHECK") and con.get("search_condition"):
                cond = str(con["search_condition"]).strip()
                # Skip auto-generated Oracle NOT NULL check constraints
                if not re.match(r'^"?[A-Za-z0-9_$]+"?\s+IS\s+NOT\s+NULL$', cond, re.IGNORECASE):
                    # Normalize double-quoted Oracle column identifiers (e.g. "PRICE" >= 0 -> price >= 0)
                    # while preserving single-quoted string literals intact.
                    parts_chk = re.split(r"('(?:''|[^'])*')", cond)
                    for idx_p in range(0, len(parts_chk), 2):
                        parts_chk[idx_p] = re.sub(
                            r'"([A-Za-z_][A-Za-z0-9_$]*)"',
                            lambda m: m.group(1).lower(),
                            parts_chk[idx_p],
                        )
                    normalized_cond = "".join(parts_chk)
                    col_lines.append(f"    CONSTRAINT {con_name or f'chk_{tbl_ident}'} CHECK ({normalized_cond})")

        ddl_blocks = [f"CREATE TABLE {qualified} (\n" + ",\n".join(col_lines) + "\n);"]

        for idx in indexes:
            idx_name = str(idx.get("INDEX_NAME") or idx.get("name") or "").lower()
            idx_cols = [str(c).lower() for c in (idx.get("columns") or []) if c]
            if not idx_name or not idx_cols:
                continue
            is_unique = str(idx.get("UNIQUENESS") or idx.get("uniqueness") or "").upper() == "UNIQUE"
            # Skip indexes automatically backed by PRIMARY KEY / UNIQUE constraints in PostgreSQL
            if idx_name in constraint_backed_names or (is_unique and tuple(idx_cols) in constraint_backed_col_tuples):
                continue
            unique = "UNIQUE " if is_unique else ""
            ddl_blocks.append(f"CREATE {unique}INDEX {idx_name} ON {qualified} ({', '.join(idx_cols)});")

        ddl_blocks.extend(comment_stmts)

        return {
            "adapter": self.adapter_id,
            "table": qualified,
            "ddl": "\n\n".join(ddl_blocks) + "\n",
            "warnings": warnings,
        }

    def detect_codebase_patterns(self, content: str, ext: str) -> Dict[str, List[str]]:
        drivers = [label for label, pat in ORACLE_DRIVER_PATTERNS if pat.search(content)]
        idioms = [label for label, pat in APP_ORACLE_SQL_PATTERNS if pat.search(content)]
        return {"drivers": drivers, "sql_idioms": idioms}


# ---------------------------------------------------------------------------
# Concrete Adapter 2: Oracle -> Oracle (Cloud Lift-and-Shift / Upgrade)
# ---------------------------------------------------------------------------

class OracleLiftShiftAdapter(OracleToPostgresAdapter):
    """Evaluates Oracle-to-Oracle cloud migrations (OCI / AWS RDS / Exadata Cloud)."""

    source_dialect = "oracle"
    target_dialect = "oracle"

    def generate_target_ddl(
        self,
        table_name: str,
        columns: List[Dict[str, Any]],
        constraints: Optional[List[Dict[str, Any]]] = None,
        indexes: Optional[List[Dict[str, Any]]] = None,
        schema_name: Optional[str] = None,
        table_comment: Optional[str] = None,
    ) -> Dict[str, Any]:
        raise NotImplementedError("Target DDL generation for Oracle is not supported.")

    def map_datatype(
        self,
        data_type: str,
        length: Optional[int] = None,
        precision: Optional[int] = None,
        scale: Optional[int] = None,
    ) -> Dict[str, Any]:
        raw = (data_type or "").strip().upper()
        base = re.sub(r"\(.*\)", "", raw).strip()
        risk = "low"
        note = ""
        if base in ("LONG", "LONG RAW"):
            risk = "medium"
            note = "Deprecated type; consider converting to CLOB/BLOB during cloud migration."
        elif base == "BFILE":
            risk = "high"
            note = "Depends on local OS filesystem; must migrate to Cloud Object Storage / DBMS_CLOUD."
        return {"source_type": raw, "target_type": raw, "risk": risk, "note": note}

    def transpile_sql(self, sql_text: str) -> Dict[str, Any]:
        warnings = []
        for rule_id in ("UTL_FILE", "UTL_HTTP", "UTL_SMTP_MAIL", "DB_LINK_REF"):
            for r_id, pat, _, _, _, hint, _ in ORACLE_CONSTRUCT_RULES:
                if r_id == rule_id and pat.search(sql_text):
                    warnings.append(f"[{r_id}] Cloud readiness check: {hint}")
        return {
            "adapter": self.adapter_id,
            "success": True,
            "target_sql": sql_text,
            "warnings": warnings,
        }


# Register built-in adapters (future SQL Server adapters register here via register_adapter())
register_adapter(OracleToPostgresAdapter())
register_adapter(OracleLiftShiftAdapter())


# ---------------------------------------------------------------------------
# Markdown Renderers & Codebase Footprint Scanner
# ---------------------------------------------------------------------------

def render_assessment_markdown(assessment: Dict[str, Any]) -> str:
    s = assessment.get("summary", {})
    vols = assessment.get("data_volumes", {})
    lines = [
        f"# Deterministic Database Migration Assessment: `{assessment.get('db')}.{assessment.get('owner')}`",
        "",
        f"- **Migration Path**: `{assessment.get('adapter')}`",
        f"- **Complexity Level**: **{s.get('complexity_level')}** — {s.get('complexity_description')}",
        f"- **Total Migration Cost Units**: `{s.get('total_cost_units')}` (Base: `{s.get('base_cost')}`, Constructs: `{s.get('construct_cost')}`, Data Types: `{s.get('datatype_cost')}`, DB Links: `{s.get('dblink_cost')}`)",
        f"- **Estimated Pure-DB Conversion Effort**: ~**{s.get('estimated_db_effort_days')}** engineering day(s) *(excludes application rewrite, architecture redesign & QA)*",
        f"- **Inventory**: `{s.get('total_objects')}` objects, `{s.get('total_columns')}` columns, `{s.get('total_plsql_lines')}` PL/SQL/view lines, `{s.get('invalid_object_count')}` invalid objects, `{s.get('db_link_count')}` DB links",
        f"- **Measured Data Volume**: `{vols.get('total_rows', 0):,}` total rows, `{vols.get('total_size_human', 'unknown')}` total table segments, `{len(vols.get('lob_tables', []))}` table(s) with LOB/XML/LONG columns",
        "",
        "## Object Inventory & Base Cost",
        "",
        "| Object Type | Count | Unit Cost | Subtotal |",
        "| :--- | ---: | ---: | ---: |",
    ]
    for row in assessment.get("object_breakdown", []):
        lines.append(f"| {row['object_type']} | {row['count']} | {row['unit_cost']} | {row['subtotal_cost']} |")

    constructs = assessment.get("construct_findings", [])
    if constructs:
        lines.extend([
            "",
            "## Oracle Construct & Compatibility Findings",
            "",
            "| Construct | Severity | Occurrences | Cost | Service Extraction? | Sample Objects | Guidance |",
            "| :--- | :--- | ---: | ---: | :---: | :--- | :--- |",
        ])
        for c in constructs:
            objs = ", ".join(c.get("objects", [])[:5])
            if len(c.get("objects", [])) > 5:
                objs += f" (+{len(c['objects']) - 5} more)"
            svc = "Yes" if c.get("service_extraction_candidate") else "No"
            lines.append(f"| `{c['construct']}` | {c['severity']} | {c['occurrences']} | {c['cost']} | {svc} | {objs} | {c['hint']} |")

    svc_cands = assessment.get("service_extraction_candidates", [])
    if svc_cands:
        lines.extend([
            "",
            "## Application Service Extraction Candidates (Avoid Literal PL/SQL Port)",
            "",
            "| Object | Type | LOC | Signals |",
            "| :--- | :--- | ---: | :--- |",
        ])
        for sc in svc_cands:
            lines.append(f"| `{sc['object']}` | {sc['type']} | {sc['lines']} | {', '.join(sc['reasons'])} |")

    dt_risks = assessment.get("datatype_risks", [])
    if dt_risks:
        lines.extend([
            "",
            "## Data Type Conversion Risks",
            "",
            "| Table | Column | Source Type | Target Type | Risk | Note |",
            "| :--- | :--- | :--- | :--- | :--- | :--- |",
        ])
        for r in dt_risks[:40]:
            lines.append(f"| `{r['table']}` | `{r['column']}` | `{r['source_type']}` | `{r['target_type']}` | {r['risk']} | {r['note']} |")

    large_tbls = vols.get("large_tables", [])
    med_tbls = vols.get("medium_tables", [])
    if large_tbls or med_tbls:
        lines.extend([
            "",
            "## Data Volume & Cutover Sizing Hotspots",
            "",
            "| Table | Tier | Est. Rows | Segment Size | Contains LOBs |",
            "| :--- | :--- | ---: | ---: | :---: |",
        ])
        for t in large_tbls[:25]:
            lines.append(f"| `{t['table']}` | **LARGE** | {t['rows']:,} | {t['size_human']} | {'Yes' if t['has_lob'] else 'No'} |")
        for t in med_tbls[:25]:
            lines.append(f"| `{t['table']}` | Medium | {t['rows']:,} | {t['size_human']} | {'Yes' if t['has_lob'] else 'No'} |")

    invalids = assessment.get("invalid_objects", [])
    if invalids:
        lines.extend(["", "## Invalid Objects in Source Schema", ""])
        for inv in invalids[:30]:
            name = inv.get("OBJECT_NAME") or inv.get("name") or str(inv)
            otype = inv.get("OBJECT_TYPE") or inv.get("type") or ""
            lines.append(f"- `{otype}` `{name}`")

    lines.append("")
    return "\n".join(lines)


SKIP_DIRS = {
    ".git", "node_modules", "vendor", "dist", "build", "target",
    "__pycache__", ".venv", "venv", ".idea", ".vscode", "coverage",
    ".angular", ".next", "bin", "obj",
}

LANGUAGE_BY_EXT: Dict[str, str] = {
    ".php": "PHP", ".phtml": "PHP", ".inc": "PHP",
    ".java": "Java", ".kt": "Kotlin",
    ".js": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript", ".jsx": "JavaScript",
    ".ts": "TypeScript", ".tsx": "TypeScript",
    ".py": "Python",
    ".cs": "C#", ".vb": "VB.NET",
    ".rb": "Ruby", ".go": "Go", ".pl": "Perl", ".pm": "Perl",
    ".sql": "SQL", ".pls": "PL/SQL", ".pkb": "PL/SQL", ".pks": "PL/SQL",
    ".html": "HTML", ".htm": "HTML", ".tpl": "Template", ".twig": "Twig",
    ".css": "CSS", ".scss": "SCSS",
    ".sh": "Shell", ".bash": "Shell",
    ".xml": "XML", ".json": "JSON", ".yml": "YAML", ".yaml": "YAML",
}

FRAMEWORK_SIGNALS: List[Tuple[str, str, re.Pattern]] = [
    ("Legacy Procedural / Include PHP", ".php", re.compile(r"\b(?:require_once|include_once|mysql_query|oci_parse|\$_GET|\$_POST|\$_SESSION)\b")),
    ("Smarty Templates", ".php", re.compile(r"Smarty", re.IGNORECASE)),
    ("Zend / CodeIgniter / CakePHP", ".php", re.compile(r"\b(?:Zend_|CI_Controller|AppController)\b")),
    ("Laravel / Symfony", ".php", re.compile(r"Illuminate\\|Symfony\\")),
    ("Spring Boot / Spring", ".java", re.compile(r"org\.springframework\.")),
    ("Angular", ".ts", re.compile(r"@angular/core")),
    ("React", ".tsx", re.compile(r"from\s+['\"]react['\"]")),
    ("Express.js", ".js", re.compile(r"require\(['\"]express['\"]\)|from\s+['\"]express['\"]")),
    ("FastAPI / Flask / Django", ".py", re.compile(r"\b(?:FastAPI|Flask|django)\b")),
]


def analyze_codebase_footprint(
    repo_entries: List[Tuple[str, str]],
    adapter: DialectMigrationAdapter,
    max_files_per_repo: int = 2500,
) -> Dict[str, Any]:
    """
    Deterministically scans one or more linked code repositories for languages,
    frameworks, README coverage, DB drivers, and embedded dialect SQL idioms.
    """
    results: List[Dict[str, Any]] = []
    for repo_name, repo_path in repo_entries:
        if not repo_path or not os.path.isdir(repo_path):
            results.append({"repo": repo_name, "error": "Repository directory not found"})
            continue

        lang_files: Counter = Counter()
        lang_lines: Counter = Counter()
        driver_files: Dict[str, List[str]] = {}
        idiom_files: Dict[str, List[str]] = {}
        frameworks: Counter = Counter()
        manifests: List[str] = []
        readme_files: List[str] = []
        total_files = 0
        total_lines = 0
        subdirs_with_code = set()
        subdirs_with_readme = set()

        for root, dirs, files in os.walk(repo_path):
            dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS and not d.startswith("."))
            rel_dir = os.path.relpath(root, repo_path)
            for fname in sorted(files):
                if total_files >= max_files_per_repo:
                    break
                full_path = os.path.join(root, fname)
                rel_path = os.path.relpath(full_path, repo_path)
                lower_name = fname.lower()

                if lower_name == "readme.md":
                    readme_files.append(rel_path)
                    subdirs_with_readme.add(rel_dir)
                if lower_name in (
                    "composer.json", "package.json", "pom.xml", "build.gradle",
                    "pyproject.toml", "requirements.txt", "dockerfile",
                    "docker-compose.yml", "docker-compose.yaml", ".htaccess",
                    "php.ini", "web.config", "appsettings.json",
                ):
                    manifests.append(rel_path)

                _, ext = os.path.splitext(lower_name)
                lang = LANGUAGE_BY_EXT.get(ext)
                if not lang:
                    continue

                total_files += 1
                lang_files[lang] += 1
                subdirs_with_code.add(rel_dir)

                try:
                    if os.path.getsize(full_path) > 512 * 1024:
                        continue
                    with open(full_path, "r", encoding="utf-8", errors="ignore") as fh:
                        content = fh.read()
                except OSError:
                    continue

                lc = content.count("\n") + (1 if content else 0)
                lang_lines[lang] += lc
                total_lines += lc

                for fw_name, fw_ext, fw_pat in FRAMEWORK_SIGNALS:
                    if (ext == fw_ext or (fw_ext == ".php" and ext in (".php", ".phtml", ".inc"))) and fw_pat.search(content):
                        frameworks[fw_name] += 1

                detected = adapter.detect_codebase_patterns(content, ext)
                for drv in detected.get("drivers", []):
                    driver_files.setdefault(drv, []).append(rel_path)
                for idm in detected.get("sql_idioms", []):
                    idiom_files.setdefault(idm, []).append(rel_path)

        code_dirs_missing_readme = sorted(subdirs_with_code - subdirs_with_readme)
        results.append({
            "repo": repo_name,
            "total_source_files": total_files,
            "total_lines": total_lines,
            "languages": [
                {"language": lang, "files": lang_files[lang], "lines": lang_lines[lang]}
                for lang, _ in lang_files.most_common()
            ],
            "manifests": manifests[:30],
            "frameworks": dict(frameworks.most_common(10)),
            "readme_count": len(readme_files),
            "readme_files": readme_files[:25],
            "code_dirs_count": len(subdirs_with_code),
            "code_dirs_missing_readme_count": len(code_dirs_missing_readme),
            "db_drivers": {k: {"file_count": len(v), "sample_files": v[:10]} for k, v in driver_files.items()},
            "dialect_sql_idioms": {k: {"file_count": len(v), "sample_files": v[:10]} for k, v in idiom_files.items()},
        })

    return {"adapter": adapter.adapter_id, "repositories": results}


def render_codebase_inventory_markdown(inventory: Dict[str, Any]) -> str:
    lines = [
        "# Deterministic Codebase Inventory & Database Coupling Baseline",
        "",
        f"- **Dialect Profile**: `{inventory.get('adapter')}`",
        "",
    ]
    for r in inventory.get("repositories", []):
        lines.append(f"## Repository: `{r.get('repo')}`")
        if r.get("error"):
            lines.append(f"- **Error**: {r['error']}")
            lines.append("")
            continue
        lines.extend([
            f"- **Source Files Scanned**: `{r['total_source_files']}` (`{r['total_lines']:,}` lines)",
            f"- **README Coverage**: `{r['readme_count']}` README.md file(s) across `{r['code_dirs_count']}` code directories (`{r['code_dirs_missing_readme_count']}` directories missing READMEs)",
            f"- **Build / Config Manifests**: {', '.join(f'`{m}`' for m in r.get('manifests', [])) or 'None detected'}",
            f"- **Framework / Pattern Signals**: {', '.join(f'{k} ({v} files)' for k, v in r.get('frameworks', {}).items()) or 'None detected'}",
            "",
            "### Language Breakdown",
            "",
            "| Language | Files | Lines |",
            "| :--- | ---: | ---: |",
        ])
        for lang in r.get("languages", []):
            lines.append(f"| {lang['language']} | {lang['files']} | {lang['lines']:,} |")

        if r.get("db_drivers"):
            lines.extend([
                "",
                "### Database Driver Coupling",
                "",
                "| Driver / API | Files | Sample Paths |",
                "| :--- | ---: | :--- |",
            ])
            for drv, info in r["db_drivers"].items():
                samples = ", ".join(f"`{p}`" for p in info["sample_files"][:5])
                lines.append(f"| {drv} | {info['file_count']} | {samples} |")

        if r.get("dialect_sql_idioms"):
            lines.extend([
                "",
                "### Embedded Source-Dialect SQL Idioms",
                "",
                "| Construct | Files | Sample Paths |",
                "| :--- | ---: | :--- |",
            ])
            for idm, info in r["dialect_sql_idioms"].items():
                samples = ", ".join(f"`{p}`" for p in info["sample_files"][:5])
                lines.append(f"| {idm} | {info['file_count']} | {samples} |")

        lines.append("")

    return "\n".join(lines)
