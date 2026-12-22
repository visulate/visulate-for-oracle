/*!
 * Copyright 2026 Visulate LLC. All Rights Reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

const fs = require('fs');
const path = require('path');
const oracledb = require('oracledb');
const gitService = require('./gitService');
const { dbConfig } = require('./config-sanitizer');
const dbService = require('./database');
const logger = require('./logger');

const PROJECTS_ROOT_SEGMENTS = ['docs', 'projects'];
const LEGACY_PROJECTS_ROOT_SEGMENTS = ['docs', 'modernization'];
const VALID_PROJECT_TYPES = ['modernization', 'db-migration', 'cloud-lift-shift', 'refactoring'];
const VALID_WP_STATUSES = ['pending', 'in_progress', 'review', 'done'];

function sanitizeSlug(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('Invalid project slug. Use letters, numbers, hyphens, dots, or underscores.');
  }
  return cleaned;
}

function getEndpointRecord(db) {
  const ep = (dbConfig.endpoints || []).find(e => e.namespace === db);
  if (!ep) {
    throw new Error(`Requested database '${db}' was not found`);
  }
  return {
    namespace: ep.namespace,
    poolAlias: ep.connect?.poolAlias,
    dbType: ep.connect?.dbType || 'oracle',
    description: ep.description || ep.namespace
  };
}

function resolveProjectRoot(repoDir, slug, createIfMissing = false) {
  if (!repoDir || !fs.existsSync(repoDir)) {
    throw new Error('Repository does not exist');
  }
  const safeSlug = sanitizeSlug(slug);
  const realRepo = fs.realpathSync(repoDir);
  const primary = path.resolve(realRepo, ...PROJECTS_ROOT_SEGMENTS, safeSlug);
  const legacy = path.resolve(realRepo, ...LEGACY_PROJECTS_ROOT_SEGMENTS, safeSlug);

  let target = primary;
  if (!createIfMissing && !fs.existsSync(primary) && fs.existsSync(legacy)) {
    target = legacy;
  }

  if (!target.startsWith(realRepo + path.sep)) {
    throw new Error('Invalid project directory path.');
  }
  gitService.assertNoSymlinkComponents(realRepo, target);
  if (fs.existsSync(target)) {
    const realTarget = fs.realpathSync(target);
    if (!realTarget.startsWith(realRepo + path.sep)) {
      throw new Error('Invalid project directory path: resolves outside repository root.');
    }
  }
  return { safeSlug, projectDir: target, relRoot: path.relative(realRepo, target).replace(/\\/g, '/') };
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    logger.log('warn', `Failed to read JSON ${filePath}: ${err.message}`);
    return null;
  }
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {
      // ignore cleanup error
    }
    throw err;
  }
}

function assertSafeRepoFile(repoDir, targetPath) {
  if (!targetPath || typeof targetPath !== 'string') {
    throw new Error('Invalid repository file path');
  }
  if (!repoDir || !fs.existsSync(repoDir)) {
    throw new Error('Repository does not exist');
  }
  const realRepo = fs.realpathSync(repoDir);
  const normRepo = path.resolve(repoDir);
  let candidate;
  if (path.isAbsolute(targetPath)) {
    const absTarget = path.resolve(targetPath);
    if (absTarget.startsWith(normRepo + path.sep)) {
      candidate = path.join(realRepo, absTarget.slice(normRepo.length + 1));
    } else {
      candidate = absTarget;
    }
  } else {
    candidate = path.resolve(realRepo, targetPath);
  }

  const rel = path.relative(realRepo, candidate);
  const parts = rel.split(path.sep);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || parts.includes('..') || parts.includes('.git')) {
    throw new Error(`Invalid repository file path: '${targetPath}' escapes repository root`);
  }

  if (fs.existsSync(candidate)) {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Invalid repository file path: refusing to modify symlink '${rel}'`);
    }
  }

  // Reject any symlink component along the path from repo root to target (blocks internal symlinks to .git or outside repo)
  gitService.assertNoSymlinkComponents(realRepo, candidate);

  if (fs.existsSync(candidate)) {
    const realTarget = fs.realpathSync(candidate);
    if (!realTarget.startsWith(realRepo + path.sep)) {
      throw new Error(`Invalid repository file path: '${rel}' resolves outside repository root`);
    }
    const realRelParts = path.relative(realRepo, realTarget).split(path.sep);
    if (realRelParts.includes('.git')) {
      throw new Error(`Invalid repository file path: '${rel}' resolves inside .git`);
    }
  } else {
    let parent = path.dirname(candidate);
    while (parent && parent !== realRepo && !fs.existsSync(parent)) {
      const next = path.dirname(parent);
      if (next === parent) break;
      parent = next;
    }
    if (fs.existsSync(parent)) {
      const realParent = fs.realpathSync(parent);
      if (realParent !== realRepo && !realParent.startsWith(realRepo + path.sep)) {
        throw new Error(`Invalid repository file path: parent of '${rel}' resolves outside repository root`);
      }
      const realParentParts = realParent === realRepo ? [] : path.relative(realRepo, realParent).split(path.sep);
      if (realParentParts.includes('.git')) {
        throw new Error(`Invalid repository file path: parent of '${rel}' resolves inside .git`);
      }
    }
  }
  return candidate;
}

function syncMarkdownFrontmatterStatus(repoDir, filePath, newStatus) {
  if (!filePath) return;
  const safePath = assertSafeRepoFile(repoDir, filePath);
  if (!fs.existsSync(safePath)) return;
  const content = fs.readFileSync(safePath, 'utf8');
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (match) {
    const fm = match[1];
    const updatedFm = /^status\s*:/m.test(fm)
      ? fm.replace(/^status\s*:.*$/m, `status: ${newStatus}`)
      : `${fm}${eol}status: ${newStatus}`;
    writeFileAtomic(safePath, `---${eol}${updatedFm}${eol}---${eol}${content.slice(match[0].length)}`);
    return;
  }
  writeFileAtomic(safePath, `---${eol}status: ${newStatus}${eol}---${eol}${eol}${content}`);
}

function walkProjectFiles(repoDir, projectDir) {
  const allFiles = [];
  if (!fs.existsSync(projectDir)) return allFiles;
  const realRepo = fs.realpathSync(repoDir);
  gitService.assertNoSymlinkComponents(realRepo, projectDir);

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === '.git' || ent.isSymbolicLink()) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(abs);
      } else if (ent.isFile()) {
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink()) continue;
        allFiles.push({
          name: ent.name,
          relPath: path.relative(realRepo, abs).replace(/\\/g, '/'),
          projectRelPath: path.relative(projectDir, abs).replace(/\\/g, '/'),
          size: st.size,
          mtime: st.mtime.toISOString()
        });
      }
    }
  }
  walk(projectDir);
  return allFiles;
}

async function getCurrentBranchSafe(repoName, userContext) {
  try {
    const repoDir = gitService.getProjectRepoDir(repoName, userContext);
    return (await gitService.getCurrentBranch(repoDir)) || '';
  } catch (_) {
    return '';
  }
}

function buildStarterSowMarkdown(manifest) {
  const schemas = (manifest.sourceSchemas || []).join(', ') || 'TBD';
  const repos = (manifest.sourceRepos || []).join(', ') || 'None linked yet';
  const sourceDialect = manifest.sourceDialect || 'oracle';
  const targetDialect = manifest.targetDialect || 'postgres';
  return `---
status: draft
phase: requirements
slug: ${manifest.slug}
project_type: ${manifest.projectType}
source_db: ${manifest.sourceDb || ''}
source_dialect: ${sourceDialect}
target_db: ${manifest.targetDb || ''}
target_dialect: ${targetDialect}
---

# ${manifest.title} — Requirements Specification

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
*Draft created on branch \`${manifest.programBranch || 'current'}\`. Run **Discovery & Draft Requirements** with the Migration & Project Agent or edit this document directly.*

- **Project Type**: \`${manifest.projectType}\`
- **Source Database**: \`${manifest.sourceDb || 'TBD'}\` (Schemas: \`${schemas}\`, Dialect: \`${sourceDialect}\`)
- **Target Database / Platform**: \`${manifest.targetDb || targetDialect}\` (Dialect: \`${targetDialect}\`)
- **Target Architecture**: ${manifest.targetStack || 'TBD'}
- **Linked Legacy Repositories**: ${repos}

### Solution
*(High-level description of the solution and Statement of Work scope boundaries.)*

| Area / Component | In Scope | Out of Scope | Notes |
| :--- | :---: | :---: | :--- |
| Database Schema & Objects | Yes | | |
| Data Migration & Reconciliation | Yes | | |
| Legacy Application Rewrite / Refactor | TBD | | |

### Business Need
*(Justify the project: business objectives, risk reduction, and operational value.)*

### Bug Reference
*(List high-level tracking bugs, issues, or ticket references.)*

---

## Requirements

### Functional Requirements

#### 1. Customer Requirement
*(Core customer and stakeholder requirements.)*

#### 2. Use Cases
*(Numbered step-by-step use cases covering primary actor and system workflows.)*

#### 3. Functionality and Feature Description

##### Current behavior
*(Populated from deterministic DB assessment, linked codebase inventory, and optional README / table comment enrichment.)*

##### New functionality
*(Describe new target capabilities, rules, and workflows in detail.)*

##### New concepts
*(Define new domain entities, terms, or architectural concepts introduced by this project.)*

##### User Interface
*(Summarize functional UI changes, screens, reports, and role-based access rules.)*

#### 4. Preconditions and Assumptions
- Pending discovery review.

#### 5. Limitations
*(Document explicit out-of-scope boundaries and known constraints.)*

#### 6. Dependencies and Impact Analysis
*(Document upstream/downstream dependencies, linked repositories, and cross-system impact.)*

#### 7. Known issues
*(Track open questions, risks, and known defects.)*

### User Interface Requirements
*(Screen behaviors, navigation changes, usability enhancements, and report specifications.)*

### Performance Requirements
- **Downtime Tolerance / Cutover Window**: ${manifest.downtimeNotes || 'TBD'}
- **RPO / RTO Targets**: TBD
- **Data Volume Highlights**: *(Populated during Discovery)*

---

## Design
*(Technical Design Documents generated under \`./02-designs/\` will be summarized and referenced in the subsections below.)*

### Data Model

#### Schema Changes
*(Summarize target schema changes and reference relevant TDDs in \`./02-designs/\`.)*

#### Seed Data
*(Document default lookup/reference data and seed rules, referencing relevant TDDs.)*

#### Data Upgrade
*(Summarize historical data migration, backfills, and cutover strategy, referencing \`./02-designs/data-migration-plan.md\`.)*

### Code

#### APIs
*(Summarize database/service APIs and contracts, referencing relevant TDDs in \`./02-designs/\`.)*

#### Non-API Code Changes
*(Summarize ETL scripts, batch jobs, and application refactoring, referencing \`./02-designs/implementation-plan.md\` and TDDs.)*

### User Interface
*(Summarize UI screen/report designs and permissions, referencing relevant TDDs.)*

---

## Test Plans
*(Functional acceptance tests, data reconciliation checks, performance benchmarks, and regression test plans.)*

- **Approval Status**: Draft (approve via Workbench **Approve Requirements** button or Git PR merge to unlock Technical Design).
`;
}

function buildStarterInstallGuideMarkdown(manifest) {
  const sourceDialect = (manifest.sourceDialect || 'oracle').toLowerCase();
  const targetDialect = (manifest.targetDialect || 'postgres').toLowerCase();
  const targetStack = manifest.targetStack || 'TBD';
  const conceptRows = (sourceDialect === 'oracle' && (targetDialect === 'postgres' || targetDialect === 'postgresql'))
    ? `| Oracle Instance / CDB + PDB | PostgreSQL Cluster + Database | A single PostgreSQL server (cluster) hosts multiple isolated databases. |
| Oracle User / Schema (1:1) | Role (Login) + Schema (Namespace) | Roles and schemas are separate; use a dedicated owner role for DDL and a least-privilege app role for runtime. |
| \`sqlplus\` / \`sqlcl\` | \`psql\` | Interactive CLI client; meta-commands begin with \`\\\` (\`\\dt\`, \`\\dn\`, \`\\du\`, \`\\q\`). |
| \`tnsnames.ora\` / EZCONNECT | Connection URI | Format: \`postgresql://<user>:<password>@<host>:5432/<database>?sslmode=require\`. |
| \`expdp\` / \`impdp\` (Data Pump) | \`pg_dump\` / \`pg_restore\` | Logical backup and restore utilities (\`-Fc\` custom format supports parallel restore). |
| \`init.ora\` / \`sqlnet.ora\` | \`postgresql.conf\` + \`pg_hba.conf\` | Server parameters live in \`postgresql.conf\`; client access & auth rules live in \`pg_hba.conf\`. |`
    : `| Legacy Database / Runtime (${sourceDialect}) | Target Platform (${targetDialect} / ${targetStack}) | Document key operational differences for first-time operators. |`;

  return `---
status: draft
phase: setup
slug: ${manifest.slug}
project_type: ${manifest.projectType}
source_dialect: ${sourceDialect}
target_dialect: ${targetDialect}
---

# ${manifest.title} — Environment Setup & Installation Guide

## 1. Overview & Audience
This guide explains how to create, configure, deploy, and verify the runtime environment for **${manifest.title}**.
It is written for technical users (such as Oracle DBAs or legacy systems administrators) who may be working with the target deployment stack (\`${targetDialect}\` / ${targetStack}) for the first time.

- [Requirements Specification](./01-requirements-sow.md)

### Legacy to Target Concept Quick Reference

| Familiar Legacy Concept | Target Environment Equivalent | Key Operational Difference |
| :--- | :--- | :--- |
${conceptRows}

---

## 2. Prerequisites & Required Software
*(Updated automatically during Technical Design and Implementation as runtimes, extensions, and packages are added.)*

| Component | Minimum / Target Version | Purpose | Verify Command |
| :--- | :--- | :--- | :--- |
| Target Database (\`${targetDialect}\`) | TBD | Primary data store | \`psql --version\` |
| Application Runtime | TBD | Runs application / API services | TBD |

---

## 3. Target Database Setup & Configuration
*(Step-by-step instance provisioning, role/schema creation, extensions, configuration files, and connectivity checks.)*

---

## 4. Application & Service Configuration
*(Environment variables table — using placeholders, never real credentials — plus dependency install and build commands.)*

---

## 5. Schema Deployment & Data Migration
*(Ordered DDL migration, seed data, ETL load, and validation/reconciliation commands. See \`./02-designs/data-migration-plan.md\` once authored.)*

---

## 6. Running & Operating the Application
*(How to start, stop, monitor logs, and run health checks in local and production environments.)*

---

## 7. Verification & Smoke Tests
*(Copy-paste commands to verify DB connectivity, schema integrity, API health, and automated tests.)*

---

## 8. Day-2 Operations, Backups & Troubleshooting
*(Backup/restore commands, session/lock inspection queries, and common first-time pitfalls.)*

---

## 9. Maintenance History

| Date / Phase | Work Package / Change | Summary of Environment Updates |
| :--- | :--- | :--- |
| Initial Setup | Project Created | Generated initial Environment Setup & Installation Guide template. |
`;
}

async function listPrograms(userContext = null) {
  const repoListing = await gitService.listLocalRepositories(userContext);
  const repos = Array.isArray(repoListing) ? repoListing : (repoListing?.repositories || []);
  const programs = [];

  for (const repoInfo of repos) {
    const repoName = typeof repoInfo === 'string' ? repoInfo : (repoInfo.folderName || repoInfo.name);
    if (!repoName) continue;
    let repoDir;
    try {
      repoDir = gitService.getProjectRepoDir(repoName, userContext);
    } catch (_) {
      continue;
    }

    const branch = await getCurrentBranchSafe(repoName, userContext);
    const realRepo = fs.realpathSync(repoDir);
    for (const segments of [PROJECTS_ROOT_SEGMENTS, LEGACY_PROJECTS_ROOT_SEGMENTS]) {
      const rootDir = path.join(realRepo, ...segments);
      if (!fs.existsSync(rootDir)) continue;
      try {
        gitService.assertNoSymlinkComponents(realRepo, rootDir);
      } catch (_) {
        continue;
      }
      if (!fs.lstatSync(rootDir).isDirectory()) continue;
      for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const projDir = path.join(rootDir, entry.name);
        const manifestFile = path.join(projDir, 'program.json');
        if (!fs.existsSync(manifestFile)) continue;
        try {
          assertSafeRepoFile(realRepo, manifestFile);
        } catch (_) {
          continue;
        }
        const manifest = readJsonSafe(manifestFile);
        if (!manifest) continue;
        const expectedBranch = manifest.programBranch || '';
        programs.push({
          programRepo: repoName,
          slug: manifest.slug || entry.name,
          title: manifest.title || entry.name,
          projectType: manifest.projectType || 'modernization',
          sourceDb: manifest.sourceDb || '',
          sourceSchemas: manifest.sourceSchemas || [],
          targetDb: manifest.targetDb || '',
          sourceDialect: manifest.sourceDialect || 'oracle',
          targetDialect: manifest.targetDialect || 'postgres',
          sourceRepos: manifest.sourceRepos || [],
          programBranch: expectedBranch,
          checkedOutBranch: branch,
          branchMismatch: Boolean(expectedBranch && branch && expectedBranch !== branch),
          phase: manifest.phase || 'requirements',
          gates: manifest.gates || {},
          workPackageCount: Array.isArray(manifest.workPackages) ? manifest.workPackages.length : 0,
          updatedAt: manifest.updatedAt || manifest.createdAt || null
        });
      }
    }
  }

  programs.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return { programs };
}

async function createProgram(payload, userContext = null) {
  const {
    programRepo,
    title,
    slug: rawSlug,
    projectType = 'modernization',
    sourceDb = '',
    sourceSchemas = [],
    targetDb = '',
    sourceDialect = 'oracle',
    targetDialect = 'postgres',
    sourceRepos = [],
    programBranch = '',
    createBranch = false,
    targetStack = '',
    downtimeNotes = ''
  } = payload || {};

  if (!programRepo || !title) {
    throw new Error('programRepo and title are required');
  }
  const cleanType = VALID_PROJECT_TYPES.includes(projectType) ? projectType : 'modernization';
  const slug = sanitizeSlug(rawSlug || title);
  const repoDir = gitService.getProjectRepoDir(programRepo, userContext);
  if (!fs.existsSync(repoDir)) {
    throw new Error(`Repository '${programRepo}' does not exist`);
  }

  // Optionally create or switch to the requested project branch first
  let activeBranch = await getCurrentBranchSafe(programRepo, userContext);
  const desiredBranch = (programBranch || '').trim() || activeBranch;
  if (desiredBranch && desiredBranch !== activeBranch && createBranch) {
    const branchesRes = await gitService.getRepoBranches(programRepo, userContext);
    const exists = (branchesRes?.branches || []).includes(desiredBranch);
    await gitService.switchBranch(programRepo, desiredBranch, !exists, userContext);
    activeBranch = desiredBranch;
  }

  const lockPath = gitService.getRepoLockPath(repoDir, `program-${slug}`);
  await gitService.withFileLock(lockPath, async () => {
    const { projectDir, relRoot } = resolveProjectRoot(repoDir, slug, true);
    const manifestPath = assertSafeRepoFile(repoDir, path.join(projectDir, 'program.json'));
    if (fs.existsSync(manifestPath)) {
      const err = new Error(`Project '${slug}' already exists in '${programRepo}'`);
      err.code = 'EEXIST';
      throw err;
    }

    const designsDir = assertSafeRepoFile(repoDir, path.join(projectDir, '02-designs'));
    const artifactsDir = assertSafeRepoFile(repoDir, path.join(projectDir, '03-artifacts'));
    fs.mkdirSync(designsDir, { recursive: true });
    fs.mkdirSync(artifactsDir, { recursive: true });

    const now = new Date().toISOString();
    const normalizedSchemas = (Array.isArray(sourceSchemas) ? sourceSchemas : String(sourceSchemas || '').split(','))
      .map(s => String(s || '').trim().toUpperCase())
      .filter(Boolean);
    const normalizedRepos = (Array.isArray(sourceRepos) ? sourceRepos : [])
      .map(r => String(r || '').trim())
      .filter(Boolean);

    const sowRelPath = `${relRoot}/01-requirements-sow.md`;
    const installGuideRelPath = `${relRoot}/04-install-guide.md`;
    const manifest = {
      version: 1,
      slug,
      title: String(title).trim(),
      projectType: cleanType,
      sourceDb: String(sourceDb || '').trim(),
      sourceSchemas: normalizedSchemas,
      targetDb: String(targetDb || '').trim(),
      sourceDialect: String(sourceDialect || 'oracle').trim().toLowerCase(),
      targetDialect: String(targetDialect || (cleanType === 'cloud-lift-shift' ? 'oracle' : 'postgres')).trim().toLowerCase(),
      sourceRepos: normalizedRepos,
      programRepo,
      programBranch: desiredBranch,
      targetStack: String(targetStack || '').trim(),
      downtimeNotes: String(downtimeNotes || '').trim(),
      phase: 'requirements',
      installGuidePath: installGuideRelPath,
      discovery: {
        readmeStatus: 'not_started',
        commentStatus: 'not_started',
        commentResumeOffset: 0
      },
      gates: {
        requirements: {
          status: 'draft',
          docPath: sowRelPath,
          approvedAt: null,
          approvedBy: null
        },
        design: {
          status: 'locked',
          planPath: `${relRoot}/02-designs/implementation-plan.md`,
          dataMigrationPlanPath: `${relRoot}/02-designs/data-migration-plan.md`,
          docs: [],
          approvedAt: null,
          approvedBy: null
        }
      },
      workPackages: [],
      createdAt: now,
      updatedAt: now
    };

    const sowPath = assertSafeRepoFile(repoDir, path.join(projectDir, '01-requirements-sow.md'));
    const installGuidePath = assertSafeRepoFile(repoDir, path.join(projectDir, '04-install-guide.md'));
    writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    writeFileAtomic(sowPath, buildStarterSowMarkdown(manifest));
    writeFileAtomic(installGuidePath, buildStarterInstallGuideMarkdown(manifest));
  });

  return getProgram(programRepo, slug, userContext);
}

async function getProgram(repoName, slug, userContext = null) {
  const repoDir = gitService.getProjectRepoDir(repoName, userContext);
  if (!repoDir || !fs.existsSync(repoDir)) {
    throw new Error(`Repository '${repoName}' does not exist`);
  }
  const { safeSlug, projectDir, relRoot } = resolveProjectRoot(repoDir, slug, false);
  const manifestPath = assertSafeRepoFile(repoDir, path.join(projectDir, 'program.json'));
  const manifest = readJsonSafe(manifestPath);
  if (!manifest) {
    throw new Error(`Project '${safeSlug}' not found in '${repoName}'`);
  }

  const branch = await getCurrentBranchSafe(repoName, userContext);
  const files = walkProjectFiles(repoDir, projectDir);
  const artifacts = files.filter(f => f.projectRelPath.startsWith('03-artifacts/'));
  const designFiles = files.filter(f => f.projectRelPath.startsWith('02-designs/') && f.name.endsWith('.md'));
  const expectedBranch = manifest.programBranch || '';

  return {
    programRepo: repoName,
    slug: safeSlug,
    relRoot,
    checkedOutBranch: branch,
    branchMismatch: Boolean(expectedBranch && branch && expectedBranch !== branch),
    manifest,
    files,
    artifacts,
    designFiles
  };
}

async function updateProgram(repoName, slug, patch, userContext = null) {
  const repoDir = gitService.getProjectRepoDir(repoName, userContext);
  if (!repoDir || !fs.existsSync(repoDir)) {
    throw new Error(`Repository '${repoName}' does not exist`);
  }
  const { safeSlug, projectDir } = resolveProjectRoot(repoDir, slug, false);
  const manifestPath = assertSafeRepoFile(repoDir, path.join(projectDir, 'program.json'));
  const lockPath = gitService.getRepoLockPath(repoDir, `program-${safeSlug}`);

  await gitService.withFileLock(lockPath, async () => {
    const manifest = readJsonSafe(manifestPath);
    if (!manifest) {
      throw new Error(`Project '${safeSlug}' not found in '${repoName}'`);
    }

    const editableFields = [
      'title', 'projectType', 'sourceDb', 'sourceSchemas', 'targetDb',
      'sourceDialect', 'targetDialect', 'sourceRepos', 'programBranch',
      'targetStack', 'downtimeNotes'
    ];
    for (const field of editableFields) {
      if (patch[field] !== undefined) {
        manifest[field] = patch[field];
      }
    }

    if (patch.discovery && typeof patch.discovery === 'object') {
      manifest.discovery = { ...(manifest.discovery || {}), ...patch.discovery };
    }

    if (Array.isArray(patch.workPackages)) {
      manifest.workPackages = patch.workPackages;
    }

    if (patch.workPackageUpdate && patch.workPackageUpdate.id) {
      const upd = patch.workPackageUpdate;
      manifest.workPackages = (manifest.workPackages || []).map(wp => {
        if (wp.id !== upd.id) return wp;
        const nextStatus = upd.status && VALID_WP_STATUSES.includes(upd.status) ? upd.status : wp.status;
        return {
          ...wp,
          status: nextStatus,
          branch: upd.branch !== undefined ? upd.branch : wp.branch,
          targetRepo: upd.targetRepo !== undefined ? upd.targetRepo : wp.targetRepo
        };
      });
    }

    if (patch.gateAction && patch.gateAction.gate) {
      const { gate, action, approvedBy = null } = patch.gateAction;
      manifest.gates = manifest.gates || {};
      manifest.gates.requirements = manifest.gates.requirements || { status: 'draft' };
      manifest.gates.design = manifest.gates.design || { status: 'locked', docs: [] };

      const now = new Date().toISOString();
      const gitMode = (process.env.GIT_MODE || 'local').toLowerCase();
      const actor = gitMode === 'server'
        ? (userContext?.username || 'user')
        : (approvedBy || userContext?.username || 'user');

      if (gate === 'requirements') {
        const reqDocTarget = manifest.gates.requirements.docPath || path.join(projectDir, '01-requirements-sow.md');
        if (action === 'approve') {
          syncMarkdownFrontmatterStatus(repoDir, reqDocTarget, 'approved');
          manifest.gates.requirements.status = 'approved';
          manifest.gates.requirements.approvedAt = now;
          manifest.gates.requirements.approvedBy = actor;
          if (manifest.gates.design.status === 'locked') {
            manifest.gates.design.status = 'draft';
          }
          if (manifest.phase === 'requirements') {
            manifest.phase = 'design';
          }
        } else if (action === 'reopen') {
          syncMarkdownFrontmatterStatus(repoDir, reqDocTarget, 'draft');
          manifest.gates.requirements.status = 'draft';
          manifest.gates.requirements.approvedAt = null;
          manifest.gates.requirements.approvedBy = null;
          manifest.phase = 'requirements';
        }
      } else if (gate === 'design') {
        const planTarget = manifest.gates.design.planPath || path.join(projectDir, '02-designs', 'implementation-plan.md');
        if (action === 'approve') {
          if (manifest.gates.requirements.status !== 'approved') {
            throw new Error('Approve Requirements / SOW before approving Technical Design.');
          }
          syncMarkdownFrontmatterStatus(repoDir, planTarget, 'approved');
          manifest.gates.design.status = 'approved';
          manifest.gates.design.approvedAt = now;
          manifest.gates.design.approvedBy = actor;
          manifest.phase = 'implementation';
        } else if (action === 'reopen') {
          syncMarkdownFrontmatterStatus(repoDir, planTarget, 'draft');
          manifest.gates.design.status = 'draft';
          manifest.gates.design.approvedAt = null;
          manifest.gates.design.approvedBy = null;
          manifest.phase = 'design';
        }
      }
    }

    manifest.updatedAt = new Date().toISOString();
    writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  });

  return getProgram(repoName, safeSlug, userContext);
}

async function deleteProgram(repoName, slug, userContext = null) {
  const repoDir = gitService.getProjectRepoDir(repoName, userContext);
  if (!repoDir || !fs.existsSync(repoDir)) {
    throw new Error(`Repository '${repoName}' does not exist`);
  }
  const { safeSlug, projectDir } = resolveProjectRoot(repoDir, slug, false);
  const lockPath = gitService.getRepoLockPath(repoDir, `program-${safeSlug}`);
  return gitService.withFileLock(lockPath, async () => {
    if (!fs.existsSync(projectDir)) {
      throw new Error(`Project '${safeSlug}' not found in '${repoName}'`);
    }
    const realRepo = fs.realpathSync(repoDir);
    gitService.assertNoSymlinkComponents(realRepo, projectDir);
    if (fs.lstatSync(projectDir).isSymbolicLink()) {
      throw new Error('Invalid project directory path: refusing to delete symbolic link');
    }
    const realProjectDir = fs.realpathSync(projectDir);
    if (!realProjectDir.startsWith(realRepo + path.sep)) {
      throw new Error('Invalid project directory path: resolves outside repository root');
    }
    fs.rmSync(realProjectDir, { recursive: true, force: true });
    return { deleted: true, programRepo: repoName, slug: safeSlug };
  });
}

async function checkoutProjectBranch(repoName, slug, userContext = null) {
  const program = await getProgram(repoName, slug, userContext);
  const branch = program.manifest.programBranch;
  if (!branch) {
    throw new Error('Project has no configured programBranch');
  }
  const branchesRes = await gitService.getRepoBranches(repoName, userContext);
  const exists = (branchesRes?.branches || []).includes(branch);
  await gitService.switchBranch(repoName, branch, !exists, userContext);
  return getProgram(repoName, slug, userContext);
}

async function checkoutWorkPackageBranch(repoName, slug, wpId, userContext = null) {
  const program = await getProgram(repoName, slug, userContext);
  const wp = (program.manifest.workPackages || []).find(w => w.id === wpId);
  if (!wp) {
    throw new Error(`Work package '${wpId}' not found`);
  }
  const targetRepo = wp.targetRepo || repoName;
  const branch = wp.branch || `feat/${wp.id}`;
  const branchesRes = await gitService.getRepoBranches(targetRepo, userContext);
  const exists = (branchesRes?.branches || []).includes(branch);
  await gitService.switchBranch(targetRepo, branch, !exists, userContext);
  return {
    workPackageId: wp.id,
    targetRepo,
    branch,
    created: !exists
  };
}

// ---------------------------------------------------------------------------
// Database Schema & Table Metadata Collectors for Deterministic Python Engine
// ---------------------------------------------------------------------------

const MAX_TOTAL_SOURCE_BYTES = 20 * 1024 * 1024;

async function runOptionalQuery(label, promise, fallback, warnings) {
  try {
    return await promise;
  } catch (err) {
    warnings.push(`${label}: ${err?.message || String(err)}`);
    return fallback;
  }
}

async function collectSchemaMigrationMetadata(db, owner) {
  const ep = getEndpointRecord(db);
  const poolAlias = ep.poolAlias;
  const upperOwner = String(owner || '').trim().toUpperCase();
  const warnings = [];

  if (ep.dbType !== 'oracle') {
    // PostgreSQL / generic lightweight metadata fallback (let core queries propagate errors)
    const lowerOwner = String(owner || '').trim().toLowerCase();
    const [tables, columns] = await Promise.all([
      dbService.simpleExecute(
        poolAlias,
        `SELECT table_name AS "OBJECT_NAME", table_type AS "OBJECT_TYPE"
         FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name`,
        [lowerOwner]
      ),
      dbService.simpleExecute(
        poolAlias,
        `SELECT table_name AS "TABLE_NAME", column_name AS "COLUMN_NAME", data_type AS "DATA_TYPE",
                character_maximum_length AS "DATA_LENGTH", numeric_precision AS "DATA_PRECISION",
                numeric_scale AS "DATA_SCALE", is_nullable AS "NULLABLE", column_default AS "DATA_DEFAULT"
         FROM information_schema.columns WHERE table_schema = $1 ORDER BY table_name, ordinal_position`,
        [lowerOwner]
      )
    ]);
    return {
      db,
      owner,
      dbType: ep.dbType,
      objects: tables || [],
      columns: columns || [],
      invalid_objects: [],
      db_links: [],
      table_volumes: [],
      sources: [],
      missing_comments_count: 0,
      warnings
    };
  }

  const ownerBind = { owner: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: upperOwner } };

  // Batch queries (<= 3 concurrent) to stay within default Oracle poolMax: 4.
  // Core queries propagate DB/auth errors instead of silently returning empty schemas.
  const [objects, columns] = await Promise.all([
    dbService.simpleExecute(
      poolAlias,
      `SELECT object_name AS "OBJECT_NAME", object_type AS "OBJECT_TYPE", status AS "STATUS"
       FROM dba_objects
       WHERE owner = :owner
         AND object_name NOT LIKE 'BIN$%'
         AND object_type NOT IN ('TABLE PARTITION', 'INDEX PARTITION', 'LOB', 'LOB PARTITION')
       ORDER BY object_type, object_name`,
      ownerBind
    ),
    dbService.simpleExecute(
      poolAlias,
      `SELECT table_name AS "TABLE_NAME", column_name AS "COLUMN_NAME", data_type AS "DATA_TYPE",
              data_length AS "DATA_LENGTH", data_precision AS "DATA_PRECISION", data_scale AS "DATA_SCALE",
              nullable AS "NULLABLE"
       FROM dba_tab_columns
       WHERE owner = :owner
       ORDER BY table_name, column_id`,
      ownerBind
    )
  ]);

  const [invalidObjects, dbLinks, tableRows] = await Promise.all([
    runOptionalQuery(
      'dba_objects(invalid)',
      dbService.simpleExecute(
        poolAlias,
        `SELECT object_type AS "OBJECT_TYPE", object_name AS "OBJECT_NAME"
         FROM dba_objects
         WHERE owner = :owner AND status != 'VALID'
         ORDER BY object_type, object_name`,
        ownerBind
      ),
      [],
      warnings
    ),
    runOptionalQuery(
      'dba_db_links',
      dbService.simpleExecute(
        poolAlias,
        `SELECT db_link AS "DB_LINK", host AS "HOST"
         FROM dba_db_links
         WHERE owner IN (:owner, 'PUBLIC')`,
        ownerBind
      ),
      [],
      warnings
    ),
    runOptionalQuery(
      'dba_tables',
      dbService.simpleExecute(
        poolAlias,
        `SELECT table_name AS "TABLE_NAME", NVL(num_rows, 0) AS "NUM_ROWS"
         FROM dba_tables
         WHERE owner = :owner
         ORDER BY NVL(num_rows, 0) DESC`,
        ownerBind
      ),
      [],
      warnings
    )
  ]);

  const [segmentSizes, sourceRows, viewRows] = await Promise.all([
    runOptionalQuery(
      'dba_segments',
      dbService.simpleExecute(
        poolAlias,
        `SELECT segment_name AS "TABLE_NAME", SUM(NVL(bytes, 0)) AS "SIZE_BYTES"
         FROM dba_segments
         WHERE owner = :owner AND segment_type LIKE 'TABLE%'
         GROUP BY segment_name`,
        ownerBind
      ),
      [],
      warnings
    ),
    runOptionalQuery(
      'dba_source',
      dbService.simpleExecute(
        poolAlias,
        `SELECT name AS "OBJECT_NAME", type AS "OBJECT_TYPE", line AS "LINE", text AS "TEXT"
         FROM dba_source
         WHERE owner = :owner
           AND line <= 4000
           AND type IN ('PACKAGE', 'PACKAGE BODY', 'PROCEDURE', 'FUNCTION', 'TRIGGER', 'TYPE', 'TYPE BODY')
         ORDER BY name, type, line`,
        ownerBind
      ),
      [],
      warnings
    ),
    runOptionalQuery(
      'dba_views',
      dbService.simpleExecute(
        poolAlias,
        `SELECT view_name AS "VIEW_NAME", text AS "TEXT"
         FROM dba_views
         WHERE owner = :owner
         ORDER BY view_name`,
        ownerBind
      ),
      [],
      warnings
    )
  ]);

  const missingComments = await runOptionalQuery(
    'dba_tab_comments',
    dbService.simpleExecute(
      poolAlias,
      `SELECT COUNT(*) AS "CNT"
       FROM dba_tab_comments
       WHERE owner = :owner AND comments IS NULL AND table_name NOT LIKE 'BIN$%'`,
      ownerBind
    ),
    [{ CNT: 0 }],
    warnings
  );

  // Merge table row counts & segment sizes
  const sizeByTable = new Map();
  for (const s of segmentSizes || []) {
    sizeByTable.set(s.TABLE_NAME, Number(s.SIZE_BYTES || 0));
  }
  const tableVolumes = (tableRows || []).map(r => ({
    TABLE_NAME: r.TABLE_NAME,
    NUM_ROWS: Number(r.NUM_ROWS || 0),
    SIZE_BYTES: sizeByTable.get(r.TABLE_NAME) || 0
  }));

  // Group DBA_SOURCE lines per (OBJECT_NAME, OBJECT_TYPE) with a total memory cap
  const sourceMap = new Map();
  let totalSourceBytes = 0;
  let sourcesTruncated = false;
  for (const row of sourceRows || []) {
    const key = `${row.OBJECT_TYPE}::${row.OBJECT_NAME}`;
    if (!sourceMap.has(key)) {
      sourceMap.set(key, { name: row.OBJECT_NAME, type: row.OBJECT_TYPE, lines: [] });
    }
    const bucket = sourceMap.get(key);
    const lineText = row.TEXT || '';
    if (bucket.lines.length < 4000) {
      if (totalSourceBytes + lineText.length > MAX_TOTAL_SOURCE_BYTES) {
        sourcesTruncated = true;
        break;
      }
      totalSourceBytes += lineText.length;
      bucket.lines.push(lineText);
    }
  }
  const sources = Array.from(sourceMap.values()).map(b => ({
    name: b.name,
    type: b.type,
    text: b.lines.join('')
  }));

  for (const v of viewRows || []) {
    const viewText = v.TEXT || '';
    if (totalSourceBytes + viewText.length > MAX_TOTAL_SOURCE_BYTES) {
      sourcesTruncated = true;
      break;
    }
    totalSourceBytes += viewText.length;
    sources.push({
      name: v.VIEW_NAME,
      type: 'VIEW',
      text: viewText
    });
  }
  if (sourcesTruncated) {
    warnings.push(`Source text truncated at ${MAX_TOTAL_SOURCE_BYTES} bytes to protect server memory.`);
  }

  return {
    db,
    owner: upperOwner,
    dbType: 'oracle',
    objects: objects || [],
    columns: columns || [],
    invalid_objects: invalidObjects || [],
    db_links: dbLinks || [],
    table_volumes: tableVolumes,
    sources,
    missing_comments_count: Number(missingComments?.[0]?.CNT || 0),
    warnings
  };
}

/**
 * Lightweight aggregate summary used by the MCP getSchemaMigrationMetadata tool so it
 * does not materialize full dba_source / dba_views bodies in Node.js memory just to count them.
 */
async function collectSchemaMigrationSummary(db, owner) {
  const ep = getEndpointRecord(db);
  const poolAlias = ep.poolAlias;
  const warnings = [];

  if (ep.dbType !== 'oracle') {
    const lowerOwner = String(owner || '').trim().toLowerCase();
    const [objCountRows, colCountRows] = await Promise.all([
      dbService.simpleExecute(
        poolAlias,
        `SELECT COUNT(*)::int AS "CNT" FROM information_schema.tables WHERE table_schema = $1`,
        [lowerOwner]
      ),
      dbService.simpleExecute(
        poolAlias,
        `SELECT COUNT(*)::int AS "CNT" FROM information_schema.columns WHERE table_schema = $1`,
        [lowerOwner]
      )
    ]);
    return {
      db,
      owner,
      dbType: ep.dbType,
      objectCount: Number(objCountRows?.[0]?.CNT || 0),
      columnCount: Number(colCountRows?.[0]?.CNT || 0),
      sourceUnitCount: 0,
      invalidObjectCount: 0,
      dbLinkCount: 0,
      missingCommentsCount: 0,
      topTableVolumes: [],
      warnings
    };
  }

  const upperOwner = String(owner || '').trim().toUpperCase();
  const ownerBind = { owner: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: upperOwner } };

  const [objRows, colRows] = await Promise.all([
    dbService.simpleExecute(
      poolAlias,
      `SELECT COUNT(*) AS "TOTAL",
              SUM(CASE WHEN status != 'VALID' THEN 1 ELSE 0 END) AS "INVALID",
              SUM(CASE WHEN object_type IN ('PACKAGE', 'PACKAGE BODY', 'PROCEDURE', 'FUNCTION', 'TRIGGER', 'TYPE', 'TYPE BODY', 'VIEW') THEN 1 ELSE 0 END) AS "SOURCE_UNITS"
       FROM dba_objects
       WHERE owner = :owner
         AND object_name NOT LIKE 'BIN$%'
         AND object_type NOT IN ('TABLE PARTITION', 'INDEX PARTITION', 'LOB', 'LOB PARTITION')`,
      ownerBind
    ),
    dbService.simpleExecute(
      poolAlias,
      `SELECT COUNT(*) AS "CNT" FROM dba_tab_columns WHERE owner = :owner`,
      ownerBind
    )
  ]);

  const [dbLinkRows, missingComments, topTables, segmentSizes] = await Promise.all([
    runOptionalQuery(
      'dba_db_links',
      dbService.simpleExecute(
        poolAlias,
        `SELECT COUNT(*) AS "CNT" FROM dba_db_links WHERE owner IN (:owner, 'PUBLIC')`,
        ownerBind
      ),
      [{ CNT: 0 }],
      warnings
    ),
    runOptionalQuery(
      'dba_tab_comments',
      dbService.simpleExecute(
        poolAlias,
        `SELECT COUNT(*) AS "CNT"
         FROM dba_tab_comments
         WHERE owner = :owner AND comments IS NULL AND table_name NOT LIKE 'BIN$%'`,
        ownerBind
      ),
      [{ CNT: 0 }],
      warnings
    ),
    runOptionalQuery(
      'dba_tables',
      dbService.simpleExecute(
        poolAlias,
        `SELECT table_name AS "TABLE_NAME", NVL(num_rows, 0) AS "NUM_ROWS"
         FROM (
           SELECT table_name, num_rows FROM dba_tables WHERE owner = :owner ORDER BY NVL(num_rows, 0) DESC
         )
         WHERE ROWNUM <= 20`,
        ownerBind
      ),
      [],
      warnings
    ),
    runOptionalQuery(
      'dba_segments',
      dbService.simpleExecute(
        poolAlias,
        `SELECT segment_name AS "TABLE_NAME", SUM(NVL(bytes, 0)) AS "SIZE_BYTES"
         FROM dba_segments
         WHERE owner = :owner AND segment_type LIKE 'TABLE%'
         GROUP BY segment_name`,
        ownerBind
      ),
      [],
      warnings
    )
  ]);

  const sizeByTable = new Map();
  for (const s of segmentSizes || []) {
    sizeByTable.set(s.TABLE_NAME, Number(s.SIZE_BYTES || 0));
  }
  const topTableVolumes = (topTables || []).map(r => ({
    TABLE_NAME: r.TABLE_NAME,
    NUM_ROWS: Number(r.NUM_ROWS || 0),
    SIZE_BYTES: sizeByTable.get(r.TABLE_NAME) || 0
  }));

  return {
    db,
    owner: upperOwner,
    dbType: 'oracle',
    objectCount: Number(objRows?.[0]?.TOTAL || 0),
    columnCount: Number(colRows?.[0]?.CNT || 0),
    sourceUnitCount: Number(objRows?.[0]?.SOURCE_UNITS || 0),
    invalidObjectCount: Number(objRows?.[0]?.INVALID || 0),
    dbLinkCount: Number(dbLinkRows?.[0]?.CNT || 0),
    missingCommentsCount: Number(missingComments?.[0]?.CNT || 0),
    topTableVolumes,
    warnings
  };
}

function normalizeTableMetadataRows(constraintRows, indexRows) {
  const conMap = new Map();
  for (const row of constraintRows || []) {
    if (!conMap.has(row.CONSTRAINT_NAME)) {
      conMap.set(row.CONSTRAINT_NAME, {
        CONSTRAINT_NAME: row.CONSTRAINT_NAME,
        CONSTRAINT_TYPE: row.CONSTRAINT_TYPE,
        search_condition: row.SEARCH_CONDITION || null,
        delete_rule: row.DELETE_RULE || null,
        ref_owner: row.REF_OWNER || null,
        ref_table: row.REF_TABLE || null,
        columns: [],
        ref_columns: []
      });
    }
    const entry = conMap.get(row.CONSTRAINT_NAME);
    if (row.COLUMN_NAME) {
      entry.columns.push(row.COLUMN_NAME);
    }
    if (row.REF_COLUMN_NAME) {
      entry.ref_columns.push(row.REF_COLUMN_NAME);
    }
  }

  const idxMap = new Map();
  for (const row of indexRows || []) {
    if (!idxMap.has(row.INDEX_NAME)) {
      idxMap.set(row.INDEX_NAME, {
        INDEX_NAME: row.INDEX_NAME,
        UNIQUENESS: row.UNIQUENESS,
        columns: []
      });
    }
    if (row.COLUMN_NAME) {
      idxMap.get(row.INDEX_NAME).columns.push(row.COLUMN_NAME);
    }
  }

  return {
    constraints: Array.from(conMap.values()),
    indexes: Array.from(idxMap.values())
  };
}

async function collectTableMigrationMetadata(db, owner, tableName) {
  const ep = getEndpointRecord(db);
  const poolAlias = ep.poolAlias;
  const warnings = [];

  if (ep.dbType !== 'oracle') {
    const lowerOwner = String(owner || '').trim().toLowerCase();
    const lowerTable = String(tableName || '').trim().toLowerCase();
    const pgBinds = [lowerOwner, lowerTable];

    const columns = await dbService.simpleExecute(
      poolAlias,
      `SELECT c.column_name AS "COLUMN_NAME",
              c.data_type AS "DATA_TYPE",
              c.character_maximum_length AS "DATA_LENGTH",
              c.numeric_precision AS "DATA_PRECISION",
              c.numeric_scale AS "DATA_SCALE",
              CASE WHEN c.is_nullable = 'YES' THEN 'Y' ELSE 'N' END AS "NULLABLE",
              c.column_default AS "DATA_DEFAULT",
              pg_catalog.col_description(cls.oid, c.ordinal_position::int) AS "COMMENTS"
       FROM information_schema.columns c
       LEFT JOIN pg_catalog.pg_namespace ns ON ns.nspname = c.table_schema
       LEFT JOIN pg_catalog.pg_class cls ON cls.relnamespace = ns.oid AND cls.relname = c.table_name
       WHERE c.table_schema = $1 AND c.table_name = $2
       ORDER BY c.ordinal_position`,
      pgBinds
    );

    const [tableComments, constraintRows, indexRows] = await Promise.all([
      runOptionalQuery(
        'pg_class(comments)',
        dbService.simpleExecute(
          poolAlias,
          `SELECT pg_catalog.obj_description(cls.oid, 'pg_class') AS "COMMENTS"
           FROM pg_catalog.pg_class cls
           JOIN pg_catalog.pg_namespace ns ON ns.oid = cls.relnamespace
           WHERE ns.nspname = $1 AND cls.relname = $2`,
          pgBinds
        ),
        [],
        warnings
      ),
      runOptionalQuery(
        'pg_constraint',
        dbService.simpleExecute(
          poolAlias,
          `SELECT con.conname AS "CONSTRAINT_NAME",
                  CASE con.contype
                    WHEN 'p' THEN 'P'
                    WHEN 'u' THEN 'U'
                    WHEN 'f' THEN 'R'
                    WHEN 'c' THEN 'C'
                    ELSE UPPER(con.contype::text)
                  END AS "CONSTRAINT_TYPE",
                  pg_catalog.pg_get_constraintdef(con.oid) AS "SEARCH_CONDITION",
                  CASE con.confdeltype
                    WHEN 'c' THEN 'CASCADE'
                    WHEN 'n' THEN 'SET NULL'
                    WHEN 'd' THEN 'SET DEFAULT'
                    WHEN 'r' THEN 'RESTRICT'
                    ELSE 'NO ACTION'
                  END AS "DELETE_RULE",
                  att.attname AS "COLUMN_NAME",
                  u.ord AS "POSITION",
                  refns.nspname AS "REF_OWNER",
                  refcls.relname AS "REF_TABLE",
                  refatt.attname AS "REF_COLUMN_NAME"
           FROM pg_catalog.pg_constraint con
           JOIN pg_catalog.pg_class cls ON cls.oid = con.conrelid
           JOIN pg_catalog.pg_namespace ns ON ns.oid = cls.relnamespace
           LEFT JOIN pg_catalog.pg_class refcls ON refcls.oid = con.confrelid
           LEFT JOIN pg_catalog.pg_namespace refns ON refns.oid = refcls.relnamespace
           LEFT JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord) ON true
           LEFT JOIN pg_catalog.pg_attribute att ON att.attrelid = cls.oid AND att.attnum = u.attnum
           LEFT JOIN pg_catalog.pg_attribute refatt ON refatt.attrelid = con.confrelid AND refatt.attnum = con.confkey[u.ord]
           WHERE ns.nspname = $1 AND cls.relname = $2
             AND con.contype IN ('p', 'u', 'f', 'c')
           ORDER BY con.conname, u.ord`,
          pgBinds
        ),
        [],
        warnings
      ),
      runOptionalQuery(
        'pg_index',
        dbService.simpleExecute(
          poolAlias,
          `SELECT idxcls.relname AS "INDEX_NAME",
                  CASE WHEN idx.indisunique THEN 'UNIQUE' ELSE 'NONUNIQUE' END AS "UNIQUENESS",
                  att.attname AS "COLUMN_NAME",
                  u.ord AS "POS"
           FROM pg_catalog.pg_index idx
           JOIN pg_catalog.pg_class tbl ON tbl.oid = idx.indrelid
           JOIN pg_catalog.pg_namespace ns ON ns.oid = tbl.relnamespace
           JOIN pg_catalog.pg_class idxcls ON idxcls.oid = idx.indexrelid
           LEFT JOIN LATERAL unnest(idx.indkey) WITH ORDINALITY AS u(attnum, ord) ON true
           LEFT JOIN pg_catalog.pg_attribute att ON att.attrelid = tbl.oid AND att.attnum = u.attnum
           WHERE ns.nspname = $1 AND tbl.relname = $2
           ORDER BY idxcls.relname, u.ord`,
          pgBinds
        ),
        [],
        warnings
      )
    ]);

    const { constraints, indexes } = normalizeTableMetadataRows(constraintRows, indexRows);
    return {
      db,
      owner: lowerOwner,
      dbType: ep.dbType,
      table_name: lowerTable,
      table_comment: tableComments?.[0]?.COMMENTS || null,
      columns: columns || [],
      constraints,
      indexes,
      warnings
    };
  }

  const upperOwner = String(owner || '').trim().toUpperCase();
  const upperTable = String(tableName || '').trim().toUpperCase();
  const binds = {
    owner: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: upperOwner },
    table_name: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: upperTable }
  };

  const columns = await dbService.simpleExecute(
    poolAlias,
    `SELECT c.column_name AS "COLUMN_NAME", c.data_type AS "DATA_TYPE",
            c.data_length AS "DATA_LENGTH", c.data_precision AS "DATA_PRECISION",
            c.data_scale AS "DATA_SCALE", c.nullable AS "NULLABLE",
            c.data_default AS "DATA_DEFAULT", cm.comments AS "COMMENTS"
     FROM dba_tab_columns c
     LEFT JOIN dba_col_comments cm
       ON cm.owner = c.owner AND cm.table_name = c.table_name AND cm.column_name = c.column_name
     WHERE c.owner = :owner AND c.table_name = :table_name
     ORDER BY c.column_id`,
    binds
  );

  const [tableComments, constraintRows, indexRows] = await Promise.all([
    runOptionalQuery(
      'dba_tab_comments',
      dbService.simpleExecute(
        poolAlias,
        `SELECT comments AS "COMMENTS" FROM dba_tab_comments WHERE owner = :owner AND table_name = :table_name`,
        binds
      ),
      [],
      warnings
    ),
    runOptionalQuery(
      'dba_constraints',
      dbService.simpleExecute(
        poolAlias,
        `SELECT con.constraint_name AS "CONSTRAINT_NAME",
                con.constraint_type AS "CONSTRAINT_TYPE",
                con.search_condition AS "SEARCH_CONDITION",
                con.delete_rule AS "DELETE_RULE",
                cc.column_name AS "COLUMN_NAME",
                cc.position AS "POSITION",
                rcon.owner AS "REF_OWNER",
                rcon.table_name AS "REF_TABLE",
                rcc.column_name AS "REF_COLUMN_NAME"
         FROM dba_constraints con
         LEFT JOIN dba_cons_columns cc
           ON cc.owner = con.owner AND cc.constraint_name = con.constraint_name
         LEFT JOIN dba_constraints rcon
           ON rcon.owner = con.r_owner AND rcon.constraint_name = con.r_constraint_name
         LEFT JOIN dba_cons_columns rcc
           ON rcc.owner = rcon.owner AND rcc.constraint_name = rcon.constraint_name AND rcc.position = cc.position
         WHERE con.owner = :owner AND con.table_name = :table_name
           AND con.constraint_type IN ('P', 'U', 'R', 'C')
         ORDER BY con.constraint_name, cc.position`,
        binds
      ),
      [],
      warnings
    ),
    runOptionalQuery(
      'dba_indexes',
      dbService.simpleExecute(
        poolAlias,
        `SELECT i.index_name AS "INDEX_NAME", i.uniqueness AS "UNIQUENESS", ic.column_name AS "COLUMN_NAME", ic.column_position AS "POS"
         FROM dba_indexes i
         JOIN dba_ind_columns ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name
         WHERE i.table_owner = :owner AND i.table_name = :table_name
         ORDER BY i.index_name, ic.column_position`,
        binds
      ),
      [],
      warnings
    )
  ]);

  const { constraints, indexes } = normalizeTableMetadataRows(constraintRows, indexRows);

  return {
    db,
    owner: upperOwner,
    dbType: 'oracle',
    table_name: upperTable,
    table_comment: tableComments?.[0]?.COMMENTS || null,
    columns: columns || [],
    constraints,
    indexes,
    warnings
  };
}

module.exports = {
  sanitizeSlug,
  listPrograms,
  createProgram,
  getProgram,
  updateProgram,
  deleteProgram,
  checkoutProjectBranch,
  checkoutWorkPackageBranch,
  collectSchemaMigrationMetadata,
  collectSchemaMigrationSummary,
  collectTableMigrationMetadata
};
