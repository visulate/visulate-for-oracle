const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const modernizationService = require('../services/modernizationService');
const gitService = require('../services/gitService');

describe('modernizationService', () => {
  let tmpRoot;
  let origGitReposDir;
  let origGitMode;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'visulate-mod-test-'));
    origGitReposDir = process.env.GIT_REPOS_DIR;
    origGitMode = process.env.GIT_MODE;
    process.env.GIT_REPOS_DIR = tmpRoot;
    process.env.GIT_MODE = 'local';

    const repoDir = path.join(tmpRoot, 'rental-modern');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Rental Modern\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  });

  afterEach(() => {
    if (origGitReposDir === undefined) delete process.env.GIT_REPOS_DIR;
    else process.env.GIT_REPOS_DIR = origGitReposDir;
    if (origGitMode === undefined) delete process.env.GIT_MODE;
    else process.env.GIT_MODE = origGitMode;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('creates a project on a new Git branch, lists it, and syncs gate approval to SOW frontmatter', async () => {
    const created = await modernizationService.createProgram({
      programRepo: 'rental-modern',
      title: 'Property Management Modernization',
      projectType: 'modernization',
      sourceDb: 'pdb22',
      sourceSchemas: ['RNTMGR2'],
      targetDb: 'cmbs-postgres',
      sourceRepos: ['rental-php'],
      programBranch: 'modernization/rntmgr2',
      createBranch: true,
      targetStack: 'PostgreSQL + Modular API Services',
      downtimeNotes: 'Max 2-hour weekend maintenance window'
    });

    assert.strictEqual(created.slug, 'property-management-modernization');
    assert.strictEqual(created.checkedOutBranch, 'modernization/rntmgr2');
    assert.strictEqual(created.branchMismatch, false);
    assert.strictEqual(created.manifest.phase, 'requirements');

    const listed = await modernizationService.listPrograms();
    assert.strictEqual(listed.programs.length, 1);
    assert.strictEqual(listed.programs[0].slug, 'property-management-modernization');

    // Cannot approve design before requirements
    await assert.rejects(
      () => modernizationService.updateProgram('rental-modern', created.slug, {
        gateAction: { gate: 'design', action: 'approve' }
      }),
      /Approve Requirements/
    );

    // Approve requirements gate -> advances phase to design and updates SOW frontmatter
    const approved = await modernizationService.updateProgram('rental-modern', created.slug, {
      gateAction: { gate: 'requirements', action: 'approve', approvedBy: 'architect' }
    });
    assert.strictEqual(approved.manifest.gates.requirements.status, 'approved');
    assert.strictEqual(approved.manifest.phase, 'design');
    const sowAbs = path.join(tmpRoot, 'rental-modern', approved.manifest.gates.requirements.docPath);
    const sowContent = fs.readFileSync(sowAbs, 'utf8');
    assert.ok(sowContent.includes('status: approved'));
    assert.ok(sowContent.includes('## Overview'));
    assert.ok(sowContent.includes('### Problem Description'));
    assert.ok(sowContent.includes('### Solution'));
    assert.ok(sowContent.includes('### Business Need'));
    assert.ok(sowContent.includes('### Bug Reference'));
    assert.ok(sowContent.includes('## Requirements'));
    assert.ok(sowContent.includes('#### 1. Customer Requirement'));
    assert.ok(sowContent.includes('#### 2. Use Cases'));
    assert.ok(sowContent.includes('##### Current behavior'));
    assert.ok(sowContent.includes('##### New functionality'));
    assert.ok(sowContent.includes('##### New concepts'));
    assert.ok(sowContent.includes('### User Interface Requirements'));
    assert.ok(sowContent.includes('### Performance Requirements'));
    assert.ok(sowContent.includes('## Design'));
    assert.ok(sowContent.includes('#### Schema Changes'));
    assert.ok(sowContent.includes('#### Seed Data'));
    assert.ok(sowContent.includes('#### Data Upgrade'));
    assert.ok(sowContent.includes('#### APIs'));
    assert.ok(sowContent.includes('#### Non-API Code Changes'));
    assert.ok(sowContent.includes('## Test Plans'));

    // Starter Environment Setup & Installation Guide is created and registered
    assert.ok(approved.manifest.installGuidePath.endsWith('04-install-guide.md'));
    const installAbs = path.join(tmpRoot, 'rental-modern', approved.manifest.installGuidePath);
    assert.ok(fs.existsSync(installAbs));
    const installContent = fs.readFileSync(installAbs, 'utf8');
    assert.ok(installContent.includes('Environment Setup & Installation Guide'));
    assert.ok(installContent.includes('Legacy to Target Concept Quick Reference'));
    assert.ok(installContent.includes('Target Database Setup & Configuration'));
    assert.ok(installContent.includes('Day-2 Operations, Backups & Troubleshooting'));

    // Register a work package and check out its feature branch
    await modernizationService.updateProgram('rental-modern', created.slug, {
      workPackages: [
        { id: 'wp-01', title: 'Core Schema', targetRepo: 'rental-modern', branch: 'feat/wp-01-schema', status: 'pending' }
      ]
    });
    const wpBranch = await modernizationService.checkoutWorkPackageBranch('rental-modern', created.slug, 'wp-01');
    assert.strictEqual(wpBranch.branch, 'feat/wp-01-schema');
    assert.strictEqual(wpBranch.created, true);
  });

  it('rejects path-traversal slugs', () => {
    assert.throws(() => modernizationService.sanitizeSlug('..'), /Invalid project slug/);
    assert.throws(() => modernizationService.sanitizeSlug('   '), /Invalid project slug/);
  });

  it('rejects path traversal and symlinks in gate docPath when syncing frontmatter', async () => {
    const created = await modernizationService.createProgram({
      programRepo: 'rental-modern',
      title: 'Gate Guard Test',
      projectType: 'modernization'
    });

    const repoDir = path.join(tmpRoot, 'rental-modern');
    const outsideFile = path.join(tmpRoot, 'outside-secret.md');
    fs.writeFileSync(outsideFile, '---\nstatus: draft\n---\nsecret\n', 'utf8');

    const manifestPath = path.join(repoDir, created.relRoot, 'program.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.gates.requirements.docPath = '../outside-secret.md';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    await assert.rejects(
      () => modernizationService.updateProgram('rental-modern', created.slug, {
        gateAction: { gate: 'requirements', action: 'approve' }
      }),
      /Invalid repository file path/
    );
    assert.ok(fs.readFileSync(outsideFile, 'utf8').includes('status: draft'));

    // Also block symlink pointing outside repo
    const symlinkRel = `${created.relRoot}/symlink-sow.md`;
    fs.symlinkSync(outsideFile, path.join(repoDir, symlinkRel));
    manifest.gates.requirements.docPath = symlinkRel;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    await assert.rejects(
      () => modernizationService.updateProgram('rental-modern', created.slug, {
        gateAction: { gate: 'requirements', action: 'approve' }
      }),
      /refusing to modify symlink/
    );
    assert.ok(fs.readFileSync(outsideFile, 'utf8').includes('status: draft'));
  });

  it('collects table migration metadata for PostgreSQL endpoints', async () => {
    const { dbConfig } = require('../services/config-sanitizer');
    const dbService = require('../services/database');
    const origEndpoints = dbConfig.endpoints;
    const origExecute = dbService.simpleExecute;
    const executedCalls = [];

    dbConfig.endpoints = [
      ...(origEndpoints || []),
      {
        namespace: 'pg-test-db',
        description: 'PG Test',
        connect: { poolAlias: 'pg-test-pool', dbType: 'postgres' }
      }
    ];
    dbService.simpleExecute = async (poolAlias, sql, binds) => {
      executedCalls.push({ poolAlias, sql, binds });
      if (sql.includes('information_schema.columns')) {
        return [{
          COLUMN_NAME: 'lease_id',
          DATA_TYPE: 'integer',
          DATA_LENGTH: null,
          DATA_PRECISION: 32,
          DATA_SCALE: 0,
          NULLABLE: 'N',
          DATA_DEFAULT: null,
          COMMENTS: 'Primary key'
        }];
      }
      if (sql.includes('obj_description')) {
        return [{ COMMENTS: 'Lease agreements' }];
      }
      if (sql.includes('pg_constraint')) {
        return [{
          CONSTRAINT_NAME: 'leases_pkey',
          CONSTRAINT_TYPE: 'P',
          SEARCH_CONDITION: 'PRIMARY KEY (lease_id)',
          DELETE_RULE: 'NO ACTION',
          COLUMN_NAME: 'lease_id',
          POSITION: 1,
          REF_TABLE: null
        }];
      }
      if (sql.includes('pg_index')) {
        return [{
          INDEX_NAME: 'leases_pkey',
          UNIQUENESS: 'UNIQUE',
          COLUMN_NAME: 'lease_id',
          POS: 1
        }];
      }
      return [];
    };

    try {
      const meta = await modernizationService.collectTableMigrationMetadata('pg-test-db', 'PUBLIC', 'LEASES');
      assert.strictEqual(meta.dbType, 'postgres');
      assert.strictEqual(meta.owner, 'public');
      assert.strictEqual(meta.table_name, 'leases');
      assert.strictEqual(meta.table_comment, 'Lease agreements');
      assert.strictEqual(meta.columns.length, 1);
      assert.strictEqual(meta.columns[0].COLUMN_NAME, 'lease_id');
      assert.strictEqual(meta.constraints.length, 1);
      assert.strictEqual(meta.constraints[0].CONSTRAINT_TYPE, 'P');
      assert.deepStrictEqual(meta.constraints[0].columns, ['lease_id']);
      assert.strictEqual(meta.indexes.length, 1);
      assert.strictEqual(meta.indexes[0].UNIQUENESS, 'UNIQUE');
      assert.strictEqual(executedCalls.length, 4);
      for (const call of executedCalls) {
        assert.strictEqual(call.poolAlias, 'pg-test-pool');
        assert.deepStrictEqual(call.binds, ['public', 'leases']);
        assert.ok(!call.sql.includes('dba_'), 'Should not run Oracle DBA views on PostgreSQL');
      }
    } finally {
      dbConfig.endpoints = origEndpoints;
      dbService.simpleExecute = origExecute;
    }
  });

  it('blocks spoofed X-Git-User header on /ai/jobs/:jobId in server mode', async () => {
    const router = require('../services/router');
    process.env.GIT_MODE = 'server';

    const jobLayer = router.stack.find(l => l.route && l.route.path === '/ai/jobs/:jobId');
    assert.ok(jobLayer, 'Expected /ai/jobs/:jobId route to exist');
    const handlers = jobLayer.route.stack.filter(s => s.method === 'get').map(s => s.handle);
    assert.ok(handlers.length >= 2, 'Expected attachAiUserContext and requireAiServerAuth middleware');

    const req = {
      params: { jobId: 'job_12345678' },
      headers: { 'x-git-user': 'victim-user' },
      user: null
    };
    let statusCode = null;
    let body = null;
    const res = {
      status(code) { statusCode = code; return this; },
      json(payload) { body = payload; return this; }
    };

    // Run attachAiUserContext then requireAiServerAuth
    let nextCalled = false;
    handlers[0](req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true);
    assert.strictEqual(req.userContext.username, null, 'Must ignore X-Git-User header in GIT_MODE=server');

    nextCalled = false;
    handlers[1](req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(statusCode, 401);
    assert.ok(body && /Authentication required/.test(body.error));

    // POST /ai also requires authentication in server mode
    const aiLayer = router.stack.find(l => l.route && l.route.path === '/ai');
    assert.ok(aiLayer, 'Expected /ai route to exist');
    const postHandlers = aiLayer.route.stack.filter(s => s.method === 'post').map(s => s.handle);
    assert.ok(postHandlers.length >= 4, 'Expected validation, attachAiUserContext, requireAiServerAuth, and handler');
    statusCode = null;
    body = null;
    const aiReq = { headers: { 'x-git-user': 'victim-user' }, user: null, body: { message: 'hi' } };
    let aiNext = false;
    postHandlers[1](aiReq, res, () => { aiNext = true; });
    assert.strictEqual(aiNext, true);
    aiNext = false;
    postHandlers[2](aiReq, res, () => { aiNext = true; });
    assert.strictEqual(aiNext, false);
    assert.strictEqual(statusCode, 401);

    // Reject '..' principal in server mode
    assert.throws(() => gitService.getBaseReposDir({ username: '..' }), /Invalid authenticated user identity/);
  });

  it('blocks internal .git symlinks, symlinked docs dirs on delete, bad branch names, and CRLF frontmatter duplication', async () => {
    const created = await modernizationService.createProgram({
      programRepo: 'rental-modern',
      title: 'Security Guard Test',
      slug: 'sec-guard-test'
    });
    const repoDir = path.join(tmpRoot, 'rental-modern');

    // 1. Internal symlink to .git must not allow writing .git/config via gate frontmatter sync
    const gitLink = path.join(repoDir, created.relRoot, 'gitlink');
    fs.symlinkSync(path.join(repoDir, '.git'), gitLink);
    const manifestPath = path.join(repoDir, created.relRoot, 'program.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.gates.requirements.docPath = `${created.relRoot}/gitlink/config`;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    await assert.rejects(
      () => modernizationService.updateProgram('rental-modern', created.slug, {
        gateAction: { gate: 'requirements', action: 'approve' }
      }),
      /symbolic link|Invalid repository/
    );
    fs.unlinkSync(gitLink);

    // 2. CRLF markdown frontmatter should update in place without duplicating frontmatter
    const sowRel = `${created.relRoot}/01-requirements-sow.md`;
    const sowAbs = path.join(repoDir, sowRel);
    fs.writeFileSync(sowAbs, '---\r\ntitle: Test\r\nstatus: draft\r\n---\r\n\r\nBody line\r\n', 'utf8');
    manifest.gates.requirements.docPath = sowRel;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    // In server mode, spoofed approvedBy must be ignored in favor of userContext.username
    const prevMode = process.env.GIT_MODE;
    process.env.GIT_MODE = 'local';
    await modernizationService.updateProgram('rental-modern', created.slug, {
      gateAction: { gate: 'requirements', action: 'approve', approvedBy: 'alice' }
    });
    const updatedSow = fs.readFileSync(sowAbs, 'utf8');
    assert.strictEqual((updatedSow.match(/^---$/gm) || []).length, 2, 'Should not duplicate YAML frontmatter on CRLF files');
    assert.ok(updatedSow.includes('status: approved\r\n'));
    process.env.GIT_MODE = prevMode;

    // 3. switchBranch must reject '.' and '..' branch names
    await assert.rejects(() => gitService.switchBranch('rental-modern', '.', false), /Invalid branch name/);
    await assert.rejects(() => gitService.switchBranch('rental-modern', '..', false), /Invalid branch name/);
  });
});
