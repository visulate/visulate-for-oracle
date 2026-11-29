"""
Canonical Markdown Requirements Specification template and style guide for Visulate
Migration & Modernization projects.

Structure mirrors the user's wiki-requirements template (converted to Markdown)
and incorporates the depth/style conventions of worked functional & design specs
(domain-organized functional requirements, numbered use cases, new concepts,
tabular business/mapping rules, and Design subsections that reference generated
Technical Design Documents under ./02-designs/).
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional


REQUIREMENTS_STYLE_GUIDE = """\
Follow these authoring standards when populating the Requirements Specification:
1. **Preserve the exact Markdown heading hierarchy** from the template below (## Overview through ## Test Plans). Do not drop required headings; if a section has no items yet (e.g. Bug Reference or Known issues), write a concise placeholder note such as "None identified yet."
2. **Concrete, Business-Grounded Prose**: Explain *why* the current system falls short in Problem Description and Business Need, then state the target behavior crisply in Solution (including an explicit In-Scope vs. Out-of-Scope Markdown table).
3. **Numbered, Actor-Driven Use Cases**: Under `#### 2. Use Cases`, write concrete end-to-end flows with numbered steps (Actor action -> System behavior -> Verification/save) rather than vague one-liners.
4. **Structured Tables & Domain Rules**: Under `#### 3. Functionality and Feature Description`, organize capabilities clearly by functional area, compare `##### Current behavior` vs. `##### New functionality`, define domain terminology in `##### New concepts`, and use Markdown tables for business rules, mappings, role permissions, or screen behaviors.
5. **Performance & Operational Targets**: Capture measured data volumes (from `03-artifacts/db-assessment-*.md`), downtime/cutover windows, RPO/RTO, and response-time/throughput targets under `### Performance Requirements`.
6. **Design Section with TDD Cross-References**:
   - Under `## Design` (`Data Model` -> `Schema Changes`, `Seed Data`, `Data Upgrade`; `Code` -> `APIs`, `Non-API Code Changes`; `User Interface`), summarize key design decisions AND link to the modular Technical Design Documents and plans using clickable relative Markdown links (e.g., `[Core Schema TDD](./02-designs/01-core-schema-tdd.md)`, `[Data Migration & Cutover Plan](./02-designs/data-migration-plan.md)`, `[Implementation Plan](./02-designs/implementation-plan.md)`).
   - If Phase 2 TDDs already exist in `02-designs/`, inspect them and link each relevant TDD into the matching `## Design` subsection rather than duplicating full DDL or code listings inline.
   - In Phase 1 (before TDDs are authored), provide high-level design outlines and reference deterministic baselines in `./03-artifacts/`.
   - In Phase 2 (after TDDs are authored), update `## Design` and `## Test Plans` in `01-requirements-sow.md` to reference all newly generated TDDs while preserving all human edits in `## Overview` and `## Requirements`.
7. **Actionable Test Plans**: Under `## Test Plans`, specify functional acceptance tests, data migration/reconciliation checks (row counts, checksums, edge cases), performance/cutover dry-runs, and regression test suites.
"""


def render_requirements_template(
    manifest: Optional[Dict[str, Any]] = None,
    existing_design_docs: Optional[List[str]] = None,
    existing_artifacts: Optional[List[str]] = None,
) -> str:
    """
    Renders the canonical Markdown Requirements Specification template pre-filled with
    project metadata and clickable relative links to any existing ./02-designs/ TDDs
    and ./03-artifacts/ baselines.
    """
    m = manifest or {}
    title = m.get("title") or "Project"
    slug = m.get("slug") or ""
    project_type = m.get("projectType") or "modernization"
    source_db = m.get("sourceDb") or ""
    source_dialect = m.get("sourceDialect") or "oracle"
    target_db = m.get("targetDb") or ""
    target_dialect = m.get("targetDialect") or "postgres"
    target_stack = m.get("targetStack") or "TBD"
    downtime_notes = m.get("downtimeNotes") or "TBD"
    branch = m.get("programBranch") or "current"
    schemas = ", ".join(m.get("sourceSchemas") or []) or "TBD"
    repos = ", ".join(m.get("sourceRepos") or []) or "None linked yet"

    design_docs = [d for d in (existing_design_docs or []) if d]
    artifacts = [a for a in (existing_artifacts or []) if a]

    def _rel_link(project_rel: str) -> str:
        clean = project_rel.lstrip("./")
        label = clean.split("/")[-1]
        return f"[{label}](./{clean})"

    design_refs_block = ""
    if design_docs:
        links = "\n".join(f"- {_rel_link(d)}" for d in design_docs)
        design_refs_block = f"\n**Referenced Technical Design Documents:**\n{links}\n"
    else:
        design_refs_block = (
            "\n*(Phase 2 Technical Design Documents under `./02-designs/` will be "
            "referenced in the subsections below once authored.)*\n"
        )

    artifacts_refs_block = ""
    if artifacts:
        links = "\n".join(f"- {_rel_link(a)}" for a in artifacts)
        artifacts_refs_block = f"\n**Deterministic Discovery Baselines:**\n{links}\n"

    return f"""---
status: draft
phase: requirements
slug: {slug}
project_type: {project_type}
source_db: {source_db}
source_dialect: {source_dialect}
target_db: {target_db}
target_dialect: {target_dialect}
---

# {title} — Requirements Specification

## Overview

- [Overview](#overview)
  - [Problem Description](#problem-description)
  - [Solution](#solution)
  - [Business Need](#business-need)
  - [Bug Reference](#bug-reference)
- [Requirements](#requirements)
  - [Functional Requirements](#functional-requirements)
    - [1. Customer Requirement](#1-customer-requirement)
    - [2. Use Cases](#2-use-cases)
    - [3. Functionality and Feature Description](#3-functionality-and-feature-description)
    - [4. Preconditions and Assumptions](#4-preconditions-and-assumptions)
    - [5. Limitations](#5-limitations)
    - [6. Dependencies and Impact Analysis](#6-dependencies-and-impact-analysis)
    - [7. Known issues](#7-known-issues)
  - [User Interface Requirements](#user-interface-requirements)
  - [Performance Requirements](#performance-requirements)
- [Design](#design)
  - [Data Model](#data-model)
    - [Schema Changes](#schema-changes)
    - [Seed Data](#seed-data)
    - [Data Upgrade](#data-upgrade)
  - [Code](#code)
    - [APIs](#apis)
    - [Non-API Code Changes](#non-api-code-changes)
  - [User Interface](#user-interface-1)
- [Test Plans](#test-plans)

### Problem Description
*(Describe the current system limitations, technical debt, or operational gaps driving this project.)*

- **Project Type**: `{project_type}`
- **Source Database**: `{source_db or 'TBD'}` (Schemas: `{schemas}`, Dialect: `{source_dialect}`)
- **Target Database / Platform**: `{target_db or target_dialect}` (Dialect: `{target_dialect}`)
- **Target Architecture**: {target_stack}
- **Linked Legacy Repositories**: {repos}
- **Program Branch**: `{branch}`
{artifacts_refs_block}
### Solution
*(High-level description of the proposed solution, target architecture, and Statement of Work scope boundaries.)*

| Area / Component | In Scope | Out of Scope | Notes |
| :--- | :---: | :---: | :--- |
| Database Schema & Objects | Yes | | |
| Data Migration & Reconciliation | Yes | | |
| Application / API Refactoring | TBD | | |

### Business Need
*(Justify the project: business value, cost/risk reduction, maintainability, or compliance drivers.)*

### Bug Reference
*(List high-level tracking bugs, issues, or GitHub/Jira references.)*

---

## Requirements

### Functional Requirements

#### 1. Customer Requirement
*(State the core customer/stakeholder objectives and acceptance criteria.)*

#### 2. Use Cases
*(Document step-by-step user and system workflows using numbered steps for each primary use case.)*

- **Use Case 1 — TBD**
  1. Actor initiates action.
  2. System validates and processes request.
  3. Actor verifies outcome.

#### 3. Functionality and Feature Description

##### Current behavior
*(Summarize existing database objects, PL/SQL logic, legacy application behavior, and pain points discovered during baseline analysis.)*

##### New functionality
*(Describe target features, workflows, business rules, and behavioral changes in detail — using Markdown tables for rule matrices and mappings where helpful.)*

##### New concepts
*(Define new domain entities, terms, classifications, or architectural concepts introduced by this project.)*

##### User Interface
*(Summarize functional UI changes, new screens, reports, and role-based access rules.)*

#### 4. Preconditions and Assumptions
*(List prerequisites, environment assumptions, and stakeholder sign-off conditions.)*

#### 5. Limitations
*(Document explicit scope exclusions, deferred capabilities, and known platform constraints.)*

#### 6. Dependencies and Impact Analysis
*(Identify upstream/downstream systems, shared schemas, DB links, linked codebases, and cross-team impacts.)*

#### 7. Known issues
*(Record open questions, risks, and known defects to resolve prior to cutover.)*

### User Interface Requirements
*(Detail screen layouts, navigation changes, validation behaviors, accessibility, and reporting requirements.)*

### Performance Requirements
- **Downtime Tolerance / Cutover Window**: {downtime_notes}
- **RPO / RTO Targets**: TBD
- **Data Volume Highlights**: *(Populated from deterministic DB assessment)*
- **Latency & Throughput Targets**: *(Specify query/API response-time and batch-processing targets)*

---

## Design
{design_refs_block}
### Data Model

#### Schema Changes
*(Summarize new or modified tables, columns, views, constraints, and indexes, and reference the corresponding TDD(s) under `./02-designs/`.)*

#### Seed Data
*(Document default lookup tables, reference data, configuration rules, and initial seed records, referencing the relevant TDD(s).)*

#### Data Upgrade
*(Summarize historical data migration, backfills, cutover strategy, and reconciliation rules, referencing `./02-designs/data-migration-plan.md`.)*

### Code

#### APIs
*(Summarize database packages/procedures, REST/GraphQL endpoints, and service contracts, referencing the relevant TDD(s).)*

#### Non-API Code Changes
*(Summarize background jobs, ETL/migration scripts, shared libraries, configuration, and legacy code refactoring, referencing `./02-designs/implementation-plan.md` and TDDs.)*

### User Interface
*(Summarize UI component designs, screen flows, reports, and role-based permissions, referencing the UI/Frontend TDD(s) if applicable.)*

---

## Test Plans
*(Define functional acceptance tests, data migration validation/reconciliation tests, performance benchmarks, and regression test coverage.)*

- **Approval Status**: Draft — approve via Workbench **Approve Requirements** button or Git PR merge to unlock Technical Design.
"""


INSTALL_GUIDE_STYLE_GUIDE = """\
Follow these authoring standards when creating or updating `04-install-guide.md`:
1. **Write for a Capable Technical User Who Is New to the Target Stack**:
   - Assume the reader knows systems administration or database concepts (e.g., an Oracle DBA using PostgreSQL for the first time, or a sysadmin who managed a legacy PHP/Apache/on-prem system moving to containers/Node/Python/cloud), NOT the quirks of the new stack.
   - Explain *why* each setup step or configuration setting matters — don't drop unexplained CLI flags or cryptic config snippets.
   - Include a **Concept Translation Table** mapping familiar legacy concepts to their target equivalents (e.g., Oracle PDB/Schema/Tablespace/SQL*Plus/Data Pump/tnsnames.ora → PostgreSQL Database/Schema/Tablespace/`psql`/`pg_dump`/connection URI).
2. **Exact, Copy-Pasteable Commands Grounded in Real Project Files**:
   - Inspect actual files in the repository (`Dockerfile`, `docker-compose.yml`, `package.json`, `requirements.txt`, `migrations/`, `sql/`, `.env.example`, etc.) before writing commands so every path, script name, and package version matches reality.
   - Provide verification commands after every major setup step (`psql -c "SELECT version();"`, health checks, smoke tests) and show what healthy output looks like.
3. **Security & Zero Hardcoded Secrets**:
   - NEVER include real passwords, API keys, tokens, or production credentials. Use explicit placeholders (`<DB_PASSWORD>`, `.env` templates) and explain least-privilege DB roles (separate migration/owner role vs. runtime application role).
4. **Keep It Continuously Maintained**:
   - Read the existing `04-install-guide.md` first to preserve direct human edits and site-specific notes.
   - Whenever Phase 2 designs or Phase 3 work packages add new dependencies, database extensions, environment variables, migration scripts, services, or ports, update the relevant sections and append a brief entry to the **Maintenance History** table.
"""


def render_install_guide_template(
    manifest: Optional[Dict[str, Any]] = None,
    existing_design_docs: Optional[List[str]] = None,
    detected_project_files: Optional[List[str]] = None,
) -> str:
    """
    Renders the canonical Markdown Environment Setup & Installation Guide template
    tailored for technical users who may be new to the target deployment environment.
    """
    m = manifest or {}
    title = m.get("title") or "Project"
    slug = m.get("slug") or ""
    project_type = m.get("projectType") or "modernization"
    source_dialect = (m.get("sourceDialect") or "oracle").lower()
    target_dialect = (m.get("targetDialect") or "postgres").lower()
    target_stack = m.get("targetStack") or "TBD"

    design_docs = [d for d in (existing_design_docs or []) if d]
    detected = [f for f in (detected_project_files or []) if f]

    design_links = ""
    if design_docs:
        design_links = "\n".join(
            f"- [{d.split('/')[-1]}](./{d.lstrip('./')})" for d in design_docs
        )
    else:
        design_links = "- *(Technical Design Documents and Data Migration Plan will be linked here once authored in Phase 2.)*"

    detected_block = ""
    if detected:
        sample = "\n".join(f"- `{p}`" for p in detected[:25])
        detected_block = f"\n**Detected Repository Deployment / Build Files:**\n{sample}\n"

    if source_dialect == "oracle" and target_dialect in ("postgres", "postgresql"):
        concept_table = """\
| Familiar Oracle / Legacy Concept | Target PostgreSQL / Modern Equivalent | Key Operational Difference |
| :--- | :--- | :--- |
| Oracle Instance / CDB + PDB | PostgreSQL Cluster + Database | A single PostgreSQL server (cluster) hosts multiple isolated databases; cross-database queries require `postgres_fdw` rather than transparent joins. |
| Oracle User / Schema (1:1) | Role (Login) + Schema (Namespace) | Roles and schemas are separate in PostgreSQL; create a dedicated owner role for DDL and a least-privilege app role for runtime DML. |
| `sqlplus` / `sqlcl` | `psql` | Interactive CLI client; meta-commands start with `\\` (`\\dt` lists tables, `\\dn` lists schemas, `\\du` lists roles, `\\q` quits). |
| `tnsnames.ora` / EZCONNECT | Connection URI / `pg_service.conf` | Standard format: `postgresql://<user>:<password>@<host>:5432/<database>?sslmode=require`. |
| `expdp` / `impdp` (Data Pump) | `pg_dump` / `pg_restore` | Logical backup/restore tools; use `-Fc` (custom format) for parallel restores (`-j`). |
| `init.ora` / `SPFILE` + `sqlnet.ora` | `postgresql.conf` + `pg_hba.conf` | Server parameters live in `postgresql.conf`; client network & authentication rules live in `pg_hba.conf`. |
| `DBA_TABLES` / `V$SESSION` | `information_schema` / `pg_catalog` / `pg_stat_activity` | System views for inspecting schemas, active queries, locks (`pg_locks`), and replication. |"""
    else:
        concept_table = f"""\
| Legacy Environment Concept ({source_dialect}) | Target Environment Equivalent ({target_dialect}) | Key Operational Difference |
| :--- | :--- | :--- |
| Database Server & Credentials | Target `{target_dialect}` Service & Roles | Document connection strings, TLS requirements, and role separation here. |
| Application Runtime / Web Server | {target_stack} | Document process manager, container runtime, or reverse proxy equivalents here. |
| Backup & Recovery Utilities | Target Native Backup / Snapshot Tooling | Document logical dump and point-in-time recovery equivalents here. |"""

    return f"""---
status: draft
phase: setup
slug: {slug}
project_type: {project_type}
source_dialect: {source_dialect}
target_dialect: {target_dialect}
---

# {title} — Environment Setup & Installation Guide

## 1. Overview & Audience
This guide walks through creating, configuring, deploying, and verifying the runtime environment for **{title}**.
It is written for technical operators (such as DBAs and systems administrators) who understand enterprise database and application administration, **without assuming prior deep experience with the new target stack** (`{target_dialect}` / {target_stack}).

**Related Project Documents:**
- [Requirements Specification](./01-requirements-sow.md)
{design_links}
{detected_block}
### Legacy to Target Concept Quick Reference
{concept_table}

---

## 2. Prerequisites & Required Software
*(List exact supported OS/platform versions, database server/client versions, language runtimes, container tools, and network/firewall ports required before installation.)*

| Component | Minimum / Target Version | Purpose | Verify Command |
| :--- | :--- | :--- | :--- |
| Target Database (`{target_dialect}`) | TBD | Primary data store | *(e.g. `psql --version`)* |
| Application Runtime | TBD | Runs application / API services | *(e.g. `node -v` / `python3 --version`)* |
| Container Runtime (Optional) | TBD | Local / production container deployment | `docker --version` |

### Installing Prerequisites
*(Provide step-by-step installation instructions for Linux/macOS or container-based setups, explaining what each package provides.)*

---

## 3. Target Database Setup & Configuration
*(Step-by-step instructions for provisioning the target database, explaining concepts clearly for first-time operators.)*

### 3.1 Provisioning the Database Instance
*(Provide both containerized quick-start and native/managed-cloud setup instructions.)*

### 3.2 Roles, Database, Schemas & Least-Privilege Permissions
*(Provide exact SQL commands to create the schema owner role, runtime application role, database, schemas, and required extensions, explaining why owner vs. runtime roles are separated.)*

### 3.3 Essential Database Configuration & Tuning
*(Document key configuration settings — e.g., `postgresql.conf`, `pg_hba.conf`, connection pooling, TLS/SSL, timeouts, and memory settings — and how to reload configuration safely.)*

### 3.4 Verify Database Connectivity
*(Provide a copy-pasteable connection test command and expected output.)*

---

## 4. Application & Service Configuration

### 4.1 Environment Variables
*(Document every required and optional environment variable. NEVER store real secrets in Git — use placeholders and explain how secrets should be injected in production.)*

| Variable | Required | Example / Placeholder | Description |
| :--- | :---: | :--- | :--- |
| `DATABASE_URL` | Yes | `postgresql://<app_user>:<password>@localhost:5432/<db>` | Target database connection string |

### 4.2 Installing Dependencies & Building
*(Exact commands to install dependencies, build assets/services, and verify the build.)*

---

## 5. Schema Deployment & Data Migration
*(Exact ordered sequence for applying DDL migrations, loading seed data, running historical data migration scripts, and verifying row counts/checksums. Reference `./02-designs/data-migration-plan.md` for cutover procedures.)*

1. **Apply Schema Migrations**: *(Add exact migration commands as Work Packages are implemented)*
2. **Load Seed / Reference Data**: *(Add exact seed commands)*
3. **Run Data Migration & Reconciliation**: *(Add ETL & validation commands)*

---

## 6. Running & Operating the Application
*(Explain how to start, stop, restart, and inspect logs in both local/staging and production environments — e.g. Docker Compose, systemd service, or Kubernetes manifests.)*

---

## 7. Verification & Smoke Tests
*(Provide concrete commands to confirm the environment is healthy end-to-end: DB schema check, API health endpoint, automated test suite, and sample user workflow.)*

---

## 8. Day-2 Operations, Backups & Troubleshooting

### 8.1 Backups & Restore
*(Provide concrete backup & restore commands — e.g. `pg_dump` / `pg_restore` — and explain how they map to legacy backup workflows.)*

### 8.2 Monitoring Active Sessions, Locks & Logs
*(Provide practical diagnostic queries and log inspection commands for operators new to `{target_dialect}`.)*

### 8.3 Common Issues & Troubleshooting
| Symptom | Likely Cause | Resolution |
| :--- | :--- | :--- |
| Connection refused / auth failed | Service not running or host auth rule missing | Check service status, port/firewall, and auth config (e.g., `pg_hba.conf` / TLS mode). |

---

## 9. Maintenance History
| Date / Phase | Work Package / Change | Summary of Environment Updates |
| :--- | :--- | :--- |
| Initial Setup | Project Created | Generated initial Environment Setup & Installation Guide template. |
"""

