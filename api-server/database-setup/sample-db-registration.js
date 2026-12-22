/**
 * Legacy JS sample database registration file using runtime secret resolution (passwordFile / passwordEnv)
 * and optional one-way TLS/TCPS (no mTLS or Oracle Wallet required).
 *
 * Unified pure JSON (`config/endpoints.json` shared by API Server and Query Engine) is recommended;
 * see `api-server/config/endpoints.example.json`.
 */
const endpoints = [
  {
    namespace: 'oracle_tls',
    description: 'Oracle database over one-way TLS/TCPS using a runtime secret file',
    connect: {
      poolAlias: 'oracle_tls',
      dbType: 'oracle',
      user: 'visulate',
      passwordFile: '/run/secrets/visulate_oracle_tls_password',
      passwordEnv: 'VISULATE_DB_PASSWORD_ORACLE_TLS',
      connectString: 'db.internal:2484/XEPDB1',
      tls: {
        enabled: true,
        matchServerDn: true,
        serverCertDn: 'CN=db.internal,O=Example'
      },
      poolMin: 4,
      poolMax: 4,
      poolIncrement: 0,
      poolPingInterval: 0
    }
  },
  {
    namespace: 'postgres_tls',
    description: 'PostgreSQL database over one-way TLS using a runtime environment variable',
    connect: {
      poolAlias: 'postgres_tls',
      dbType: 'postgres',
      user: 'visulate',
      passwordEnv: 'VISULATE_DB_PASSWORD_POSTGRES_TLS',
      connectString: 'pg.internal:5432/appdb',
      tls: {
        enabled: true,
        sslMode: 'verify-full',
        caCertFile: '/etc/ssl/certs/db-ca.pem'
      }
    }
  }
];
module.exports.endpoints = endpoints;
