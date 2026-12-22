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
const logger = require('./logger.js');

const warnedPlaintextEndpoints = new Set();

function normalizeEnvSegment(id) {
  return String(id || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function isPlaintextPasswordAllowed() {
  const explicit = (process.env.ALLOW_PLAINTEXT_DB_PASSWORDS || '').trim().toLowerCase();
  if (explicit === 'false' || explicit === '0' || explicit === 'no') {
    return false;
  }
  if (explicit === 'true' || explicit === '1' || explicit === 'yes') {
    return true;
  }
  return (process.env.NODE_ENV || '').trim().toLowerCase() !== 'production';
}

function readSecretFile(filePath, label) {
  const resolved = path.resolve(String(filePath).trim());
  if (!fs.existsSync(resolved)) {
    throw new Error(`Secret file for ${label} not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Secret path for ${label} is not a regular file: ${resolved}`);
  }
  // Warn if secret file is world-readable on POSIX systems
  if (process.platform !== 'win32' && (stat.mode & 0o004) !== 0) {
    logger.log('warn', `Secret file for ${label} (${resolved}) is world-readable; restrict permissions to 0600 or 0400.`);
  }
  return fs.readFileSync(resolved, 'utf8').replace(/\r?\n$/, '');
}

/**
 * Resolves a single credential value (password or user) at runtime without vendor-specific SDKs.
 * Resolution precedence:
 *   1. Explicit secret file (`<field>File`, e.g., Kubernetes Secret / GCP Secret Manager CSI mount / Docker Secret)
 *   2. Explicit environment variable (`<field>Env`, e.g., Cloud Run / K8s SecretKeyRef / .env)
 *   3. Convention-based env vars (`VISULATE_DB_<FIELD>_FILE_<ID>`, `VISULATE_DB_<FIELD>_<ID>`,
 *      `VISULATE_DB_<FIELD>_FILE`, `VISULATE_DB_<FIELD>`)
 *   4. Legacy inline value (`connect.<field>`) — rejected for passwords in production unless explicitly allowed
 */
function resolveSecretField(connect, fieldName, endpointId) {
  const fileKey = `${fieldName}File`;
  const envKey = `${fieldName}Env`;
  const upperField = fieldName.toUpperCase();
  const normId = normalizeEnvSegment(endpointId);

  if (connect[fileKey] && typeof connect[fileKey] === 'string' && connect[fileKey].trim()) {
    return readSecretFile(connect[fileKey], `${endpointId}.${fieldName}`);
  }

  if (connect[envKey] && typeof connect[envKey] === 'string' && connect[envKey].trim()) {
    const varName = connect[envKey].trim();
    const val = process.env[varName];
    if (val !== undefined && val !== '') {
      return val;
    }
  }

  // Convention-based runtime lookups (endpoint-specific first, then shared fallback)
  if (normId) {
    const convFileVar = `VISULATE_DB_${upperField}_FILE_${normId}`;
    if (process.env[convFileVar]) {
      return readSecretFile(process.env[convFileVar], `${endpointId}.${fieldName}`);
    }
    const convEnvVar = `VISULATE_DB_${upperField}_${normId}`;
    if (process.env[convEnvVar] !== undefined && process.env[convEnvVar] !== '') {
      return process.env[convEnvVar];
    }
  }

  const sharedFileVar = `VISULATE_DB_${upperField}_FILE`;
  if (process.env[sharedFileVar]) {
    return readSecretFile(process.env[sharedFileVar], `${endpointId}.${fieldName}`);
  }
  const sharedEnvVar = `VISULATE_DB_${upperField}`;
  if (process.env[sharedEnvVar] !== undefined && process.env[sharedEnvVar] !== '') {
    return process.env[sharedEnvVar];
  }

  // Legacy inline fallback
  if (connect[fieldName] !== undefined && connect[fieldName] !== null && connect[fieldName] !== '') {
    if (fieldName === 'password') {
      if (!isPlaintextPasswordAllowed()) {
        throw new Error(
          `Plaintext password in database config is disabled for endpoint '${endpointId}'. ` +
          `Configure 'passwordFile' (e.g. Secret Manager CSI / K8s Secret mount) or 'passwordEnv' instead.`
        );
      }
      if (!warnedPlaintextEndpoints.has(endpointId)) {
        warnedPlaintextEndpoints.add(endpointId);
        logger.log(
          'warn',
          `Endpoint '${endpointId}' uses an inline plaintext password. Migrate to 'passwordFile' or 'passwordEnv' for runtime secret injection.`
        );
      }
    }
    return connect[fieldName];
  }

  return undefined;
}

/**
 * Normalizes an Oracle connect string for one-way TLS/TCPS without requiring Oracle Wallet or mTLS.
 * Supports:
 *   - tls: true
 *   - tls: { enabled: true, port?: 2484, serverCertDn?: 'CN=...', matchServerDn?: true }
 *   - Explicit `tcps://host:port/service` or `(PROTOCOL=TCPS)` connect strings
 */
function buildOracleTlsConnectString(connectString, tlsConfig) {
  if (!connectString || typeof connectString !== 'string') {
    return connectString;
  }
  const trimmed = connectString.trim();
  const tlsEnabled = tlsConfig === true || (tlsConfig && typeof tlsConfig === 'object' && tlsConfig.enabled !== false);
  if (!tlsEnabled) {
    return trimmed;
  }

  const opts = (tlsConfig && typeof tlsConfig === 'object') ? tlsConfig : {};
  const serverCertDn = opts.serverCertDn ? String(opts.serverCertDn).trim() : '';
  const matchServerDn = opts.matchServerDn !== undefined ? Boolean(opts.matchServerDn) : Boolean(serverCertDn);

  // If already a TNS descriptor, return as-is (assume operator provided full TCPS descriptor)
  if (trimmed.includes('(')) {
    return trimmed;
  }

  // Parse Easy Connect form: [tcp://|tcps://]host[:port]/service[?params]
  const stripped = trimmed.replace(/^tcps?:\/\//i, '');
  const [basePart, queryPart] = stripped.split('?');
  const slashIdx = basePart.indexOf('/');
  if (slashIdx === -1) {
    // TNS alias (e.g. vis25adb_tp) — leave untouched
    return trimmed;
  }

  const hostPort = basePart.slice(0, slashIdx);
  const serviceName = basePart.slice(slashIdx + 1);
  let host = hostPort;
  let port = opts.port || 2484;
  const colonIdx = hostPort.lastIndexOf(':');
  if (colonIdx !== -1 && !hostPort.endsWith(']')) {
    host = hostPort.slice(0, colonIdx);
    const parsedPort = parseInt(hostPort.slice(colonIdx + 1), 10);
    if (Number.isFinite(parsedPort) && parsedPort > 0) {
      port = parsedPort;
    }
  }

  // When serverCertDn or matchServerDn is specified, emit a portable TNS TCPS descriptor
  // compatible with both node-oracledb thick mode (Instant Client) and thin mode without mTLS.
  if (serverCertDn || matchServerDn) {
    const securityParts = [];
    if (serverCertDn) {
      const safeDn = serverCertDn.replace(/"/g, '');
      securityParts.push(`(SSL_SERVER_CERT_DN="${safeDn}")`);
    }
    if (matchServerDn) {
      securityParts.push('(SSL_SERVER_DN_MATCH=ON)');
    }
    return `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCPS)(HOST=${host})(PORT=${port}))(CONNECT_DATA=(SERVICE_NAME=${serviceName}))(SECURITY=${securityParts.join('')}))`;
  }

  const suffix = queryPart ? `?${queryPart}` : '';
  return `tcps://${host}:${port}/${serviceName}${suffix}`;
}

/**
 * Builds a node-postgres (`pg`) `ssl` configuration object for one-way TLS (no mTLS required).
 */
function buildPostgresSslConfig(connect) {
  const tlsRaw = connect.tls !== undefined ? connect.tls : connect.ssl;
  const envSslMode = (process.env.DB_SSL_MODE || process.env.PGSSLMODE || '').trim().toLowerCase();
  const envCaFile = (process.env.PGSSLROOTCERT || '').trim();

  if (tlsRaw === false) {
    return undefined;
  }

  let sslMode = (connect.sslMode || '').trim().toLowerCase();
  let caCertFile = connect.caCertFile || envCaFile || '';
  let ca = undefined;
  let rejectUnauthorized = undefined;
  let servername = undefined;

  if (tlsRaw === true) {
    sslMode = sslMode || 'verify-full';
  } else if (tlsRaw && typeof tlsRaw === 'object') {
    if (tlsRaw.enabled === false) {
      return undefined;
    }
    sslMode = (tlsRaw.sslMode || sslMode || 'verify-full').trim().toLowerCase();
    caCertFile = tlsRaw.caCertFile || tlsRaw.sslrootcert || caCertFile;
    if (tlsRaw.ca) {
      ca = tlsRaw.ca;
    }
    if (tlsRaw.rejectUnauthorized !== undefined) {
      rejectUnauthorized = Boolean(tlsRaw.rejectUnauthorized);
    }
    if (tlsRaw.servername) {
      servername = String(tlsRaw.servername);
    }
  } else if (envSslMode) {
    sslMode = envSslMode;
  }

  if (!sslMode || sslMode === 'disable') {
    return undefined;
  }

  if (caCertFile && !ca) {
    const resolvedCa = path.resolve(String(caCertFile).trim());
    ca = fs.readFileSync(resolvedCa, 'utf8');
  }

  const sslOpts = {
    rejectUnauthorized: rejectUnauthorized !== undefined
      ? rejectUnauthorized
      : (sslMode !== 'require-no-verify' && sslMode !== 'allow' && sslMode !== 'prefer')
  };
  if (ca) {
    sslOpts.ca = ca;
  }
  if (servername) {
    sslOpts.servername = servername;
  }
  return sslOpts;
}

/**
 * Resolves database credentials and TLS/TCPS settings at runtime into a fresh driver config object.
 * Never mutates the source `connect` object so secrets are not persisted on shared endpoint configs.
 */
function resolveConnectConfig(connect, endpointId = 'unknown') {
  if (!connect || typeof connect !== 'object') {
    throw new Error(`Invalid database connection configuration for '${endpointId}'`);
  }

  const dbType = (connect.dbType || 'oracle').toLowerCase();
  const resolved = { ...connect };

  const user = resolveSecretField(connect, 'user', endpointId);
  const password = resolveSecretField(connect, 'password', endpointId);

  if (user !== undefined) {
    resolved.user = user;
  }
  if (password !== undefined) {
    resolved.password = password;
  }

  if (dbType === 'oracle') {
    resolved.connectString = buildOracleTlsConnectString(connect.connectString, connect.tls);
  } else if (dbType === 'postgres') {
    const sslConfig = buildPostgresSslConfig(connect);
    if (sslConfig) {
      resolved.ssl = sslConfig;
    }
  }

  // Strip non-driver metadata keys so native drivers never receive unexpected options
  delete resolved.passwordFile;
  delete resolved.passwordEnv;
  delete resolved.userFile;
  delete resolved.userEnv;
  delete resolved.tls;
  delete resolved.sslMode;
  delete resolved.caCertFile;

  return resolved;
}

function redactConnectConfig(connect) {
  if (!connect || typeof connect !== 'object') {
    return connect;
  }
  const copy = { ...connect };
  if (copy.password !== undefined) {
    copy.password = '***';
  }
  return copy;
}

module.exports = {
  resolveConnectConfig,
  resolveSecretField,
  buildOracleTlsConnectString,
  buildPostgresSslConfig,
  redactConnectConfig,
  isPlaintextPasswordAllowed,
  normalizeEnvSegment
};
