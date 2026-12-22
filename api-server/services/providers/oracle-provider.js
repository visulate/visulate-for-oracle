const oracledb = require('oracledb');
const DatabaseProvider = require('./database-provider');
const logger = require('../logger');
const { resolveConnectConfig } = require('../credential-resolver');

class OracleProvider extends DatabaseProvider {
  constructor() {
    super();
    this.poolCreationMutex = new Map();
  }

  async getConnection(poolAlias, config) {
    try {
      const pool = oracledb.getPool(poolAlias);
      const conn = await pool.getConnection();
      conn.poolAlias = poolAlias;
      return conn;
    } catch (err) {
      if (err.message.startsWith('NJS-047')) {
        // Pool does not exist, create it
        if (this.poolCreationMutex.has(poolAlias)) {
          await this.poolCreationMutex.get(poolAlias);
          const pool = oracledb.getPool(poolAlias);
          const conn = await pool.getConnection();
          conn.poolAlias = poolAlias;
          return conn;
        }

        const createPromise = (async () => {
          try {
            const resolvedConfig = resolveConnectConfig(config, poolAlias);
            await oracledb.createPool(resolvedConfig);
          } finally {
            this.poolCreationMutex.delete(poolAlias);
          }
        })();

        this.poolCreationMutex.set(poolAlias, createPromise);
        await createPromise;
        const pool = oracledb.getPool(poolAlias);
        const conn = await pool.getConnection();
        conn.poolAlias = poolAlias;
        return conn;
      }
      throw err;
    }
  }

  async closeConnection(connection) {
    if (connection) {
      await connection.close();
    }
  }

  async query(connection, statement, binds = [], opts = {}) {
    opts.outFormat = oracledb.OUT_FORMAT_OBJECT;
    opts.resultSet = true;
    oracledb.fetchAsString = [oracledb.CLOB];
    let rs;

    try {
      const result = await connection.execute(statement, binds, opts);
      rs = result.resultSet;
      let row;
      let returnResult = [];
      while ((row = await rs.getRow())) {
        returnResult.push(row);
      }
      return returnResult;
    } finally {
      if (rs) {
        await rs.close();
      }
    }
  }

  async createPool(config) {
    const resolvedConfig = resolveConnectConfig(config, config?.poolAlias || 'oracle');
    return await oracledb.createPool(resolvedConfig);
  }

  async closePool(poolAlias) {
    try {
      const pool = oracledb.getPool(poolAlias);
      await pool.close(0);
    } catch (err) {
      if (!err.message || !err.message.startsWith('NJS-047')) {
        logger.log('error', `Failed to close Oracle pool ${poolAlias}: ${err.message}`);
      }
    }
  }

  async ping(poolAlias, config, timeoutMs = DatabaseProvider.DEFAULT_TIMEOUT_MS) {
    let connection;
    try {
      // Clone config and set driver-level connection timeout if supported
      const pingConfig = {
        ...config,
        // connectTimeout in seconds for node-oracledb connection string if easy connect
        connectTimeout: Math.max(1, Math.ceil(timeoutMs / 1000))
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

module.exports = OracleProvider;
