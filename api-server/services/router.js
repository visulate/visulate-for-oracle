/*!
 * Copyright 2019, 2021 Visulate LLC. All Rights Reserved.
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

const express = require('express');
const router = new express.Router();
const controller = require('./controller.js');
const aiService = require('./ai-service.js');
const downloadService = require('./download-service.js');
const gitService = require('./gitService.js');
const dependencyIndexer = require('./dependencyIndexer.js');
const modernizationService = require('./modernizationService.js');
const { dbConfig } = require('./config-sanitizer.js');
router.use(express.json());

const { Validator, ValidationError } = require('express-json-validator-middleware');
const validator = new Validator({ allErrors: true });
const validate = validator.validate;
const util = require('util');

const YAML = require('yamljs');
const path = require("path");
const swaggerUi = require('swagger-ui-express');
const swaggerDoc = YAML.load(path.resolve(__dirname, '../openapi.yaml'));

function getConfiguredPrincipal(req) {
  const principalHeader = (process.env.GIT_AUTHENTICATED_USER_HEADER || '').trim().toLowerCase();
  if (!principalHeader || !/^[a-z0-9-]+$/.test(principalHeader)) {
    return null;
  }
  const principal = req.headers[principalHeader];
  if (Array.isArray(principal)) {
    return principal[0] || null;
  }
  return typeof principal === 'string' ? principal : null;
}

const collectionSchema = {
  type: 'array',
  items: {
    type: 'object',
    required: ['owner', 'type', 'name', 'status'],
    properties: {
      owner: { type: 'string' },
      type: { type: 'string' },
      name: { type: 'string' },
      status: { type: 'string' }
    }
  }
};

const objectListSchema = {
  type: 'object',
  required: ['object', 'baseUrl', 'baseDB', 'baseOwner', 'baseType', 'baseObject', 'relatedObjects'],
  properties: {
    object: { type: 'string' },
    baseUrl: { type: 'string' },
    baseDB: { type: 'string' },
    baseOwner: { type: 'string' },
    baseType: { type: 'string' },
    baseObject: { type: 'string' },
    relatedObjects: {
      type: 'array',
      items: { type: 'string' }
    }
  }
};

const aiSchema = {
  type: 'object',
  required: ['message', 'context'],
  properties: {
    message: { type: 'string' },
    agent: { type: 'string' },
    context: {
      type: ['object', 'array'],
      items: {
        type: 'object'
      }
    }
  }
};

const jsonRpcSchema = {
  type: 'object',
  required: ['jsonrpc', 'method'],
  properties: {
    jsonrpc: { type: 'string', enum: ['2.0'] },
    method: { type: 'string' }
  }
};

const aiBodySchema = {
  oneOf: [
    aiSchema,
    jsonRpcSchema
  ]
};

const mcpContextSchema = {
  type: 'object',
  required: ['owner', 'name', 'type'],
  properties: {
    owner: { type: 'string' },
    name: { type: 'string' },
    type: { type: 'string' }
  }
};

const mcpSearchSchema = {
  type: 'object',
  required: ['search_terms', 'object_types'],
  properties: {
    search_terms: {
      type: 'array',
      items: { type: 'string' }
    },
    object_types: {
      type: 'array',
      items: { type: 'string' }
    }
  }
};

const transformSchema = {
  oneOf: [
    {
      type: 'array',
      items: {
        type: 'object'
      }
    },
    {
      type: 'object',
      required: ['objectProperties'],
      properties: {
        objectProperties: {
          type: 'array',
          items: {
            type: 'object'
          }
        }
      }
    }
  ]
}

router.route('/healthz')
  .get((req, res) => res.status(200).json({ status: 'OK' }));

router.route('/api/healthz')
  .get((req, res) => res.status(200).json({ status: 'OK' }));

router.route('/')
  .get(controller.getEndpoints);

router.route('/api')
  .get(controller.getEndpoints);

router.route('/endpoints')
  .get(controller.getEndpointConnections);

router.use('/api-docs', swaggerUi.serve);
router.route('/api-docs')
  .get(swaggerUi.setup(swaggerDoc));

router.route('/find/:name')
  .get(controller.dbSearch);

/* Database Connection Configs Endpoint */
router.route('/api/database-connections')
  .get((req, res) => {
    try {
      const list = (dbConfig.endpoints || []).map(ep => ({
        endpoint: ep.namespace,
        description: ep.description || ep.namespace,
        dbType: ep.connect?.dbType || 'oracle'
      }));
      res.json(list);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

/* Feature Flag Middleware for Git Integration and File Editing */
const checkGitFeatureEnabled = (req, res, next) => {
  const isEnabled = process.env.ENABLE_GIT_INTEGRATION === 'true';
  if (!isEnabled) {
    return res.status(403).json({ error: 'Git integration and file editing features are disabled.' });
  }
  next();
};

router.use('/api/git', checkGitFeatureEnabled);

/* Git Session & User Context Middleware */
router.use('/api/git', (req, res, next) => {
  const gitMode = (process.env.GIT_MODE || 'local').toLowerCase();

  // Trusted authenticated principal (from session middleware or an explicitly configured authenticating proxy header)
  const principal = req.user?.username || req.user?.id || req.user?.sub
    || getConfiguredPrincipal(req)
    || null;

  if (gitMode === 'server') {
    if (!principal) {
      return res.status(401).json({ error: 'Authentication required for server-mode git operations' });
    }
    if (!gitService.isValidServerPrincipal(principal)) {
      return res.status(400).json({ error: 'Invalid authenticated user identity' });
    }
  }

  req.userContext = { username: principal };
  req.authContext = {
    username: req.headers['x-git-user'] || null,
    token: req.headers['x-git-token'] || null,
    authorName: req.headers['x-git-author-name'] || null,
    authorEmail: req.headers['x-git-author-email'] || null
  };
  next();
});

function handleGitError(res, err) {
  const msg = err && err.message ? err.message : String(err || 'Unknown error');
  if (err && (err.code === 'EEXIST' || err.code === 'ECONFLICT')) {
    return res.status(409).json({ error: msg });
  }
  if (/uncommitted changes|already exists/i.test(msg)) {
    return res.status(409).json({ error: msg });
  }
  if (msg.includes('Invalid') || msg.includes('required') || msg.includes('unsafe') || msg.includes('not configured') || msg.includes('No files selected') || msg.includes('Cannot associate')) {
    return res.status(400).json({ error: msg });
  }
  if (msg.includes('does not exist') || msg.includes('not found') || msg.includes('not a git repository')) {
    return res.status(404).json({ error: msg });
  }
  if (/authentication failed|personal access token|could not read username/i.test(msg)) {
    return res.status(401).json({ error: msg });
  }
  if (/permission denied|returned error: 403/i.test(msg)) {
    return res.status(403).json({ error: msg });
  }
  return res.status(500).json({ error: msg });
}

/* Git REST Endpoints */
router.route('/api/git/repositories')
  .get(async (req, res) => {
    try {
      await gitService.ensureMemoryRepoInitialized(req.userContext);
      const baseDir = gitService.getBaseReposDir(req.userContext);
      const repos = gitService.listLocalRepositories(req.userContext);
      const memoryRepoName = gitService.getDefaultMemoryRepoName();
      res.json({ baseDir, memoryRepoName, repositories: repos });
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/associations')
  .get(async (req, res) => {
    try {
      const data = await gitService.getAssociations(req.userContext);
      res.json(data);
    } catch (err) {
      handleGitError(res, err);
    }
  })
  .post(async (req, res) => {
    try {
      const { db, repo, role = 'app' } = req.body;
      if (!db || !repo) {
        return res.status(400).json({ error: 'db and repo are required' });
      }
      const data = await gitService.saveAssociation(db, repo, role, req.userContext);
      res.json(data);
    } catch (err) {
      handleGitError(res, err);
    }
  })
  .delete(async (req, res) => {
    try {
      const db = req.query.db || req.body?.db;
      const repo = req.query.repo || req.body?.repo;
      if (!db || !repo) {
        return res.status(400).json({ error: 'db and repo are required' });
      }
      const data = await gitService.deleteAssociation(db, repo, req.userContext);
      res.json(data);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/status')
  .get(async (req, res) => {
    try {
      const projectId = req.query.projectId || gitService.getDefaultMemoryRepoName();
      const status = await gitService.getRepoStatus(projectId, req.userContext);
      res.json(status);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/commit')
  .post(async (req, res) => {
    try {
      const { projectId, branchName, commitMessage, files, stageAll } = req.body;
      if (!projectId) {
        return res.status(400).json({ error: 'projectId is required' });
      }
      const result = await gitService.commitChanges(
        projectId,
        { branchName, commitMessage, files, stageAll },
        req.userContext,
        req.authContext
      );
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/push')
  .post(async (req, res) => {
    try {
      const { projectId, remote = 'origin', branchName, setUpstream = false } = req.body;
      if (!projectId) {
        return res.status(400).json({ error: 'projectId is required' });
      }
      const result = await gitService.pushChanges(
        projectId,
        { remote, branchName, setUpstream },
        req.userContext,
        req.authContext
      );
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/remotes')
  .get(async (req, res) => {
    try {
      const projectId = req.query.projectId || gitService.getDefaultMemoryRepoName();
      const remotes = await gitService.getRemotes(projectId, req.userContext);
      res.json({ projectId, remotes });
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/remote')
  .post(async (req, res) => {
    try {
      const { projectId, name = 'origin', url } = req.body;
      if (!projectId || !url) {
        return res.status(400).json({ error: 'projectId and url are required' });
      }
      const result = await gitService.setRemote(projectId, name, url, req.userContext);
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/discard')
  .post(async (req, res) => {
    try {
      const { projectId, filePath } = req.body;
      if (!projectId || !filePath) {
        return res.status(400).json({ error: 'projectId and filePath are required' });
      }
      const result = await gitService.discardFileChanges(projectId, filePath, req.userContext);
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/copy')
  .post(async (req, res) => {
    try {
      const { sourceRepo, sourcePath, targetRepo, targetPath, overwrite = false } = req.body;
      if (!sourceRepo || !sourcePath || !targetRepo || !targetPath) {
        return res.status(400).json({ error: 'sourceRepo, sourcePath, targetRepo, and targetPath are required' });
      }
      const result = await gitService.copyBetweenRepos(
        sourceRepo,
        sourcePath,
        targetRepo,
        targetPath,
        { overwrite },
        req.userContext
      );
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/code-map')
  .get(async (req, res) => {
    try {
      const { projectId, db } = req.query;
      if (!projectId) {
        return res.status(400).json({ error: 'projectId is required' });
      }
      const mapData = dependencyIndexer.getProjectCodeMap(projectId, db || null, req.userContext);
      if (!mapData) {
        return res.status(404).json({ error: 'Code map not found' });
      }
      res.json(mapData);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/clone')
  .post(async (req, res) => {
    try {
      const { remoteUrl, folderName, branch } = req.body;
      if (!remoteUrl || !folderName) {
        return res.status(400).json({ error: 'remoteUrl and folderName are required' });
      }
      const result = await gitService.cloneRepoToFolder(remoteUrl, folderName, branch, req.userContext, req.authContext);
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/diff')
  .get(async (req, res) => {
    try {
      const projectId = req.query.projectId || 'default-project';
      const filePath = req.query.path || '';
      const diff = await gitService.getDiff(projectId, filePath, req.userContext);
      res.json({ diff });
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/file')
  .get(async (req, res) => {
    try {
      const projectId = req.query.projectId || 'default-project';
      const filePath = req.query.path || '';
      const revision = req.query.revision || null;
      const content = await gitService.getFileContent(projectId, filePath, revision, req.userContext);
      res.json({ content, projectId, path: filePath, revision });
    } catch (err) {
      handleGitError(res, err);
    }
  })
  .put(async (req, res) => {
    try {
      const { projectId = 'default-project', filePath, content = '' } = req.body;
      if (!filePath) {
        return res.status(400).json({ error: 'filePath is required' });
      }
      const result = await gitService.saveFileContent(projectId, filePath, content ?? '', req.userContext);
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  })
  .delete(async (req, res) => {
    try {
      const projectId = req.query.projectId || req.body?.projectId || 'default-project';
      const filePath = req.query.path || req.body?.filePath || '';
      if (!filePath) {
        return res.status(400).json({ error: 'filePath is required' });
      }
      const result = await gitService.deleteFile(projectId, filePath, req.userContext);
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/file/rename')
  .post(async (req, res) => {
    try {
      const { projectId = 'default-project', oldPath, newPath } = req.body;
      if (!oldPath || !newPath) {
        return res.status(400).json({ error: 'oldPath and newPath are required' });
      }
      const result = await gitService.renameFile(projectId, oldPath, newPath, req.userContext);
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/download')
  .get(async (req, res) => {
    try {
      const projectId = req.query.projectId || 'default-project';
      const filePath = req.query.path || '';
      if (!filePath) {
        return res.status(400).json({ error: 'path is required' });
      }
      const fullPath = gitService.getSafeFilePath(projectId, filePath, req.userContext);
      const filename = path.basename(fullPath);
      res.download(fullPath, filename);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/files')
  .get(async (req, res) => {
    try {
      const projectId = req.query.projectId || 'default-project';
      const subDir = req.query.subDir || '';
      const files = await gitService.listProjectFiles(projectId, subDir, req.userContext);
      res.json({ files, projectId });
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/branches')
  .get(async (req, res) => {
    try {
      const projectId = req.query.projectId || 'default-project';
      const branchInfo = await gitService.getRepoBranches(projectId, req.userContext);
      res.json(branchInfo);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/checkout')
  .post(async (req, res) => {
    try {
      const {
        projectId = 'default-project',
        branchName,
        createIfMissing = false,
        baseBranch = null,
        pullRebase = false,
        remote = 'origin'
      } = req.body;
      if (!branchName) {
        return res.status(400).json({ error: 'branchName is required' });
      }
      const result = await gitService.switchBranch(
        projectId,
        branchName,
        createIfMissing,
        req.userContext,
        { baseBranch, pullRebase: Boolean(pullRebase), remote, authContext: req.authContext }
      );
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/commit-push')
  .post(async (req, res) => {
    try {
      const { projectId = 'default-project', branchName, commitMessage = 'Visulate Workbench commit' } = req.body;
      const result = await gitService.commitAndPush(projectId, branchName, commitMessage, req.userContext, req.authContext);
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/pull')
  .post(async (req, res) => {
    try {
      const { projectId = 'default-project', branchName, rebase = false } = req.body;
      const result = await gitService.pullRepo(
        projectId,
        branchName,
        req.authContext,
        req.userContext,
        'origin',
        { rebase: Boolean(rebase) }
      );
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/prune-branches')
  .post(async (req, res) => {
    try {
      const { projectId = 'default-project', dryRun = false, branches = null, remote = 'origin' } = req.body;
      const result = await gitService.pruneGoneBranches(
        projectId,
        { dryRun: Boolean(dryRun), branches, remote },
        req.userContext,
        req.authContext
      );
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/index-dependencies')
  .post(async (req, res) => {
    try {
      const { projectId = 'default-project', owner, dbConnectionId } = req.body;
      const map = await dependencyIndexer.indexProjectDependencies(projectId, owner, req.userContext, dbConnectionId);
      res.json(map);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/git/code-dependencies')
  .get(async (req, res) => {
    try {
      const { db, name, repo, owner } = req.query;
      if (!db || !name) {
        return res.status(400).json({ error: 'db and name query parameters are required' });
      }
      const result = await dependencyIndexer.getObjectCodeDependencies(db, name, req.userContext, repo, owner);
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

// Migration & Modernization Project Routes (Git-backed multi-phase programs + metadata collectors)
router.route('/api/modernization/schema-metadata/:db/:owner')
  .get(async (req, res) => {
    try {
      const data = await modernizationService.collectSchemaMigrationMetadata(req.params.db, req.params.owner);
      res.json(data);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/modernization/table-metadata/:db/:owner/:table')
  .get(async (req, res) => {
    try {
      const data = await modernizationService.collectTableMigrationMetadata(
        req.params.db,
        req.params.owner,
        req.params.table
      );
      res.json(data);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.use('/api/modernization/programs', checkGitFeatureEnabled, (req, res, next) => {
  const gitMode = (process.env.GIT_MODE || 'local').toLowerCase();
  const principal = req.user?.username || req.user?.id || req.user?.sub
    || getConfiguredPrincipal(req)
    || null;
  if (gitMode === 'server') {
    if (!principal) {
      return res.status(401).json({ error: 'Authentication required for server-mode modernization operations' });
    }
    if (!gitService.isValidServerPrincipal(principal)) {
      return res.status(400).json({ error: 'Invalid authenticated user identity' });
    }
  }
  req.userContext = { username: principal };
  next();
});

router.route('/api/modernization/programs')
  .get(async (req, res) => {
    try {
      const result = await modernizationService.listPrograms(req.userContext);
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  })
  .post(async (req, res) => {
    try {
      const created = await modernizationService.createProgram(req.body || {}, req.userContext);
      res.status(201).json(created);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/modernization/programs/:repo/:slug')
  .get(async (req, res) => {
    try {
      const result = await modernizationService.getProgram(req.params.repo, req.params.slug, req.userContext);
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  })
  .patch(async (req, res) => {
    try {
      const updated = await modernizationService.updateProgram(
        req.params.repo,
        req.params.slug,
        req.body || {},
        req.userContext
      );
      res.json(updated);
    } catch (err) {
      handleGitError(res, err);
    }
  })
  .delete(async (req, res) => {
    try {
      const result = await modernizationService.deleteProgram(req.params.repo, req.params.slug, req.userContext);
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/modernization/programs/:repo/:slug/checkout-branch')
  .post(async (req, res) => {
    try {
      const result = await modernizationService.checkoutProjectBranch(req.params.repo, req.params.slug, req.userContext);
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/modernization/programs/:repo/:slug/work-packages/:wpId/branch')
  .post(async (req, res) => {
    try {
      const result = await modernizationService.checkoutWorkPackageBranch(
        req.params.repo,
        req.params.slug,
        req.params.wpId,
        req.userContext
      );
      res.json(result);
    } catch (err) {
      handleGitError(res, err);
    }
  });

router.route('/api/:db')
  .get(controller.getDbDetails);

router.route('/api/:db/:owner')
  .get(controller.getSchemaDetails);

router.route('/api/:db/:owner/:type')
  .get(controller.listObjects);

router.route('/api/:db/:owner/:type/:name/:status')
  .get(controller.listObjects);

router.route('/ddl/:db/:owner/:type')
  .get(controller.generateDDL);

router.route('/ddl/:db/:owner/:type/:name/:status')
  .get(controller.generateDDL);

router.route('/api/:db/:owner/:type/:name')
  .get(controller.showObject)
  .post(validate({ body: transformSchema }), controller.transformObject);

router.route('/api/collection')
  .post(validate({ body: objectListSchema }), controller.getObjectReferences);

router.route('/api/collection/:db')
  .post(validate({ body: collectionSchema }), controller.getCollection);


const attachAiUserContext = (req, res, next) => {
  const gitMode = (process.env.GIT_MODE || 'local').toLowerCase();
  const trustedPrincipal = req.user?.username || req.user?.id || req.user?.sub
    || getConfiguredPrincipal(req)
    || null;

  if (gitMode === 'server') {
    if (trustedPrincipal && !gitService.isValidServerPrincipal(trustedPrincipal)) {
      return res.status(400).json({ error: 'Invalid authenticated user identity' });
    }
    req.userContext = { username: trustedPrincipal };
    return next();
  }

  const principal = trustedPrincipal
    || req.headers['x-git-user']
    || null;
  req.userContext = { username: principal };
  next();
};

const requireAiServerAuth = (req, res, next) => {
  const gitMode = (process.env.GIT_MODE || 'local').toLowerCase();
  if (gitMode === 'server' && !req.userContext?.username) {
    return res.status(401).json({ error: 'Authentication required for server-mode AI job operations' });
  }
  next();
};

router.route('/ai')
  .get(aiService.aiEnabled)
  .post(validate({ body: aiBodySchema }), attachAiUserContext, requireAiServerAuth, (req, res, next) => {
    aiService.generativeAI(req, res, next);
  });

router.route('/ai/jobs/:jobId')
  .get(attachAiUserContext, requireAiServerAuth, aiService.getAiJobStatus);

router.route('/ai/jobs/:jobId/detach')
  .post(attachAiUserContext, requireAiServerAuth, aiService.detachAiJob);

router.route('/ai/jobs/:jobId/cancel')
  .post(attachAiUserContext, requireAiServerAuth, aiService.cancelAiJob);

router.route('/mcp')
  .get(aiService.handleMcpRequest)
  .post(aiService.handleMcpRequest)
  .delete(aiService.handleMcpRequest);

router.route('/api/token')
  .post(aiService.generateToken)
  .delete(aiService.revokeToken);

router.route('/mcp/context/:db')
  .post(validate({ body: mcpContextSchema }), aiService.getContext);

router.route('/mcp/search-objects/:db')
  .post(validate({ body: mcpSearchSchema }), aiService.searchObjects);

router.route('/mcp/schema-summary/:db')
  .post(aiService.getSchemaSummary);

router.route('/mcp/schema-relationships/:db')
  .post(aiService.getSchemaRelationships);

router.route('/mcp/schema-columns/:db')
  .post(aiService.getSchemaColumns);

router.route('/download/:sessionId/:filename')
  .get(downloadService.serveFile);


// Error handler JSON Schema errors
router.use((err, req, res, next) => {
  if (err instanceof ValidationError) {
    res.status(400).json(util.inspect(err.validationErrors, { showHidden: false, depth: null }));
    next();
  }
  else next(err); // pass error on if not a validation error
});

module.exports = router;