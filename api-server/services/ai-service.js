/*!
 * Copyright 2024, 2025 Visulate LLC. All Rights Reserved.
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
const httpConfig = require('../config/http-server.js');
const logger = require('./logger.js');
const { dbConfig } = require('./config-sanitizer.js');
const dbService = require('./database.js');
const { getObjectDetails } = require('./controller.js');
const { compareEntities } = require('./compare-service.js');
const modernizationService = require('./modernizationService.js');
const templateEngine = require('./template-engine');
const axios = require('axios');
const oracledb = require('oracledb');
const sqlStatements = require('./sql-statements');
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs');
const path = require('node:path');

const mcpSessionStore = new AsyncLocalStorage();

/**
 * Gets a list of endpoints
 * @returns an endpoint to pool alias  dictionary
 */
function getEndpointList(endpoints) {
  let endpointList = {};
  endpoints.forEach(endpoint => {
    endpointList[endpoint.namespace] = {
      poolAlias: endpoint.connect.poolAlias,
      dbType: endpoint.connect.dbType || 'oracle'
    };
  });
  return endpointList;
}
const endpointList = getEndpointList(dbConfig.endpoints);

/**
 * Gets the SQL statement registry for a given database
 * @param {string} db - The database namespace/alias
 * @returns {object} The statement and collection objects for the dialect
 */
function getSqlRegistry(db) {
  const endpoint = endpointList[db];
  if (!endpoint) {
    throw new Error("Requested database was not found");
  }
  return sqlStatements[endpoint.dbType];
}


/**
 * Implements GET /ai endpoint.
 * Returns true if ai-agent service is reachable
 * @param {*} req - request
 * @param {*} res - response
 */
async function aiEnabled(req, res) {
  try {
    const hasApiKey = Boolean(process.env.GOOGLE_AI_KEY || process.env.GOOGLE_API_KEY);
    const useVertex = String(process.env.GOOGLE_GENAI_USE_VERTEXAI || '').toLowerCase();
    const hasVertexAi = Boolean(
      useVertex === 'true' ||
      useVertex === '1' ||
      process.env.VERTEX_AI === 'true' ||
      (useVertex !== 'false' && process.env.GOOGLE_CLOUD_PROJECT && !hasApiKey)
    );

    if (!hasApiKey && !hasVertexAi && !process.env.VISULATE_AGENT_URL) {
      return res.status(200).json({ enabled: false });
    }
    // Use configured URL or default to docker service name if not set
    const agentBaseUrl = process.env.VISULATE_AGENT_URL || 'http://ai-agent:10000/agent/generate'; // Default for generation
    // Construct health URL based on base URL.
    // If base is .../agent/generate, we need .../agent/health
    // Simple replacement or URL parsing
    let healthUrl;
    try {
      const url = new URL(agentBaseUrl);
      // Assuming standard structure /agent/generate -> /agent/health
      // Or if base is just root? The env var in start-local is full path to generate.
      // Let's assume we replace 'generate' with 'health' or append if generic.
      if (url.pathname.endsWith('/generate')) {
        healthUrl = agentBaseUrl.replace('/generate', '/health');
      } else {
        healthUrl = new URL('/agent/health', agentBaseUrl).toString();
      }

    } catch (e) {
      healthUrl = 'http://ai-agent:10000/agent/health';
    }

    await axios.get(healthUrl, { timeout: 2000 });
    res.status(200).json({ enabled: true });
  } catch (error) {
    logger.log('warn', `AI Agent health check failed: ${error.message}`);
    res.status(200).json({ enabled: false });
  }
}
module.exports.aiEnabled = aiEnabled;


/**
 * Retry function with exponential backoff for API calls
 * @param {Function} fn - Function to retry
 * @param {number} maxRetries - Maximum number of retries
 * @param {number} baseDelay - Base delay in milliseconds
 */
async function retryWithBackoff(fn, maxRetries = 3, baseDelay = 1000) {
  let lastError;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      logger.log('warn', `API call attempt ${attempt} failed: ${error.message}`);

      // Don't retry on authentication or invalid request errors
      if (error.status === 401 || error.status === 400 || error.status === 404) {
        throw error;
      }

      // If this was the last attempt, throw the error
      if (attempt === maxRetries) {
        logger.log('error', `All ${maxRetries} API call attempts failed`);
        throw error;
      }

      // Calculate delay with exponential backoff and jitter
      const delay = baseDelay * Math.pow(2, attempt - 1) + Math.random() * 1000;
      logger.log('info', `Retrying API call in ${Math.round(delay)}ms (attempt ${attempt + 1}/${maxRetries})`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}

/**
 * Core function to call AI Agent.
 * Proxies request to the AI Agent service.
 * @param {object} args - The arguments from the MCP request
 * @param {object} res - The express response object (needed for streaming)
 */
async function generativeAIInternal(args, res) {
  let agentUrl;
  const agent = args.agent || 'visulate_agent';

  if (args.jsonrpc === '2.0') {
    const baseAgentUrl = process.env.VISULATE_AGENT_URL || 'http://ai-agent:10000/agent/generate';
    try {
      const url = new URL(baseAgentUrl);
      agentUrl = `${url.protocol}//${url.host}/`;
    } catch (e) {
      agentUrl = 'http://ai-agent:10000/';
    }
  } else if (agent === 'visulate_agent') {
    agentUrl = process.env.VISULATE_AGENT_URL || 'http://ai-agent:10000/agent/generate';
  } else if (agent === 'comment_generator') {
    agentUrl = process.env.COMMENT_GENERATOR_URL || 'http://ai-agent:10003/agent/generate';
  } else if (agent === 'invalid_objects') {
    agentUrl = process.env.INVALID_OBJECTS_URL || 'http://ai-agent:10006/agent/generate';
  } else if (agent === 'app_developer') {
    agentUrl = process.env.APP_DEVELOPER_URL || 'http://ai-agent:10007/agent/generate';
  } else if (agent === 'test_data_generator') {
    agentUrl = process.env.TEST_DATA_GENERATOR_URL || 'http://ai-agent:10008/agent/generate';
  } else if (agent === 'schema_comparison') {
    agentUrl = process.env.SCHEMA_COMPARISON_URL || 'http://ai-agent:10009/agent/generate';
  } else if (agent === 'readme_generator') {
    agentUrl = process.env.README_GENERATOR_URL || 'http://ai-agent:10010/agent/generate';
  } else {
    throw new Error(`Unknown agent: ${agent}`);
  }

  try {
    const cancelToken = axios.CancelToken;
    const source = cancelToken.source();

    const response = await axios({
      method: 'post',
      url: agentUrl,
      data: args,
      responseType: 'stream',
      validateStatus: () => true,
      cancelToken: source.token
    });

    res.status(response.status);

    // Disable buffering for real-time status updates (thoughts)
    res.setHeader('Content-Type', response.headers['content-type'] || 'text/plain; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

    // Forward the X-Session-ID, X-Job-ID, and X-Auto-Background-After headers from the agent response to the client
    res.setHeader('Access-Control-Expose-Headers', 'X-Session-ID, X-Job-ID, X-Auto-Background-After');
    const sessionId = response.headers['x-session-id'];
    if (sessionId) {
      res.setHeader('X-Session-ID', sessionId);
    }
    const jobId = response.headers['x-job-id'];
    if (jobId) {
      res.setHeader('X-Job-ID', jobId);
    }
    const autoBgAfter = response.headers['x-auto-background-after'];
    if (autoBgAfter) {
      res.setHeader('X-Auto-Background-After', autoBgAfter);
    }

    // Propagate client disconnection to the agent
    res.on('close', () => {
      if (!res.writableEnded) {
        logger.log('info', `Client disconnected from ${agent}. Aborting request to agent.`);
        source.cancel('Client disconnected');
        response.data.destroy();
      }
    });

    // Pipe the stream from agent to the client response with explicit handling
    response.data.on('data', (chunk) => {
      const text = chunk.toString();
      logger.log('info', `Received chunk from agent (${text.length} chars): ${text.substring(0, 50)}${text.length > 50 ? '...' : ''}`);
      res.write(chunk);
      if (typeof res.flush === 'function') {
        res.flush();
      }
    });

    return new Promise((resolve, reject) => {
      response.data.on('end', () => {
        logger.log('info', `Agent ${agent} stream ended.`);
        if (!res.writableEnded) {
          res.end();
        }
        resolve();
      });
      response.data.on('error', (e) => {
        logger.log('error', `Stream error from agent ${agent}: ${e.message}`);
        reject(e);
      });
    });

  } catch (error) {
    if (axios.isCancel(error)) {
      logger.log('info', `Agent request for ${agent} was cancelled.`);
      return;
    }
    logger.log('error', `Error calling agent ${agent}: ${error.message}`);
    if (!res.headersSent) {
      throw error;
    } else {
      // The headers were sent but the stream died abruptly. Close it gracefully with an error payload so the frontend doesn't hang.
      res.write(`\n▌ERROR: Connection to AI agent ${agent} failed abruptly: ${error.message}\n`);
      if (!res.writableEnded) {
        res.end();
      }
    }
  }
}

/**
 * Express wrapper for generativeAIInternal
 * Implements POST /ai/ endpoint.
 * @param {*} req - request
 * @param {*} res - response
 * @param {*} next - next matching route
 */
async function generativeAI(req, res, next) {
  try {
    const gitMode = (process.env.GIT_MODE || 'local').toLowerCase();
    const userContext = req.userContext || (req.user ? { username: req.user.username || req.user.id || req.user.sub || req.user } : null);
    if (typeof req.body.context === 'string' && req.body.context.trim()) {
      try {
        const parsedCtx = JSON.parse(req.body.context);
        if (parsedCtx && typeof parsedCtx === 'object' && !Array.isArray(parsedCtx)) {
          req.body.context = parsedCtx;
        }
      } catch (_) {
        // Leave non-JSON string context as-is; server-mode username enforcement still applies below
      }
    }
    const hasContextObj = typeof req.body.context === 'object' && req.body.context !== null && !Array.isArray(req.body.context);

    if (gitMode === 'server') {
      // In server mode, never allow the client payload to spoof another user's identity
      const verifiedUsername = userContext && userContext.username ? userContext.username : null;
      if (verifiedUsername) {
        req.body.username = verifiedUsername;
        if (hasContextObj) {
          req.body.context.username = verifiedUsername;
        }
      } else {
        delete req.body.username;
        if (hasContextObj) {
          delete req.body.context.username;
        }
      }
    } else if (userContext && userContext.username) {
      if (hasContextObj && !req.body.context.username) {
        req.body.context.username = userContext.username;
      }
      if (!req.body.username) {
        req.body.username = userContext.username;
      }
    }
    await generativeAIInternal(req.body, res);
    // Response handled by piping in internal function
  } catch (err) {
    logger.log('error', 'Generative AI request failed');
    logger.log('error', err);
    if (!res.headersSent) {
      res.status(503).send(err.message);
    }
    next(err);
  }
}
module.exports.generativeAI = generativeAI;

function getRootAgentBaseUrl() {
  const configured = process.env.VISULATE_AGENT_URL || 'http://ai-agent:10000/agent/generate';
  try {
    const parsed = new URL(configured);
    return `${parsed.protocol}//${parsed.host}`;
  } catch (_) {
    return 'http://ai-agent:10000';
  }
}

async function proxyAiJobRequest(req, res, method, suffix = '') {
  const jobId = String(req.params.jobId || '').trim();
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(jobId)) {
    return res.status(400).json({ error: 'Invalid job ID' });
  }
  const baseUrl = getRootAgentBaseUrl();
  const targetUrl = `${baseUrl}/agent/jobs/${encodeURIComponent(jobId)}${suffix}`;
  const headers = {};
  const requester = req.userContext?.username || req.user?.username || req.user?.id || req.user?.sub || null;
  if (requester) {
    headers['X-Visulate-User'] = String(requester);
  }
  try {
    const response = await axios({
      method,
      url: targetUrl,
      params: req.query,
      headers,
      timeout: 15000,
      validateStatus: () => true
    });
    res.status(response.status).json(response.data);
  } catch (err) {
    logger.log('error', `AI job proxy failed (${method} ${targetUrl}): ${err.message}`);
    res.status(503).json({ error: `Unable to reach AI agent service: ${err.message}` });
  }
}

async function getAiJobStatus(req, res) {
  return proxyAiJobRequest(req, res, 'get', '');
}
module.exports.getAiJobStatus = getAiJobStatus;

async function detachAiJob(req, res) {
  return proxyAiJobRequest(req, res, 'post', '/detach');
}
module.exports.detachAiJob = detachAiJob;

async function cancelAiJob(req, res) {
  return proxyAiJobRequest(req, res, 'post', '/cancel');
}
module.exports.cancelAiJob = cancelAiJob;


/**
 * Implements POST /api/token endpoint.
 * Proxies request to the Query Engine to create a credential token.
 * @param {*} req - request
 * @param {*} res - response
 * @param {*} next - next matching route
 */
async function generateToken(req, res, next) {
  try {
    const { database, username, password, session_id } = req.body;
    if (!database || !username || !password || !session_id) {
      res.status(400).send('Missing required fields: database, username, password, session_id');
      return;
    }

    const queryEngineUrl = process.env.QUERY_ENGINE_URL || 'http://vissql:5000/mcp-sql/call_tool';

    try {
      await axios.post(queryEngineUrl, {
        name: "validate_credentials",
        arguments: { database, username, password }
      });
    } catch (valErr) {
      // Better extraction for standardized MCP tool error responses
      const errorMsg = valErr.response?.data?.content?.[0]?.text || valErr.response?.data?.error || valErr.message;
      logger.log('error', `Credential validation failed: ${errorMsg}`);
      res.status(401).send(`Invalid credentials: ${errorMsg}`);
      return;
    }

    // 2. If valid, create the token
    const payload = {
      name: "create_credential_token",
      arguments: {
        database: database,
        username: username,
        password: password,
        session_id: session_id,
        expiry_minutes: 60
      }
    };

    const response = await axios.post(queryEngineUrl, payload);
    res.status(200).json(response.data);

  } catch (err) {
    logger.log('error', 'Token generation workflow failed');
    logger.log('error', err.response?.data || err.message);
    res.status(503).send(err.response?.data?.error || err.message);
    next(err);
  }
}
module.exports.generateToken = generateToken;

/**
 * Implements DELETE /api/token endpoint.
 * Revokes tokens associated with a session (all or specific database).
 * @param {*} req - request
 * @param {*} res - response
 * @param {*} next - next matching route
 */
async function revokeToken(req, res, next) {
  try {
    const session_id = req.body.session_id || req.query.session_id;
    const database = req.body.database || req.query.database;

    if (!session_id) {
      res.status(400).send('Missing required field: session_id');
      return;
    }

    const queryEngineUrl = process.env.QUERY_ENGINE_URL || 'http://vissql:5000/mcp-sql/call_tool';
    const payload = {
      name: "revoke_session",
      arguments: {
        session_id: session_id,
        database: database // optional
      }
    };

    const response = await axios.post(queryEngineUrl, payload);
    res.status(200).json(response.data);

  } catch (err) {
    logger.log('error', 'Token revocation failed');
    logger.log('error', err.response?.data || err.message);
    res.status(503).send(err.response?.data?.error || err.message);
    next(err);
  }
}
module.exports.revokeToken = revokeToken;
const ALLOWED_SEARCH_OBJECT_TYPES = new Set([
  'TABLE', 'VIEW', 'MATERIALIZED VIEW', 'PACKAGE', 'PACKAGE BODY',
  'PROCEDURE', 'FUNCTION', 'TRIGGER', 'TYPE', 'TYPE BODY',
  'INDEX', 'SEQUENCE', 'SYNONYM', 'QUEUE', 'CLUSTER', 'JAVA SOURCE'
]);
const MAX_SEARCH_TERMS = 20;
const MAX_SEARCH_TERM_LENGTH = 200;

function escapeLikePattern(term) {
  return String(term).toLowerCase().replace(/[\\%_]/g, '\\$&');
}

function buildSafeCachePath(cacheDir, db, owner, suffix) {
  const safeDb = String(db || '').toLowerCase().replace(/[^a-z0-9._-]/g, '');
  const safeOwner = String(owner || '').toLowerCase().replace(/[^a-z0-9_$#-]/g, '');
  if (!safeDb || safeDb === '.' || safeDb === '..' || !safeOwner || safeOwner === '.' || safeOwner === '..') {
    throw new Error('Invalid database or schema identifier for metadata cache');
  }
  const filename = `${safeDb}_${safeOwner}_${suffix}.json`;
  const realCacheDir = fs.realpathSync(cacheDir);
  const targetPath = path.resolve(realCacheDir, filename);
  if (!targetPath.startsWith(realCacheDir + path.sep)) {
    throw new Error('Invalid metadata cache path');
  }
  return { filename, filePath: targetPath };
}

async function searchObjectsInternal(db, args) {
  const { search_terms, object_types } = args;
  const endpoint = endpointList[db];
  if (!endpoint) {
    throw new Error("Requested database was not found");
  }
  const poolAlias = endpoint.poolAlias;

  if (!Array.isArray(search_terms) || search_terms.length === 0) {
    throw new Error('search_terms array is required');
  }
  if (!Array.isArray(object_types) || object_types.length === 0) {
    throw new Error('object_types array is required');
  }

  const validTypes = [...new Set(
    object_types
      .map(t => String(t || '').trim().toUpperCase())
      .filter(t => ALLOWED_SEARCH_OBJECT_TYPES.has(t))
  )];
  if (validTypes.length === 0) {
    throw new Error('At least one valid object_type is required');
  }

  const validTerms = search_terms
    .slice(0, MAX_SEARCH_TERMS)
    .map(t => String(t || '').trim().slice(0, MAX_SEARCH_TERM_LENGTH))
    .filter(Boolean);
  if (validTerms.length === 0) {
    throw new Error('At least one non-empty search term is required');
  }

  const binds = {};
  const typePlaceholders = validTypes.map((type, idx) => {
    const key = `type_${idx}`;
    binds[key] = { dir: oracledb.BIND_IN, type: oracledb.STRING, val: type };
    return `:${key}`;
  }).join(', ');

  const termPlaceholders = validTerms.map((term, idx) => {
    const key = `term_${idx}`;
    binds[key] = { dir: oracledb.BIND_IN, type: oracledb.STRING, val: `%${escapeLikePattern(term)}%` };
    return `:${key}`;
  });

  const searchConditions = termPlaceholders.map(ph => `
    (LOWER(o.object_name) LIKE ${ph} ESCAPE '\\' OR
     LOWER(tc.comments) LIKE ${ph} ESCAPE '\\' OR
     LOWER(cc.comments) LIKE ${ph} ESCAPE '\\')
  `).join(' OR ');

  const rankingLogic = termPlaceholders.map(ph => `
    (CASE WHEN LOWER(o.object_name) LIKE ${ph} ESCAPE '\\' THEN 10 ELSE 0 END) +
    (CASE WHEN LOWER(tc.comments) LIKE ${ph} ESCAPE '\\' THEN 5 ELSE 0 END) +
    (CASE WHEN LOWER(cc.comments) LIKE ${ph} ESCAPE '\\' THEN 1 ELSE 0 END)
  `).join(' + ');

  const sql = `
    SELECT
      o.owner,
      o.object_name as name,
      o.object_type as type,
      tc.comments as table_comments,
      LISTAGG(cc.column_name || ': ' || cc.comments, '; ' ON OVERFLOW TRUNCATE) WITHIN GROUP (ORDER BY cc.column_name) as column_comments,
      SUM(${rankingLogic}) as relevance_score
    FROM
      dba_objects o
    LEFT JOIN
      dba_tab_comments tc ON o.owner = tc.owner AND o.object_name = tc.table_name
    LEFT JOIN
      dba_col_comments cc ON o.owner = cc.owner AND o.object_name = cc.table_name
    WHERE
      o.object_type IN (${typePlaceholders}) AND
      (${searchConditions})
    GROUP BY
      o.owner, o.object_name, o.object_type, tc.comments
    HAVING
      SUM(${rankingLogic}) > 0
    ORDER BY
      relevance_score DESC
    FETCH FIRST 7 ROWS ONLY
  `;
  const result = await dbService.simpleExecute(poolAlias, sql, binds);
  const transformedResult = result.map(row => {
    const newRow = {};
    for (const key in row) {
      newRow[key.toLowerCase()] = row[key];
    }
    if (newRow.relevance_score) {
      newRow.relevance_score = Number(newRow.relevance_score);
    }
    return newRow;
  });

  return transformedResult;
}

/**
 * Express wrapper for searchObjectsInternal
 * Implements POST /mcp/search-objects/:db endpoint.
 * @param {*} req - request
 * @param {*} res - response
 * @param {*} next - next matching route
 */
async function searchObjects(req, res, next) {
  try {
    const db = req.params.db;
    const result = await searchObjectsInternal(db, req.body);
    res.status(200).json(result);
  } catch (err) {
    logger.log('error', `Search failed for ${req.params.db}`);
    logger.log('error', err);
    res.status(err.message === 'Requested database was not found' ? 404 : 503).send(err.message);
    next(err);
  }
}
module.exports.searchObjects = searchObjects;


/**
 * Core function to get object context.
 * @param {object} args - The arguments from the MCP request
 */
async function getContextInternal(args) {
  const { db, owner, type, name, relationship_types, userContext } = args;
  const endpoint = endpointList[db];
  if (!endpoint) {
    throw new Error("Requested database was not found");
  }
  const poolAlias = endpoint.poolAlias;

  const objectDetails = await getObjectDetails(poolAlias, owner, type, name, true);
  if (objectDetails === '404') {
    throw new Error('The specified starting object was not found.');
  }

  // Fetch package/type body if it exists
  if (type === 'PACKAGE' || type === 'TYPE') {
    try {
      const bodyType = type + ' BODY';
      const bodyDetails = await getObjectDetails(poolAlias, owner, bodyType, name, false);
      if (bodyDetails !== '404') {
        // Tag body sections to distinguish them if needed
        const taggedBodyDetails = bodyDetails.map(section => ({
          ...section,
          title: `${section.title} (Body)`
        }));
        objectDetails.push(...taggedBodyDetails);
      }
    } catch (e) {
      logger.log('warn', `Failed to fetch body for ${type} ${owner}.${name}: ${e.message}`);
    }
  }

  let keysToScan = [];
  switch (relationship_types) {
    case 'NONE':
      // No related objects
      return {
        objectDetails: objectDetails,
        relatedObjects: {},
        chatHistory: []
      };
    case 'ALL':
      // All related objects
      keysToScan = ['Foreign Keys', 'Foreign Keys to this Table', 'Used By', 'Uses'];
      break;
    case 'FK':
    default:
      // Only Foreign Key related objects (default behavior)
      keysToScan = ['Foreign Keys', 'Foreign Keys to this Table'];
      break;
  }

  let relatedObjectLinks = [];
  objectDetails.forEach(section => {
    if (keysToScan.includes(section.title) && section.rows) {
      section.rows.forEach(row => {
        if (row.LINK) {
          relatedObjectLinks.push(row.LINK);
        }
      });
    }
  });
  const uniqueLinks = [...new Set(relatedObjectLinks)];

  const relatedObjectsMap = {};
  await Promise.all(
    uniqueLinks.map(async (link) => {
      const [objOwner, objType, objName] = link.split('/');
      const details = await getObjectDetails(poolAlias, objOwner, objType, objName, false);
      if (details !== '404') {
        const key = `${db}.${objOwner}.${objType}.${objName}`;
        relatedObjectsMap[key] = details;
      }
    })
  );

  const contextPayload = {
    objectDetails: objectDetails,
    relatedObjects: relatedObjectsMap,
    chatHistory: []
  };

  try {
    const dependencyIndexer = require('./dependencyIndexer');
    const codeDeps = await dependencyIndexer.getObjectCodeDependencies(db, name, userContext, null, owner);
    if (codeDeps && codeDeps.found) {
      contextPayload.codebaseDependencies = codeDeps.files || [];
      contextPayload.associatedRepo = codeDeps.repoFolder || null;
    }
  } catch (depErr) {
    logger.log('warn', `Failed to get codebase dependencies for ${db}/${name}: ${depErr.message}`);
  }

  return contextPayload;
}

/**
 * Core function to get schema summary.
 * @param {string} db - The database name
 * @param {string} owner - The schema owner
 */
async function getSchemaSummaryInternal(db, owner) {
  const endpoint = endpointList[db];
  if (!endpoint) {
    throw new Error("Requested database was not found");
  }
  const poolAlias = endpoint.poolAlias;
  const registry = sqlStatements[endpoint.dbType];
  const query = registry.statement['SCHEMA-SUMMARY'];

  let params;
  if (endpoint.dbType === 'oracle') {
    params = {
      owner: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: owner.toUpperCase() }
    };
  } else {
    params = {
      owner: { val: owner.toLowerCase() }
    };
  }

  const result = await dbService.simpleExecute(poolAlias, query.sql, params);
  return result.map(row => ({
    name: row.Name,
    type: row.Type,
    rows: row.Rows,
    comments: row.Comments
  }));
}

/**
 * Core function to get schema grants.
 * @param {string} db - The database name
 * @param {string} owner - The schema owner
 */
async function getSchemaGrantsInternal(db, owner) {
  const endpoint = endpointList[db];
  if (!endpoint) {
    throw new Error("Requested database was not found");
  }
  const poolAlias = endpoint.poolAlias;
  const registry = sqlStatements[endpoint.dbType];
  const query = registry.statement['SCHEMA-GRANTS'];

  if (!query) {
    return [];
  }

  let params;
  if (endpoint.dbType === 'oracle') {
    params = {
      owner: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: owner.toUpperCase() }
    };
  } else {
    params = {
      owner: { val: owner.toLowerCase() }
    };
  }

  const result = await dbService.simpleExecute(poolAlias, query.sql, params);
  return result.map(row => ({
    grantee: row.Grantee,
    privilege: row.Privilege,
    admin_option: row['Admin Option']
  }));
}

/**
 * Core function to get objects missing comments in a schema.
 * @param {string} db - The database name
 * @param {string} owner - The schema owner
 * @param {string} wildcard - Optional pattern to filter object names
 */
async function getObjectsMissingCommentsInternal(db, owner, wildcard = '%') {
  const endpoint = endpointList[db];
  if (!endpoint) {
    throw new Error("Requested database was not found");
  }
  const poolAlias = endpoint.poolAlias;
  const registry = sqlStatements[endpoint.dbType];
  const tableQuery = registry.statement['SCHEMA-MISSING-TABLE-COMMENTS'];
  const colQuery = registry.statement['SCHEMA-MISSING-COL-COMMENTS'];

  let params;
  if (endpoint.dbType === 'oracle') {
    params = {
      owner: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: owner.toUpperCase() },
      object_name: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: wildcard.toUpperCase() },
      esc: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: "\\" }
    };
  } else {
    params = {
      owner: { val: owner.toLowerCase() },
      object_name: { val: wildcard.toLowerCase() }
    };
  }

  const [tables, columns] = await Promise.all([
    dbService.simpleExecute(poolAlias, tableQuery.sql, params),
    dbService.simpleExecute(poolAlias, colQuery.sql, params)
  ]);

  return {
    tables: tables.map(row => ({
      name: row.Name,
      type: row.Type
    })),
    columns: columns.map(row => ({
      tableName: row['Table Name'],
      columnName: row['Column Name']
    }))
  };
}

/**
 * Core function to get invalid objects in a schema.
 * @param {string} db - The database name
 * @param {string} owner - The schema owner
 */
async function getSchemaInvalidObjectsInternal(db, owner) {
  const endpoint = endpointList[db];
  if (!endpoint) {
    throw new Error("Requested database was not found");
  }
  const poolAlias = endpoint.poolAlias;
  const registry = sqlStatements[endpoint.dbType];
  const query = registry.statement['SCHEMA-INVALID-OBJECTS'];

  let params;
  if (endpoint.dbType === 'oracle') {
    params = {
      owner: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: owner.toUpperCase() },
      object_name: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: "%" },
      esc: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: "\\" }
    };
  } else {
    params = {
      owner: { val: owner.toLowerCase() },
      object_name: { val: "%" }
    };
  }

  const result = await dbService.simpleExecute(poolAlias, query.sql, params);
  return result.map(row => ({
    type: row.Type,
    name: row.Name,
    line: row.Line,
    error: row.Error
  }));
}

/**
 * Core function to find objects in DBA_OBJECTS.
 * @param {string} db - The database name
 * @param {string} objectName - The name of the object to find
 */
async function findObjectInternal(db, objectName) {
  const endpoint = endpointList[db];
  if (!endpoint) {
    throw new Error("Requested database was not found");
  }
  const poolAlias = endpoint.poolAlias;
  const registry = sqlStatements[endpoint.dbType];
  const query = registry.statement['FIND-DBA-OBJECTS'];

  let params;
  if (endpoint.dbType === 'oracle') {
    params = {
      object_name: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: objectName.toUpperCase() }
    };
  } else {
    params = {
      object_name: { val: objectName }
    };
  }

  return await dbService.simpleExecute(poolAlias, query.sql, params);
}



/**
 * Core function to get database links.
 * @param {string} db - The database name
 */
async function getDbLinksInternal(db) {
  const endpoint = endpointList[db];
  if (!endpoint) {
    throw new Error("Requested database was not found");
  }
  const poolAlias = endpoint.poolAlias;
  const registry = sqlStatements[endpoint.dbType];
  const query = registry.statement['DB-LINKS'];

  if (!query) {
    return [];
  }
  return await dbService.simpleExecute(poolAlias, query.sql, query.params);
}

/**
 * Core function to get schema columns.
 * @param {string} db - The database name
 * @param {string} owner - The schema owner
 */
async function getSchemaColumnsInternal(db, owner, options = {}) {
  const endpoint = endpointList[db];
  if (!endpoint) {
    throw new Error("Requested database was not found");
  }
  const poolAlias = endpoint.poolAlias;
  const registry = sqlStatements[endpoint.dbType];
  const query = registry.statement['SCHEMA-COLUMNS'];

  let params;
  if (endpoint.dbType === 'oracle') {
    params = {
      owner: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: owner.toUpperCase() }
    };
  } else {
    params = {
      owner: { val: owner.toLowerCase() }
    };
  }

  const result = await dbService.simpleExecute(poolAlias, query.sql, params);

  const mappedResult = result.map(row => ({
    tableName: row['Table Name'],
    columnName: row['Column Name'],
    dataType: row['Data Type'],
    length: row['Length'],
    nullable: row['Nullable']
  }));

  // Save results to metadata cache for ERD agent
  try {
    const downloadsBase = process.env.VISULATE_DOWNLOADS || path.resolve(__dirname, '../downloads');
    const cacheDir = path.join(downloadsBase, 'metadata');
    if (!fs.existsSync(cacheDir)) {
      fs.mkdirSync(cacheDir, { recursive: true });
    }
    const { filename, filePath } = buildSafeCachePath(cacheDir, db, owner, 'columns');
    fs.writeFileSync(filePath, JSON.stringify(mappedResult));

    logger.log('info', `Cached ${mappedResult.length} columns to: ${filePath}`);

    // Return a summary for large datasets
    if (mappedResult.length > 50) {
      return {
        count: mappedResult.length,
        owner: owner,
        cacheFile: filename,
        message: `Retrieved ${mappedResult.length} columns. Metadata cached for efficient processing.`
      };
    }
  } catch (fsError) {
    logger.log('error', `Failed to cache schema columns: ${fsError.message}`);
  }

  return mappedResult;
}

async function getSchemaColumns(req, res, next) {
  try {
    const result = await getSchemaColumnsInternal(req.params.db, req.body.owner);
    res.status(200).json(result);
  } catch (err) {
    logger.log('error', `getSchemaColumns failed for ${req.params.db}/${req.body.owner}`);
    logger.log('error', err);
    res.status(err.message === 'Requested database was not found' ? 404 : 503).send(err.message);
    next(err);
  }
}
module.exports.getSchemaColumns = getSchemaColumns;

/**
 * Core function to get schema relationships.
 * @param {string} db - The database name
 * @param {string} owner - The schema owner
 */
async function getSchemaRelationshipsInternal(db, owner, options = {}) {
  const endpoint = endpointList[db];
  if (!endpoint) {
    throw new Error("Requested database was not found");
  }
  const poolAlias = endpoint.poolAlias;
  const registry = sqlStatements[endpoint.dbType];
  const query = registry.statement['SCHEMA-RELATIONSHIPS'];

  let params;
  if (endpoint.dbType === 'oracle') {
    params = {
      owner: { dir: oracledb.BIND_IN, type: oracledb.STRING, val: owner.toUpperCase() }
    };
  } else {
    params = {
      owner: { val: owner.toLowerCase() }
    };
  }

  const result = await dbService.simpleExecute(poolAlias, query.sql, params);

  const mappedResult = result.map(row => ({
    tableName: row['Table Name'],
    constraintName: row['Constraint Name'],
    referencedTable: row['Referenced Table'],
    referencedOwner: row['Referenced Owner']
  }));

  // Save results to metadata cache for ERD agent
  try {
    const downloadsBase = process.env.VISULATE_DOWNLOADS || path.resolve(__dirname, '../downloads');
    const cacheDir = path.join(downloadsBase, 'metadata');
    if (!fs.existsSync(cacheDir)) {
      fs.mkdirSync(cacheDir, { recursive: true });
    }
    const { filename, filePath } = buildSafeCachePath(cacheDir, db, owner, 'relationships');
    fs.writeFileSync(filePath, JSON.stringify(mappedResult));

    logger.log('info', `Cached ${mappedResult.length} relationships to: ${filePath}`);

    // Return a summary for large datasets
    if (mappedResult.length > 30) {
      return {
        count: mappedResult.length,
        owner: owner,
        cacheFile: filename,
        message: `Retrieved ${mappedResult.length} relationships. Metadata cached.`
      };
    }
  } catch (fsError) {
    logger.log('error', `Failed to cache schema relationships: ${fsError.message}`);
  }

  return mappedResult;
}

/**
 * Express wrapper for getSchemaSummaryInternal
 * Implements POST /mcp/schema-summary/:db endpoint
 * @param {*} req - request
 * @param {*} res - response
 * @param {*} next - next matching route
 */
async function getSchemaSummary(req, res, next) {
  try {
    const result = await getSchemaSummaryInternal(req.params.db, req.body.owner);
    res.status(200).json(result);
  } catch (err) {
    logger.log('error', `getSchemaSummary failed for ${req.params.db}/${req.body.owner}`);
    logger.log('error', err);
    res.status(err.message === 'Requested database was not found' ? 404 : 503).send(err.message);
    next(err);
  }
}
module.exports.getSchemaSummary = getSchemaSummary;

async function getSchemaRelationships(req, res, next) {
  try {
    const result = await getSchemaRelationshipsInternal(req.params.db, req.body.owner);
    res.status(200).json(result);
  } catch (err) {
    logger.log('error', `getSchemaRelationships failed for ${req.params.db}/${req.body.owner}`);
    logger.log('error', err);
    res.status(err.message === 'Requested database was not found' ? 404 : 503).send(err.message);
    next(err);
  }
}
module.exports.getSchemaRelationships = getSchemaRelationships;

/**
 * Express wrapper for getContextInternal
   * Implements POST /mcp/context/:db endpoint
   * @param {*} req - request
   * @param {*} res - response
   * @param {*} next - next matching route
   */
async function getContext(req, res, next) {
  try {
    const result = await getContextInternal({ ...req.params, ...req.body, userContext: req.userContext });
    if (req.query.template) {
      try {
        const templateResult = await templateEngine.applyTemplate('context', result, req);
        if (typeof (templateResult) === "string") { res.type('txt'); }
        res.status(200).send(templateResult);
      } catch (err) {
        logger.log('error', `Template application failed for ${req.query.template}`);
        logger.log('error', err);
        res.status(404).send(err);
        next(err);
      }
    } else {
      res.status(200).json(result);
    }
  } catch (err) {
    logger.log('error', `getContext failed for ${req.params.db}/${req.body.owner}/${req.body.type}/${req.body.name}`);
    logger.log('error', err);
    res.status(err.message === 'The specified starting object was not found.' ? 404 : 503).send(err.message);
    next(err);
  }
}
module.exports.getContext = getContext;

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const mcpRequestUserStorage = new AsyncLocalStorage();
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const { randomUUID } = require('node:crypto');

// #############################################################################
// SECTION: Entry Point for MCP Clients
// #############################################################################

// In-memory session store for MCP connections
const mcpSessions = {};

// Keep-alive mechanism for SSE connections
const KEEP_ALIVE_INTERVAL_MS = 25000; // Send keep-alive every 25 seconds (before 30s timeout)
const KEEP_ALIVE_TIMEOUT_CHECK_MS = 5000; // Check connection health every 5 seconds
const sseConnections = new Map(); // Track active SSE connections and their keep-alive intervals

// Connection limits and resource management
// Connection limits and resource management
const MAX_CONCURRENT_SESSIONS = 500; // Maximum number of concurrent MCP sessions
const MAX_SSE_CONNECTIONS = 200; // Maximum number of active SSE connections with keep-alive
const SESSION_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours idle timeout for permanent agent sidecars
const SSE_CONNECTION_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours for SSE connections

// Periodic cleanup of stale sessions (run every 2 minutes for better resource management)
setInterval(() => {
  const now = Date.now();
  let cleanedSessions = 0;
  let cleanedSSEConnections = 0;

  logger.log('debug', `Starting periodic cleanup - Sessions: ${Object.keys(mcpSessions).length}, SSE connections: ${sseConnections.size}`);

  // Clean up stale sessions
  Object.keys(mcpSessions).forEach(sessionId => {
    const session = mcpSessions[sessionId];
    if (!session || !session.transport || session.transport.closed) {
      cleanupSession(sessionId);
      cleanedSessions++;
      return;
    }

    // Check for idle timeout
    const lastActivity = session.lastActivity || session.createdAt;
    const idleTime = now - lastActivity.getTime();

    if (idleTime > SESSION_IDLE_TIMEOUT_MS) {
      logger.log('info', `Session ${sessionId} idle for ${Math.round(idleTime / 60000)} minutes, cleaning up`);
      cleanupSession(sessionId);
      cleanedSessions++;
    }
  });

  // Clean up stale SSE connections (additional safety check)
  sseConnections.forEach((connection, sessionId) => {
    if (!mcpSessions[sessionId] ||
      (connection.res && connection.res.writableEnded) ||
      (connection.startTime && (now - connection.startTime) > SSE_CONNECTION_TIMEOUT_MS)) {
      cleanupSSEConnection(sessionId);
      cleanedSSEConnections++;
    }
  });

  if (cleanedSessions > 0 || cleanedSSEConnections > 0) {
    logger.log('info', `Periodic cleanup completed - Cleaned ${cleanedSessions} sessions, ${cleanedSSEConnections} SSE connections`);
  }

  logger.log('debug', `After cleanup - Sessions: ${Object.keys(mcpSessions).length}, SSE connections: ${sseConnections.size}`);
}, 2 * 60 * 1000).unref(); // Run every 2 minutes without blocking graceful exit

// Function to check and enforce connection limits
function enforceConnectionLimits() {
  const totalSessions = Object.keys(mcpSessions).length;
  const totalSSEConnections = sseConnections.size;

  logger.log('debug', `Current sessions: ${totalSessions}/${MAX_CONCURRENT_SESSIONS}, SSE connections: ${totalSSEConnections}/${MAX_SSE_CONNECTIONS}`);

  // If we're at the session limit, remove the oldest inactive session
  if (totalSessions >= MAX_CONCURRENT_SESSIONS) {
    let oldestSession = null;
    let oldestTime = Date.now();

    Object.entries(mcpSessions).forEach(([sessionId, session]) => {
      const lastActivity = session.lastActivity || session.createdAt;
      if (lastActivity < oldestTime) {
        oldestTime = lastActivity;
        oldestSession = sessionId;
      }
    });

    if (oldestSession) {
      logger.log('info', `Removing oldest session ${oldestSession} to make room for new connection`);
      cleanupSession(oldestSession);
    }
  }

  // If we're at the SSE connection limit, remove the oldest SSE connection
  if (totalSSEConnections >= MAX_SSE_CONNECTIONS) {
    const oldestConnection = Array.from(sseConnections.keys())[0]; // Map maintains insertion order
    if (oldestConnection) {
      logger.log('info', `Removing oldest SSE connection ${oldestConnection} to make room for new connection`);
      cleanupSSEConnection(oldestConnection);
    }
  }
}

// Function to clean up a specific session
function cleanupSession(sessionId) {
  // Clean up keep-alive interval first
  cleanupSSEConnection(sessionId);

  // Clean up session
  if (mcpSessions[sessionId]) {
    delete mcpSessions[sessionId];
    logger.log('info', `Cleaned up session ${sessionId}`);
  }
}

// Function to clean up a specific SSE connection
function cleanupSSEConnection(sessionId) {
  const connection = sseConnections.get(sessionId);
  if (connection && connection.intervalId) {
    clearInterval(connection.intervalId);
    sseConnections.delete(sessionId);
    logger.log('info', `Cleaned up SSE connection ${sessionId}`);
  }
}

// Function to start keep-alive mechanism for SSE connections
function startKeepAlive(sessionId, transport, res, isSSE = true) {
  // Only start keep-alive for SSE connections (GET requests)
  if (!res || !isSSE) {
    logger.log('debug', `Skipping keep-alive for session ${sessionId} - not an SSE connection`);
    return;
  }

  // Check if we're already at the SSE connection limit
  if (sseConnections.size >= MAX_SSE_CONNECTIONS) {
    logger.log('warn', `SSE connection limit reached (${MAX_SSE_CONNECTIONS}), not starting keep-alive for session ${sessionId}`);
    return;
  }

  logger.log('info', `Starting keep-alive for SSE session ${sessionId} (${sseConnections.size + 1}/${MAX_SSE_CONNECTIONS})`);

  const startTime = Date.now();
  let consecutiveErrors = 0;
  const maxConsecutiveErrors = 3;

  const intervalId = setInterval(() => {
    try {
      // Check if connection has exceeded timeout
      if (Date.now() - startTime > SSE_CONNECTION_TIMEOUT_MS) {
        logger.log('info', `SSE connection ${sessionId} exceeded timeout, cleaning up`);
        clearInterval(intervalId);
        sseConnections.delete(sessionId);
        return;
      }

      // Additional safety checks
      if (!sseConnections.has(sessionId)) {
        logger.log('debug', `SSE connection ${sessionId} no longer tracked, stopping keep-alive`);
        clearInterval(intervalId);
        return;
      }

      if (!mcpSessions[sessionId]) {
        logger.log('debug', `Session ${sessionId} no longer exists, stopping keep-alive`);
        clearInterval(intervalId);
        sseConnections.delete(sessionId);
        return;
      }

      // Check if response is still writable
      if (res.writableEnded || res.destroyed) {
        logger.log('info', `Response for session ${sessionId} is no longer writable, cleaning up`);
        clearInterval(intervalId);
        sseConnections.delete(sessionId);
        return;
      }

      // Update last activity time
      if (mcpSessions[sessionId]) {
        mcpSessions[sessionId].lastActivity = new Date();
      }

      // Send SSE keep-alive comment (this is the standard SSE keep-alive format)
      res.write(': keepalive\n\n');
      logger.log('debug', `Sent keep-alive for session ${sessionId}`);

      // Update connection health info
      const connection = sseConnections.get(sessionId);
      if (connection) {
        connection.lastKeepAlive = Date.now();
        connection.errorCount = 0;
      }

      // Reset error counter on successful write
      consecutiveErrors = 0;

    } catch (error) {
      consecutiveErrors++;

      // Update connection health info
      const connection = sseConnections.get(sessionId);
      if (connection) {
        connection.errorCount = (connection.errorCount || 0) + 1;
      }

      logger.log('error', `Keep-alive error for session ${sessionId} (${consecutiveErrors}/${maxConsecutiveErrors}): ${error.message}`);

      // If we've hit too many consecutive errors, give up
      if (consecutiveErrors >= maxConsecutiveErrors) {
        logger.log('error', `Too many consecutive keep-alive errors for session ${sessionId}, cleaning up`);
        clearInterval(intervalId);
        sseConnections.delete(sessionId);
        return;
      }

      // For recoverable errors (like EPIPE), we'll try again next interval
      if (error.code === 'EPIPE' || error.code === 'ECONNRESET') {
        logger.log('warn', `Recoverable connection error for session ${sessionId}, will retry`);
      } else {
        // For non-recoverable errors, clean up immediately
        logger.log('error', `Non-recoverable error for session ${sessionId}, cleaning up`);
        clearInterval(intervalId);
        sseConnections.delete(sessionId);
      }
    }
  }, KEEP_ALIVE_INTERVAL_MS);

  // Store connection details with start time and health info
  sseConnections.set(sessionId, {
    res,
    intervalId,
    transport,
    startTime,
    lastKeepAlive: Date.now(),
    errorCount: 0
  });
}

// Factory function to create a new MCP server instance
function createMcpServer() {
  const server = new McpServer({
    name: 'visulate-for-oracle',
    version: '2.0.0',
    capabilities: {
      tools: { listChanged: true },
    }
  });

  // Register the search objects tool
  server.tool(
    'searchObjects',
    'Search Oracle database objects matching a natural language query',
    {
      db: z.string().describe("The database to search in (e.g., 'pdb21')."),
      search_terms: z.array(z.string()).describe("Keywords extracted from the user's query."),
      object_types: z.array(z.string()).describe("A list of object types to search for. For example, ['TABLE', 'VIEW']"),
    },
    async ({ db, search_terms, object_types }) => {
      try {
        const result = await searchObjectsInternal(db, { search_terms, object_types });
        return {
          content: [
            { type: 'text', text: JSON.stringify(result, null, 2) }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP searchObjects tool failed: ${error.message}`);
        logger.log('error', error.stack);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ error: error.message, type: 'searchObjectsError' }, null, 2) }
          ]
        };
      }
    },
  );

  server.tool(
    'getContext',
    'Get detailed context for a specific Oracle database object',
    {
      db: z.string().describe("The database where the object resides."),
      owner: z.string().describe("The database schema/owner of the database object."),
      name: z.string().describe("The name of the database object."),
      type: z.string().describe("The type of the database object."),
    },
    async ({ db, owner, name, type, relationship_types = 'FK', format = 'FORMATTED' }) => {
      try {
        const result = await getContextInternal({ db, owner, name, type, relationship_types });

        // Apply formatting based on format parameter
        if (format === 'FORMATTED') {
          try {
            // Create a mock request object for template engine
            const mockReq = {
              query: { template: 'ai-context.hbs' },
              headers: { host: 'localhost' },
              protocol: 'http',
              get: function (name) {
                if (name === 'host') return this.headers.host;
                return '';
              }
            };

            const templateResult = await templateEngine.applyTemplate('context', result, mockReq);
            // Return as text if template returns a string, otherwise JSON
            if (typeof templateResult === "string") {
              return {
                content: [
                  { type: 'text', text: templateResult }
                ]
              };
            } else {
              return {
                content: [
                  { type: 'text', text: JSON.stringify(templateResult, null, 2) }
                ]
              };
            }
          } catch (templateError) {
            logger.log('error', `Template application failed for ai-context.hbs: ${templateError.message}`);
            return {
              content: [
                { type: 'text', text: JSON.stringify({ error: `Template error: ${templateError.message}`, type: 'templateError' }, null, 2) }
              ]
            };
          }
        }

        // RAW format - return JSON response
        return {
          content: [
            { type: 'text', text: JSON.stringify(result, null, 2) }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP getContext tool failed: ${error.message}`);
        logger.log('error', error.stack);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ error: error.message, type: 'getContextError' }, null, 2) }
          ]
        };
      }
    },
  );

  server.tool(
    'getSchemaSummary',
    'Get a high-level summary of all tables and views in a schema, including their comments.',
    {
      db: z.string().describe("The database where the schema resides."),
      owner: z.string().describe("The name of the schema to summarize."),
    },
    async ({ db, owner }) => {
      try {
        const result = await getSchemaSummaryInternal(db, owner);
        return {
          content: [
            { type: 'text', text: JSON.stringify(result, null, 2) }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP getSchemaSummary tool failed: ${error.message}`);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ error: error.message, type: 'getSchemaSummaryError' }, null, 2) }
          ]
        };
      }
    },
  );

  server.tool(
    'getSchemaGrants',
    'Get system, role, and object privileges granted to a schema.',
    {
      db: z.string().describe("The database where the schema resides."),
      owner: z.string().describe("The name of the schema to analyze."),
    },
    async ({ db, owner }) => {
      try {
        const result = await getSchemaGrantsInternal(db, owner);
        return {
          content: [
            { type: 'text', text: JSON.stringify(result, null, 2) }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP getSchemaGrants tool failed: ${error.message}`);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ error: error.message, type: 'getSchemaGrantsError' }, null, 2) }
          ]
        };
      }
    },
  );

  server.tool(
    'compareEntities',
    'Universally compares database entities at any level (Database, Schema, Object) and generates a diff report.',
    {
      sourceDb: z.string().describe("The source database endpoint (e.g., vis25adb)."),
      sourceOwner: z.string().optional().describe("For schema/object comparison, the source schema owner."),
      sourceType: z.string().optional().describe("For object comparison, the source object type."),
      sourceName: z.string().optional().describe("For object comparison, the source object name."),
      targetDb: z.string().describe("The target database endpoint (e.g., pdb21)."),
      targetOwner: z.string().optional().describe("For schema/object comparison, the target schema owner."),
      targetType: z.string().optional().describe("For object comparison, the target object type."),
      targetName: z.string().optional().describe("For object comparison, the target object name."),
      username: z.string().optional().describe("Optional authenticated username for user-scoped memory repositories.")
    },
    async ({ sourceDb, sourceOwner, sourceType, sourceName, targetDb, targetOwner, targetType, targetName, username }) => {
      try {
        const sourceReq = { db: sourceDb, owner: sourceOwner, type: sourceType, name: sourceName };
        const targetReq = { db: targetDb, owner: targetOwner, type: targetType, name: targetName };
        const reqUserContext = mcpRequestUserStorage.getStore() || (username ? { username } : null);
        const result = await compareEntities(sourceReq, targetReq, reqUserContext);
        return {
          content: [
            { type: 'text', text: JSON.stringify(result, null, 2) }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP compareEntities tool failed: ${error.message}`);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ error: error.message, type: 'compareEntitiesError' }, null, 2) }
          ]
        };
      }
    },
  );

  server.tool(
    'getSchemaMigrationMetadata',
    'Collect deterministic schema migration metadata (objects, columns, table row counts & sizes, invalid objects, DB links, and missing comment count) for a database schema.',
    {
      db: z.string().describe("Database endpoint identifier (e.g., pdb22)."),
      owner: z.string().describe("Schema owner to inspect (e.g., RNTMGR2).")
    },
    async ({ db, owner }) => {
      try {
        const result = await modernizationService.collectSchemaMigrationSummary(db, owner);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2)
            }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP getSchemaMigrationMetadata tool failed: ${error.message}`);
        return { content: [{ type: 'text', text: JSON.stringify({ error: error.message }, null, 2) }] };
      }
    },
  );

  server.tool(
    'getSchemaRelationships',
    'Get all foreign key relationships in a schema.',
    {
      db: z.string().describe("The database where the schema resides."),
      owner: z.string().describe("The name of the schema to analyze."),
      session_id: z.string().optional().describe("The current session ID for metadata storage.")
    },
    async ({ db, owner, session_id }) => {
      try {
        const result = await getSchemaRelationshipsInternal(db, owner, { sessionId: session_id });
        return {
          content: [
            { type: 'text', text: JSON.stringify(result, null, 2) }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP getSchemaRelationships tool failed: ${error.message}`);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ error: error.message, type: 'getSchemaRelationshipsError' }, null, 2) }
          ]
        };
      }
    },
  );

  server.tool(
    'getSchemaColumns',
    'Get all column definitions for all tables in a schema.',
    {
      db: z.string().describe("The database where the schema resides."),
      owner: z.string().describe("The name of the schema to analyze."),
      session_id: z.string().optional().describe("The current session ID for metadata storage.")
    },
    async ({ db, owner, session_id }) => {
      try {
        const result = await getSchemaColumnsInternal(db, owner, { sessionId: session_id });
        return {
          content: [
            { type: 'text', text: JSON.stringify(result, null, 2) }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP getSchemaColumns tool failed: ${error.message}`);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ error: error.message, type: 'getSchemaColumnsError' }, null, 2) }
          ]
        };
      }
    },
  );
  server.tool(
    'getObjectsMissingComments',
    'Get tables, views and columns that are missing comments in a schema.',
    {
      db: z.string().describe("The database where the schema resides."),
      owner: z.string().describe("The name of the schema to analyze."),
      wildcard: z.string().optional().describe("Optional pattern to filter object names (default: '%').")
    },
    async ({ db, owner, wildcard }) => {
      try {
        const result = await getObjectsMissingCommentsInternal(db, owner, wildcard);
        return {
          content: [
            { type: 'text', text: JSON.stringify(result, null, 2) }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP getObjectsMissingComments tool failed: ${error.message}`);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ error: error.message, type: 'getObjectsMissingCommentsError' }, null, 2) }
          ]
        };
      }
    },
  );

  server.tool(
    'getSchemaInvalidObjects',
    'Get a list of all invalid objects in a schema along with their error messages.',
    {
      db: z.string().describe("The database where the schema resides."),
      owner: z.string().describe("The name of the schema to analyze.")
    },
    async ({ db, owner }) => {
      try {
        const result = await getSchemaInvalidObjectsInternal(db, owner);
        return {
          content: [
            { type: 'text', text: JSON.stringify(result, null, 2) }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP getSchemaInvalidObjects tool failed: ${error.message}`);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ error: error.message, type: 'getSchemaInvalidObjectsError' }, null, 2) }
          ]
        };
      }
    },
  );

  server.tool(
    'findObject',
    'Search for a specific object by name in the database registry (DBA_OBJECTS).',
    {
      db: z.string().describe("The database to search in."),
      name: z.string().describe("The name of the object to find.")
    },
    async ({ db, name }) => {
      try {
        const result = await findObjectInternal(db, name);
        return {
          content: [
            { type: 'text', text: JSON.stringify(result, null, 2) }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP findObject tool failed: ${error.message}`);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ error: error.message, type: 'findObjectError' }, null, 2) }
          ]
        };
      }
    },
  );

  server.tool(
    'getDbLinks',
    'Get a list of all database links in the database.',
    {
      db: z.string().describe("The database to query.")
    },
    async ({ db }) => {
      try {
        const result = await getDbLinksInternal(db);
        return {
          content: [
            { type: 'text', text: JSON.stringify(result, null, 2) }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP getDbLinks tool failed: ${error.message}`);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ error: error.message, type: 'getDbLinksError' }, null, 2) }
          ]
        };
      }
    },
  );

  server.tool(
    'generativeAI',
    'Use Google Gemini AI to answer questions about Oracle database objects. This tool should be used when you have a large context object that needs to be processed by AI, especially when the context exceeds token limits for direct processing.',
    {
      message: z.string().describe("The user's question or prompt about the database object."),
      context: z.any().describe("The context object containing objectDetails, relatedObjects, and chatHistory. This can handle large contexts that exceed normal token limits.")
    },
    async ({ message, context }) => {
      try {
        const result = await generativeAIInternal({ message, context });
        return {
          content: [
            { type: 'text', text: result }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP generativeAI tool failed: ${error.message}`);
        logger.log('error', error.stack);

        // Provide detailed error response based on error type
        let errorMessage = `Error: ${error.message}`;
        let errorType = 'generalError';

        if (error.status === 503) {
          errorMessage = `Google Gemini API is currently unavailable (503 Service Unavailable). This is typically a temporary issue. Please try again in a few moments.`;
          errorType = 'apiUnavailable';
        } else if (error.status === 429) {
          errorMessage = `Google Gemini API rate limit exceeded. Please wait a moment before trying again.`;
          errorType = 'rateLimited';
        } else if (error.status === 401) {
          errorMessage = `Google AI API key authentication failed. Please check your API key configuration.`;
          errorType = 'authenticationError';
        } else if (error.message && error.message.includes('timeout')) {
          errorMessage = `Request timed out while processing your query. This might be due to a large context or temporary service issues. Please try with a shorter query or try again later.`;
          errorType = 'timeoutError';
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: errorMessage,
                type: errorType,
                retryable: ['apiUnavailable', 'rateLimited', 'timeoutError'].includes(errorType),
                timestamp: new Date().toISOString()
              }, null, 2)
            }
          ]
        };
      }
    },
  );

  server.tool(
    'getCodebaseDependencies',
    'Get codebase files and repository dependencies for a given database object. Returns matching source code files that reference or depend on the database object across repositories associated with the database.',
    {
      db: z.string().describe("The database where the object resides."),
      name: z.string().describe("The name of the database object (e.g. table, package, view)."),
      owner: z.string().optional().describe("Optional schema owner."),
      repo: z.string().optional().describe("Optional specific repository folder name.")
    },
    async ({ db, name, owner, repo }) => {
      try {
        const dependencyIndexer = require('./dependencyIndexer');
        const result = await dependencyIndexer.getObjectCodeDependencies(db, name, null, repo, owner);
        return {
          content: [
            { type: 'text', text: JSON.stringify(result, null, 2) }
          ]
        };
      } catch (error) {
        logger.log('error', `MCP getCodebaseDependencies tool failed: ${error.message}`);
        return {
          content: [
            { type: 'text', text: JSON.stringify({ error: error.message, found: false }, null, 2) }
          ]
        };
      }
    }
  );

  return server;
}

async function handleMcpRequest(req, res, next) {
  try {
    const sessionIdHeader = req.headers['mcp-session-id'] || req.query.sessionId;
    let sessionEntry = null;

    // Log the request details for debugging
    logger.log('debug', `MCP ${req.method} request, session: ${sessionIdHeader || 'none'}, body method: ${req.body?.method || 'none'}`);

    // Clean up any expired or invalid sessions before processing
    Object.keys(mcpSessions).forEach(sessionId => {
      const session = mcpSessions[sessionId];
      if (!session || !session.transport || session.transport.closed) {
        logger.log('info', `Cleaning up invalid session ${sessionId}`);
        delete mcpSessions[sessionId];
      }
    });

    // Handle GET and DELETE requests (for SSE and session termination)
    if (req.method === 'GET' || req.method === 'DELETE') {
      if (!sessionIdHeader || !mcpSessions[sessionIdHeader]) {
        res.status(400).send('Invalid or missing session ID');
        return;
      }
      const { transport } = mcpSessions[sessionIdHeader];

      // Add validation to ensure transport is still active
      if (!transport || transport.closed) {
        logger.log('error', `Transport is closed or invalid for session ${sessionIdHeader}`);
        res.status(410).send('Session transport is no longer available');
        // Clean up the invalid session
        cleanupSession(sessionIdHeader);
        return;
      }

      // Start keep-alive for GET requests (SSE connections) if not already started
      if (req.method === 'GET' && !sseConnections.has(sessionIdHeader)) {
        startKeepAlive(sessionIdHeader, transport, res, true);
      }

      try {
        await mcpSessionStore.run(sessionIdHeader, () => transport.handleRequest(req, res));
      } catch (transportError) {
        logger.log('error', `Transport handleRequest failed for ${req.method} ${sessionIdHeader}: ${transportError.message}`);
        logger.log('error', transportError.stack);
        if (!res.headersSent) {
          res.status(500).send('Transport error occurred');
        }
        // Clean up the problematic session
        cleanupSession(sessionIdHeader);
        throw transportError;
      }
      return;
    }

    // Handle POST requests
    // Case 1: Existing session found
    if (sessionIdHeader && mcpSessions[sessionIdHeader]) {
      sessionEntry = mcpSessions[sessionIdHeader];
      // Update last activity time
      sessionEntry.lastActivity = new Date();

      // Case 2: Initialization request → create new transport + server
      // We allow initialization if the session doesn't exist yet, even if a session ID was provided
    } else if (req.body && req.body.method === 'initialize') {
      // Enforce connection limits before creating new session
      enforceConnectionLimits();

      const newSessionId = sessionIdHeader || randomUUID();

      // Create a new transport for this session
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => newSessionId,
        onsessioninitialized: (sid) => {
          // Store the Transport and Server instance once session is initialized
          logger.log('info', `MCP session initialized: ${sid}`);
          mcpSessions[sid] = {
            server,
            transport,
            createdAt: new Date(),
            lastActivity: new Date()
          };

          // Start keep-alive mechanism for SSE connections
          // Note: res is from the outer scope, and this is an initialization request (likely GET for SSE)
          startKeepAlive(sid, transport, res, true);
        }
      });

      // When this transport closes, clean up the session entry
      transport.onclose = () => {
        const sessionId = transport.sessionId;
        logger.log('info', `MCP transport closed for session ${sessionId}`);
        cleanupSession(sessionId);
      };

      // Add error handler for transport errors
      transport.onerror = (error) => {
        const sessionId = transport.sessionId;
        logger.log('error', `MCP transport error for session ${sessionId}: ${error?.message || 'Unknown error'}`);
        if (error?.stack) {
          logger.log('error', error.stack);
        }
        cleanupSession(sessionId);
      };

      // Create and configure the new McpServer
      const server = createMcpServer();
      await server.connect(transport);

      // Store the session with metadata
      mcpSessions[newSessionId] = {
        server,
        transport,
        createdAt: new Date(),
        lastActivity: new Date()
      };
      sessionEntry = mcpSessions[newSessionId];
      logger.log('info', `Created new MCP session: ${newSessionId}`);

      // Add response close event handler for proper cleanup
      res.on('close', () => {
        logger.log('info', `Response closed for session ${newSessionId}`);
        cleanupSSEConnection(newSessionId);
      });

    } else {
      // Neither a valid session nor an initialize request → return error
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
        id: null
      });
      return;
    }

    // Forward the request to the transport of the retrieved/created session
    // Add validation to ensure transport is still active
    if (!sessionEntry.transport || sessionEntry.transport.closed) {
      logger.log('error', `Transport is closed or invalid for session ${sessionEntry.transport?.sessionId || 'unknown'}`);
      res.status(410).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Session transport is no longer available' },
        id: req.body?.id || null
      });
      // Clean up the invalid session
      if (sessionEntry.transport?.sessionId) {
        cleanupSession(sessionEntry.transport.sessionId);
      }
      return;
    }

    try {
      const mcpUserContext = req.userContext || (req.user ? { username: req.user.username || req.user.id || req.user.sub || req.user } : null);
      await mcpRequestUserStorage.run(mcpUserContext, () =>
        sessionEntry.transport.handleRequest(req, res, req.body)
      );
    } catch (transportError) {
      logger.log('error', `Transport handleRequest failed for POST ${sessionEntry.transport?.sessionId || 'unknown'}: ${transportError.message}`);
      logger.log('error', transportError.stack);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32002, message: 'Transport error occurred during request processing' },
          id: req.body?.id || null
        });
      }
      // Clean up the problematic session
      if (sessionEntry.transport?.sessionId) {
        cleanupSession(sessionEntry.transport.sessionId);
      }
      throw transportError;
    }

  } catch (err) {
    logger.log('error', `MCP Request Error: ${err.message}`);
    logger.log('error', err.stack);
    if (!res.headersSent) {
      res.status(500).send('An internal error occurred in the MCP server.');
    }
    next(err);
  }
}
module.exports.handleMcpRequest = handleMcpRequest;

/**
 * Get MCP server session statistics for monitoring
 * @param {*} req - request
 * @param {*} res - response
 */
function getMcpStats(req, res) {
  const now = Date.now();
  const sessionStats = {
    totalSessions: Object.keys(mcpSessions).length,
    maxSessions: MAX_CONCURRENT_SESSIONS,
    totalSSEConnections: sseConnections.size,
    maxSSEConnections: MAX_SSE_CONNECTIONS,
    sessionDetails: [],
    sseConnectionDetails: []
  };

  // Session details
  Object.entries(mcpSessions).forEach(([sessionId, session]) => {
    const lastActivity = session.lastActivity || session.createdAt;
    const idleTime = now - lastActivity.getTime();
    sessionStats.sessionDetails.push({
      sessionId: sessionId.substring(0, 8) + '...', // Truncate for privacy
      createdAt: session.createdAt,
      lastActivity: lastActivity,
      idleTimeMinutes: Math.round(idleTime / 60000),
      hasTransport: !!session.transport,
      transportClosed: session.transport?.closed || false
    });
  });

  // SSE connection details
  sseConnections.forEach((connection, sessionId) => {
    const uptime = connection.startTime ? now - connection.startTime : 0;
    const timeSinceLastKeepAlive = connection.lastKeepAlive ? now - connection.lastKeepAlive : 0;
    sessionStats.sseConnectionDetails.push({
      sessionId: sessionId.substring(0, 8) + '...', // Truncate for privacy
      uptimeMinutes: Math.round(uptime / 60000),
      hasResponse: !!connection.res,
      responseWritable: connection.res ? !connection.res.writableEnded : false,
      lastKeepAliveSecondsAgo: Math.round(timeSinceLastKeepAlive / 1000),
      errorCount: connection.errorCount || 0,
      healthy: connection.res && !connection.res.writableEnded && timeSinceLastKeepAlive < KEEP_ALIVE_INTERVAL_MS * 2
    });
  });

  res.status(200).json(sessionStats);
}
module.exports.getMcpStats = getMcpStats;
module.exports.searchObjectsInternal = searchObjectsInternal;
