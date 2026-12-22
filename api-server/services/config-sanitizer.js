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
const net = require('net');
const logger = require('./logger.js');
const dbConstants = require('../config/db-constants');
const rawTimeout = dbConstants.DEFAULT_CONNECT_TIMEOUT_MS || dbConstants.values?.defaultConnectTimeoutMs;
const parsedTimeout = parseInt(
  process.env.ENDPOINT_VALIDATION_TIMEOUT_MS || process.env.DB_CONNECT_TIMEOUT_MS || '',
  10
);
const DEFAULT_CONNECT_TIMEOUT_MS = Number.isFinite(rawTimeout) && rawTimeout > 0
  ? rawTimeout
  : (Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 10000);

const OracleProvider = require('./providers/oracle-provider');
const PostgresProvider = require('./providers/postgres-provider');
const { buildOracleTlsConnectString } = require('./credential-resolver');

const providers = {
  oracle: new OracleProvider(),
  postgres: new PostgresProvider()
};

/**
 * Extracts host and port from an Oracle or Postgres connect string.
 * Supports Easy Connect ('host:port/service'), standard host/db ('host/db'), and TNS descriptors.
 */
function extractHostAndPort(connectString, defaultPort = 1521) {
  if (!connectString || typeof connectString !== 'string') return null;
  const str = connectString.trim();
  const effectiveDefaultPort = (/^tcps:\/\//i.test(str) || /PROTOCOL\s*=\s*TCPS/i.test(str)) ? 2484 : defaultPort;

  // TNS descriptor: e.g. (DESCRIPTION=(ADDRESS=(PROTOCOL=TCPS)(HOST=sales)(PORT=2484))...)
  if (str.includes('(')) {
    const hostMatch = str.match(/HOST\s*=\s*([^)\s]+)/i);
    const portMatch = str.match(/PORT\s*=\s*([^)\s]+)/i);
    if (hostMatch) {
      return { host: hostMatch[1], port: parseInt(portMatch ? portMatch[1] : effectiveDefaultPort, 10) };
    }
    return null;
  }

  // Easy Connect or standard URL: tcps://host:port/service, host:port/service, //host:port/service, or host/db
  const m = str.match(/^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)?([^:/?#]+)(?::(\d+))?(?:\/|\?|$)/i);
  if (m) {
    // Plain TNS alias without host/port/slash (e.g. vis25adb_tp) should not be TCP-probed as hostname
    if (!str.includes(':') && !str.includes('/')) {
      return null;
    }
    return { host: m[1], port: parseInt(m[2] || effectiveDefaultPort, 10) };
  }
  return null;
}

/**
 * Performs a lightweight TCP connection check with a strict timeout before handing over to the C-driver.
 * This prevents the ODPI-C native driver from hanging or segfaulting in the background when the host is unreachable.
 */
function isTcpPortReachable(host, port, timeoutMs) {
  const safeTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_CONNECT_TIMEOUT_MS;
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    socket.setTimeout(safeTimeout);

    socket.on('connect', () => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(true);
      }
    });

    socket.on('timeout', () => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(false);
      }
    });

    socket.on('error', () => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(false);
      }
    });

    try {
      socket.connect(port, host);
    } catch (_) {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(false);
      }
    }
  });
}

/**
 * Validates whether an endpoint's connect string is structurally valid and can be reached.
 * Does not hardcode any placeholder values or strings.
 *
 * @param {object} endpoint - Endpoint configuration object
 * @param {number} [timeoutMs=DEFAULT_CONNECT_TIMEOUT_MS] - Connection timeout in milliseconds
 * @returns {Promise<boolean>} True if connect string is valid and reachable, false otherwise
 */
async function validateConnectString(endpoint, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS) {
  const safeTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_CONNECT_TIMEOUT_MS;
  if (!endpoint || !endpoint.namespace || !endpoint.connect) {
    return false;
  }
  const connect = endpoint.connect;
  if (!connect.connectString || typeof connect.connectString !== 'string' || !connect.connectString.trim()) {
    return false;
  }

  const dbType = (connect.dbType || 'oracle').toLowerCase();
  const provider = providers[dbType];
  if (!provider) {
    logger.log('warn', `Unknown database type '${dbType}' for endpoint ${endpoint.namespace}`);
    return false;
  }

  // Pre-flight TCP reachability check: if host/port can't be reached within timeoutMs,
  // do not invoke the native driver (avoids native ODPI-C background worker thread segfaults on exit).
  const effectiveConnectString = dbType === 'oracle'
    ? buildOracleTlsConnectString(connect.connectString, connect.tls)
    : connect.connectString;
  const defaultPort = dbType === 'postgres' ? 5432 : (connect.tls ? 2484 : 1521);
  const hostInfo = extractHostAndPort(effectiveConnectString, defaultPort);
  if (hostInfo) {
    const isReachable = await isTcpPortReachable(hostInfo.host, hostInfo.port, safeTimeout);
    if (!isReachable) {
      logger.log('warn', `Endpoint ${endpoint.namespace} connectString verification failed: Host ${hostInfo.host}:${hostInfo.port} is unreachable`);
      return false;
    }
  }

  const poolAlias = connect.poolAlias || endpoint.namespace;
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Connection attempt timed out after ${safeTimeout}ms`)), safeTimeout);
  });

  try {
    const success = await Promise.race([
      provider.ping(poolAlias, connect, safeTimeout),
      timeoutPromise
    ]);
    return Boolean(success);
  } catch (err) {
    logger.log('warn', `Endpoint ${endpoint.namespace} connectString verification failed: ${err.message}`);
    // If the timeout won the race or an error occurred, clean up any lingering pool
    try {
      await provider.closePool(poolAlias);
    } catch (_) {
      // Ignore closePool errors
    }
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Loads database configuration into memory.
 * Supports unified pure JSON (`config/endpoints.json`, `config/database.json`, or `DB_CONFIG_FILE`/`ENDPOINTS_FILE`)
 * as well as legacy JavaScript export syntax (`config/database.js`).
 *
 * @param {string} [customPath] - Optional path to config file
 * @returns {object} { dbConfig: object, resolvedPath: string }
 */
let currentDbConfig = null;

function resolveDefaultConfigPath() {
  if (process.env.DB_CONFIG_FILE && process.env.DB_CONFIG_FILE.trim()) {
    return path.resolve(process.env.DB_CONFIG_FILE.trim());
  }
  if (process.env.ENDPOINTS_FILE && process.env.ENDPOINTS_FILE.trim()) {
    return path.resolve(process.env.ENDPOINTS_FILE.trim());
  }
  const endpointsJsonPath = path.resolve(__dirname, '../config/endpoints.json');
  if (fs.existsSync(endpointsJsonPath)) {
    return endpointsJsonPath;
  }
  const databaseJsonPath = path.resolve(__dirname, '../config/database.json');
  if (fs.existsSync(databaseJsonPath)) {
    return databaseJsonPath;
  }
  return path.resolve(__dirname, '../config/database.js');
}

function loadDatabaseConfig(customPath) {
  const canonicalCacheKey = path.resolve(__dirname, '../config/database.js');
  const resolvedPath = customPath ? path.resolve(customPath) : resolveDefaultConfigPath();

  let dbConfig = null;
  let rawContent = null;

  if (fs.existsSync(resolvedPath)) {
    try {
      rawContent = fs.readFileSync(resolvedPath, 'utf8');
    } catch (err) {
      logger.log('error', `Failed to read config file at ${resolvedPath}: ${err.message}`);
    }
  } else if (!customPath) {
    logger.log('warn', `No database configuration file found at ${resolvedPath}; starting with empty endpoint list.`);
    dbConfig = { endpoints: [] };
  }

  const trimmedRaw = (rawContent || '').trim();
  const isJsonFile = resolvedPath.toLowerCase().endsWith('.json')
    || trimmedRaw.startsWith('{')
    || trimmedRaw.startsWith('[');

  if (dbConfig === null) {
    if (isJsonFile && rawContent !== null) {
      // Parse pure JSON strictly via JSON.parse() without ever executing config as JS
      try {
        const parsed = JSON.parse(rawContent);
        if (Array.isArray(parsed)) {
          dbConfig = { endpoints: parsed };
        } else if (parsed && Array.isArray(parsed.endpoints)) {
          dbConfig = { endpoints: parsed.endpoints };
        } else {
          logger.log('warn', `JSON config at ${resolvedPath} does not contain an 'endpoints' array; starting with empty endpoint list.`);
          dbConfig = { endpoints: [] };
        }
      } catch (jsonErr) {
        logger.log('error', `Failed to parse JSON database configuration at ${resolvedPath}: ${jsonErr.message}`);
        throw jsonErr;
      }
    } else {
      // Legacy JavaScript export syntax (database.js)
      try {
        delete require.cache[resolvedPath];
        dbConfig = require(resolvedPath);
      } catch (requireErr) {
        logger.log('error', `Failed to parse database configuration at ${resolvedPath}: ${requireErr.message}`);
        throw requireErr;
      }
    }
  }

  if (!dbConfig || typeof dbConfig !== 'object') {
    dbConfig = { endpoints: [] };
  }

  if (!Array.isArray(dbConfig.endpoints)) {
    dbConfig.endpoints = [];
  }

  if (!customPath) {
    currentDbConfig = dbConfig;
  }

  // Register in require.cache under both the resolved path and legacy config/database.js
  // so any external module still requiring '../config/database.js' receives the loaded config
  const cacheEntry = {
    id: resolvedPath,
    filename: resolvedPath,
    loaded: true,
    exports: dbConfig
  };
  require.cache[resolvedPath] = cacheEntry;
  if (!customPath) {
    require.cache[canonicalCacheKey] = {
      id: canonicalCacheKey,
      filename: canonicalCacheKey,
      loaded: true,
      exports: dbConfig
    };
  }

  return { dbConfig, resolvedPath };
}

function getDatabaseConfig() {
  if (!currentDbConfig) {
    loadDatabaseConfig();
  }
  return currentDbConfig;
}

const dbConfigProxy = new Proxy({}, {
  get(target, prop) {
    return getDatabaseConfig()[prop];
  },
  set(target, prop, value) {
    getDatabaseConfig()[prop] = value;
    return true;
  },
  has(target, prop) {
    return prop in getDatabaseConfig();
  },
  ownKeys() {
    return Reflect.ownKeys(getDatabaseConfig());
  },
  getOwnPropertyDescriptor(target, prop) {
    const desc = Object.getOwnPropertyDescriptor(getDatabaseConfig(), prop);
    if (desc) {
      desc.configurable = true;
    }
    return desc;
  }
});

/**
 * Synchronous initial config loader for require() initialization.
 */
function sanitizeDatabaseConfig(customPath) {
  const { dbConfig } = loadDatabaseConfig(customPath);
  return dbConfig;
}

/**
 * Validates endpoints on startup and filters out any invalid connect strings in memory.
 *
 * @param {object} dbConfig - Configuration object
 * @param {number} [timeoutMs=DEFAULT_CONNECT_TIMEOUT_MS] - Connection timeout per endpoint
 * @param {string} [configPath] - Path to config file for require.cache update
 * @returns {Promise<object>} Updated dbConfig with invalid connect strings removed
 */
async function filterInvalidEndpoints(dbConfig, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, configPath) {
  const safeTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_CONNECT_TIMEOUT_MS;
  const defaultPath = resolveDefaultConfigPath();
  const resolvedPath = configPath ? path.resolve(configPath) : defaultPath;

  const endpoints = dbConfig.endpoints || [];
  const results = await Promise.all(
    endpoints.map(async (ep) => {
      const isValid = await validateConnectString(ep, safeTimeout);
      return { endpoint: ep, isValid };
    })
  );

  const validEndpoints = [];
  for (const res of results) {
    if (res.isValid) {
      validEndpoints.push(res.endpoint);
    } else {
      logger.log('info', `Ignoring invalid connect string for endpoint '${res.endpoint?.namespace || 'unknown'}' (${res.endpoint?.connect?.connectString || 'none'})`);
    }
  }

  // Mutate in place so all existing module references get updated
  if (Array.isArray(dbConfig.endpoints)) {
    dbConfig.endpoints.length = 0;
    dbConfig.endpoints.push(...validEndpoints);
  } else {
    dbConfig.endpoints = validEndpoints;
  }

  if (!configPath && currentDbConfig && currentDbConfig !== dbConfig) {
    if (Array.isArray(currentDbConfig.endpoints)) {
      currentDbConfig.endpoints.length = 0;
      currentDbConfig.endpoints.push(...validEndpoints);
    } else {
      currentDbConfig.endpoints = validEndpoints;
    }
  }

  // Also update require.cache exports if an existing module holds a reference to a cached config object
  if (require.cache[resolvedPath] && require.cache[resolvedPath].exports) {
    const cachedExports = require.cache[resolvedPath].exports;
    if (cachedExports !== dbConfig) {
      if (Array.isArray(cachedExports.endpoints)) {
        cachedExports.endpoints.length = 0;
        cachedExports.endpoints.push(...validEndpoints);
      } else {
        cachedExports.endpoints = validEndpoints;
      }
    }
  }

  // Update require.cache
  require.cache[resolvedPath] = {
    id: resolvedPath,
    filename: resolvedPath,
    loaded: true,
    exports: dbConfig
  };

  return dbConfig;
}

module.exports = {
  DEFAULT_TIMEOUT_MS: DEFAULT_CONNECT_TIMEOUT_MS,
  extractHostAndPort,
  validateConnectString,
  resolveDefaultConfigPath,
  loadDatabaseConfig,
  getDatabaseConfig,
  dbConfig: dbConfigProxy,
  sanitizeDatabaseConfig,
  filterInvalidEndpoints
};
