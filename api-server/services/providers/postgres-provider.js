const { Pool } = require('pg');
const DatabaseProvider = require('./database-provider');
const logger = require('../logger');
const { resolveConnectConfig } = require('../credential-resolver');

class PostgresProvider extends DatabaseProvider {
  constructor() {
    super();
    this.pools = new Map();
  }

  async getConnection(poolAlias, config) {
    let pool = this.pools.get(poolAlias);
    if (!pool) {
      // Resolve runtime credentials (passwordFile / passwordEnv) and one-way TLS config
      const resolved = resolveConnectConfig(config, poolAlias);
      const [hostPort, dbName] = resolved.connectString.split('/');
      const [host, port] = hostPort.split(':');

      const poolConfig = {
        user: resolved.user,
        password: resolved.password,
        host: host,
        port: port || 5432,
        database: dbName,
        min: resolved.poolMin || 0,
        max: resolved.poolMax || 10
      };
      if (resolved.connectionTimeoutMillis) {
        poolConfig.connectionTimeoutMillis = resolved.connectionTimeoutMillis;
      }
      if (resolved.ssl) {
        poolConfig.ssl = resolved.ssl;
      }

      pool = new Pool(poolConfig);
      this.pools.set(poolAlias, pool);
    }
    const conn = await pool.connect();
    conn.poolAlias = poolAlias;
    return conn;
  }

  async closeConnection(connection) {
    if (connection) {
      connection.release();
    }
  }

  async query(connection, statement, binds = [], opts = {}) {
    // Convert Oracle-style binds (:name) to PG-style ($1, $2)
    // This is a simple implementation and might need to be more robust
    let pgStatement = statement;
    let pgBinds = [];
    
    if (typeof binds === 'object' && !Array.isArray(binds)) {
      let i = 1;
      for (const [key, value] of Object.entries(binds)) {
        const val = (typeof value === 'object' && value.val !== undefined) ? value.val : value;
        const regex = new RegExp(`:${key}\\b`, 'g');
        if (regex.test(pgStatement)) {
          pgStatement = pgStatement.replace(regex, `$${i}`);
          pgBinds.push(val);
          i++;
        }
      }
    } else if (Array.isArray(binds)) {
      pgBinds = binds;
      // Replace :1, :2 etc if they exist
      pgStatement = pgStatement.replace(/:(\d+)/g, '$$$1');
    }

    try {
      const result = await connection.query(pgStatement, pgBinds);
      // Map result rows to Oracle-style objects (uppercase keys) 
      // while preserving original casing for UI display matching
      return result.rows.map(row => {
        const normalizedRow = { ...row };
        for (const [key, value] of Object.entries(row)) {
          normalizedRow[key.toUpperCase()] = value;
        }
        return normalizedRow;
      });
    } catch (err) {
      logger.log('error', `Postgres query failed: ${pgStatement}`);
      throw err;
    }
  }

  async createPool(config) {
    // Pool creation is handled in getConnection for PG in this simple implementation
    return Promise.resolve();
  }

  async closePool(poolAlias) {
    const pool = this.pools.get(poolAlias);
    if (pool) {
      await pool.end();
      this.pools.delete(poolAlias);
    }
  }

  async ping(poolAlias, config, timeoutMs = DatabaseProvider.DEFAULT_TIMEOUT_MS) {
    let connection;
    try {
      const pingConfig = {
        ...config,
        connectionTimeoutMillis: timeoutMs
      };
      connection = await this.getConnection(poolAlias, pingConfig);
      return true;
    } catch (err) {
      logger.log('warn', `Endpoint ${poolAlias} connection check failed: ${err.message}`);
      await this.closePool(poolAlias);
      return false;
    } finally {
      if (connection) {
        await this.closeConnection(connection);
      }
    }
  }
}

module.exports = PostgresProvider;
