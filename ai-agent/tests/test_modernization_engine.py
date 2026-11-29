import json
import os
import pytest

from migration_agent.engine import (
    OracleToPostgresAdapter,
    analyze_codebase_footprint,
    get_adapter,
    list_supported_adapters,
    render_assessment_markdown,
    render_codebase_inventory_markdown,
)
from migration_agent.agent import (
    get_install_guide_template,
    get_requirements_template,
    load_migration_project,
    upsert_work_packages,
    write_project_document,
)


def test_adapter_registry_and_type_mapping():
    adapters = list_supported_adapters()
    assert "oracle->postgres" in adapters
    assert "oracle->oracle" in adapters

    adapter = get_adapter("oracle", "postgresql")
    assert isinstance(adapter, OracleToPostgresAdapter)
    assert adapter.map_datatype("VARCHAR2", length=120)["target_type"] == "varchar(120)"
    assert adapter.map_datatype("NUMBER", precision=9, scale=0)["target_type"] == "integer"
    assert adapter.map_datatype("NUMBER", precision=12, scale=2)["target_type"] == "numeric(12,2)"
    assert adapter.map_datatype("CLOB")["target_type"] == "text"
    assert adapter.map_datatype("RAW", length=16)["target_type"] == "uuid"
    assert adapter.map_datatype("BFILE")["risk"] == "high"

    with pytest.raises(ValueError):
        get_adapter("oracle", "nonexistent_db")


def test_deterministic_schema_assessment_and_volumes():
    adapter = get_adapter("oracle", "postgres")
    metadata = {
        "db": "pdb22",
        "owner": "RNTMGR2",
        "objects": [
            {"OBJECT_TYPE": "TABLE", "OBJECT_NAME": "PR_LEASES"},
            {"OBJECT_TYPE": "TABLE", "OBJECT_NAME": "PR_DOCUMENTS"},
            {"OBJECT_TYPE": "PACKAGE BODY", "OBJECT_NAME": "RNT_MAILER_PKG"},
            {"OBJECT_TYPE": "VIEW", "OBJECT_NAME": "V_ACTIVE_LEASES"},
        ],
        "columns": [
            {"TABLE_NAME": "PR_LEASES", "COLUMN_NAME": "LEASE_ID", "DATA_TYPE": "NUMBER", "DATA_PRECISION": 10, "DATA_SCALE": 0},
            {"TABLE_NAME": "PR_DOCUMENTS", "COLUMN_NAME": "DOC_FILE", "DATA_TYPE": "BFILE"},
        ],
        "invalid_objects": [{"OBJECT_TYPE": "VIEW", "OBJECT_NAME": "V_OLD_REPORT"}],
        "db_links": [{"DB_LINK": "REMOTE_ERP"}],
        "table_volumes": [
            {"TABLE_NAME": "PR_LEASES", "NUM_ROWS": 12500000, "SIZE_BYTES": 2 * 1024 * 1024 * 1024},
            {"TABLE_NAME": "PR_DOCUMENTS", "NUM_ROWS": 50000, "SIZE_BYTES": 20 * 1024 * 1024},
        ],
        "sources": [
            {
                "name": "RNT_MAILER_PKG",
                "type": "PACKAGE BODY",
                "text": """
                PROCEDURE send_notice IS
                  PRAGMA AUTONOMOUS_TRANSACTION;
                BEGIN
                  UTL_SMTP.open_connection('mail.internal');
                  SELECT NVL(a, 0) FROM dual WHERE ROWNUM = 1;
                END;
                """,
            },
            {
                "name": "V_ACTIVE_LEASES",
                "type": "VIEW",
                "text": "SELECT l.lease_id, DECODE(l.status, 'A', 1, 0) FROM pr_leases l, pr_units u WHERE l.unit_id = u.unit_id(+) CONNECT BY PRIOR l.lease_id = l.parent_id",
            },
        ],
    }

    report = adapter.assess_schema(metadata)
    assert report["summary"]["total_objects"] == 4
    assert report["summary"]["total_cost_units"] > 10
    assert report["summary"]["db_link_count"] == 1
    assert report["data_volumes"]["total_rows"] == 12550000
    assert len(report["data_volumes"]["large_tables"]) == 1
    assert report["data_volumes"]["large_tables"][0]["table"] == "PR_LEASES"
    assert any(c["object"] == "RNT_MAILER_PKG" for c in report["service_extraction_candidates"])

    md = render_assessment_markdown(report)
    assert "RNT_MAILER_PKG" in md
    assert "Data Volume & Cutover Sizing Hotspots" in md
    assert "PR_LEASES" in md


def test_sqlglot_oracle_to_postgres_transpilation_and_ddl():
    adapter = get_adapter("oracle", "postgres")
    tx = adapter.transpile_sql("SELECT NVL(a, 0), SYSDATE FROM DUAL WHERE ROWNUM <= 10")
    assert tx["success"] is True
    assert "COALESCE" in tx["target_sql"].upper()
    assert any("ROWNUM" in w for w in tx["warnings"])

    ddl_res = adapter.generate_target_ddl(
        table_name="PR_LEASES",
        schema_name="rntmgr2",
        table_comment="Lease agreements",
        columns=[
            {"COLUMN_NAME": "LEASE_ID", "DATA_TYPE": "NUMBER", "DATA_PRECISION": 10, "DATA_SCALE": 0, "NULLABLE": "N"},
            {"COLUMN_NAME": "CREATED_AT", "DATA_TYPE": "DATE", "NULLABLE": "N", "DATA_DEFAULT": "SYSDATE"},
            {"COLUMN_NAME": "NOTES", "DATA_TYPE": "VARCHAR2", "DATA_LENGTH": 500, "NULLABLE": "Y"},
        ],
        constraints=[
            {"CONSTRAINT_TYPE": "P", "CONSTRAINT_NAME": "PK_PR_LEASES", "columns": ["LEASE_ID"]},
        ],
        indexes=[
            {"INDEX_NAME": "IDX_PR_LEASES_CREATED", "UNIQUENESS": "NONUNIQUE", "columns": ["CREATED_AT"]},
        ],
    )
    assert "CREATE TABLE rntmgr2.pr_leases" in ddl_res["ddl"]
    assert "lease_id bigint NOT NULL" in ddl_res["ddl"]
    assert "DEFAULT CURRENT_TIMESTAMP NOT NULL" in ddl_res["ddl"]
    assert "CREATE INDEX idx_pr_leases_created" in ddl_res["ddl"]
    assert "COMMENT ON TABLE rntmgr2.pr_leases" in ddl_res["ddl"]


def test_codebase_footprint_scanner_detects_legacy_php_oracle(tmp_path):
    php_repo = tmp_path / "rental-php"
    (php_repo / "includes").mkdir(parents=True)
    (php_repo / "includes" / "db.php").write_text(
        "<?php\n$conn = oci_connect($u, $p, $dsn);\n$st = oci_parse($conn, 'SELECT NVL(rent, 0) FROM pr_leases WHERE ROWNUM <= 5');\n",
        encoding="utf-8",
    )
    (php_repo / "index.php").write_text(
        "<?php\nrequire_once 'includes/db.php';\necho $_GET['prop_id'];\n",
        encoding="utf-8",
    )

    adapter = get_adapter("oracle", "postgres")
    inv = analyze_codebase_footprint([("rental-php", str(php_repo))], adapter)
    repo_info = inv["repositories"][0]
    assert repo_info["total_source_files"] == 2
    assert "PHP OCI8 (oci_connect / oci_parse)" in repo_info["db_drivers"]
    assert "NVL / NVL2" in repo_info["dialect_sql_idioms"]
    assert repo_info["readme_count"] == 0
    assert repo_info["code_dirs_missing_readme_count"] == 2

    md = render_codebase_inventory_markdown(inv)
    assert "PHP OCI8" in md
    assert "rental-php" in md


@pytest.mark.asyncio
async def test_project_document_and_work_package_tools(tmp_path, monkeypatch):
    monkeypatch.setenv("GIT_REPOS_DIR", str(tmp_path))
    monkeypatch.setenv("GIT_MODE", "local")
    repo_dir = tmp_path / "modern-app"
    proj_dir = repo_dir / "docs" / "projects" / "rntmgr2-mod"
    proj_dir.mkdir(parents=True)
    (proj_dir / "program.json").write_text(
        json.dumps({
            "version": 1,
            "slug": "rntmgr2-mod",
            "title": "RNTMGR2 Modernization",
            "phase": "requirements",
            "gates": {"requirements": {"status": "draft"}, "design": {"status": "locked", "docs": []}},
            "workPackages": [],
        }),
        encoding="utf-8",
    )

    w_res = json.loads(await write_project_document(
        "modern-app",
        "rntmgr2-mod",
        "02-designs/data-migration-plan.md",
        "# Data Migration Plan\n\nCutover strategy.",
        register_as="data_migration_plan",
    ))
    assert w_res["savedPath"].endswith("02-designs/data-migration-plan.md")

    wp_res = json.loads(await upsert_work_packages(
        "modern-app",
        "rntmgr2-mod",
        [{"id": "wp-01", "title": "Core Schema DDL", "targetRepo": "modern-app", "branch": "feat/wp-01-schema"}],
    ))
    assert wp_res["count"] == 1

    loaded = json.loads(await load_migration_project("modern-app", "rntmgr2-mod"))
    assert loaded["manifest"]["gates"]["design"]["dataMigrationPlanPath"].endswith("data-migration-plan.md")
    assert loaded["manifest"]["workPackages"][0]["id"] == "wp-01"

    # Requirements template tool returns canonical Markdown headings and links existing TDDs
    await write_project_document(
        "modern-app",
        "rntmgr2-mod",
        "02-designs/01-core-schema-tdd.md",
        "# Core Schema TDD\n",
        register_as="design_doc",
        title="Core Schema TDD",
    )
    tpl_res = json.loads(await get_requirements_template("modern-app", "rntmgr2-mod"))
    tpl_md = tpl_res["templateMarkdown"]
    for heading in (
        "## Overview",
        "### Problem Description",
        "### Solution",
        "### Business Need",
        "### Bug Reference",
        "## Requirements",
        "#### 1. Customer Requirement",
        "#### 2. Use Cases",
        "#### 3. Functionality and Feature Description",
        "##### Current behavior",
        "##### New functionality",
        "##### New concepts",
        "##### User Interface",
        "#### 4. Preconditions and Assumptions",
        "#### 5. Limitations",
        "#### 6. Dependencies and Impact Analysis",
        "#### 7. Known issues",
        "### User Interface Requirements",
        "### Performance Requirements",
        "## Design",
        "### Data Model",
        "#### Schema Changes",
        "#### Seed Data",
        "#### Data Upgrade",
        "### Code",
        "#### APIs",
        "#### Non-API Code Changes",
        "### User Interface",
        "## Test Plans",
    ):
        assert heading in tpl_md
    assert "[01-core-schema-tdd.md](./02-designs/01-core-schema-tdd.md)" in tpl_md
    assert "[data-migration-plan.md](./02-designs/data-migration-plan.md)" in tpl_md

    # Install guide template detects deployment/migration files and registers cleanly
    (repo_dir / "docker-compose.yml").write_text("services:\n  db:\n    image: postgres:16\n", encoding="utf-8")
    (repo_dir / "migrations").mkdir(exist_ok=True)
    (repo_dir / "migrations" / "001_init.sql").write_text("CREATE SCHEMA rntmgr2;\n", encoding="utf-8")
    ig_res = json.loads(await get_install_guide_template("modern-app", "rntmgr2-mod"))
    assert "docker-compose.yml" in ig_res["detectedProjectFiles"]
    assert "migrations/001_init.sql" in ig_res["detectedProjectFiles"]
    ig_md = ig_res["templateMarkdown"]
    assert "Environment Setup & Installation Guide" in ig_md
    assert "Legacy to Target Concept Quick Reference" in ig_md
    assert "PostgreSQL Cluster + Database" in ig_md

    saved_ig = json.loads(await write_project_document(
        "modern-app",
        "rntmgr2-mod",
        "04-install-guide.md",
        ig_md,
        register_as="install_guide",
    ))
    assert saved_ig["savedPath"].endswith("04-install-guide.md")
    reloaded = json.loads(await load_migration_project("modern-app", "rntmgr2-mod"))
    assert reloaded["manifest"]["installGuidePath"].endswith("04-install-guide.md")
