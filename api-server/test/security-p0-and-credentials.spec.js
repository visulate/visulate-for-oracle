const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');

const templateEngine = require('../services/template-engine');
const gitService = require('../services/gitService');
const credentialResolver = require('../services/credential-resolver');
const configSanitizer = require('../services/config-sanitizer');
const dbService = require('../services/database');
const aiService = require('../services/ai-service');

describe('Security P0 Fixes, Runtime Credentials, and TLS/TCPS', () => {
  describe('C-1: Template Engine Path Traversal & Prototype Pollution Protection', () => {
    it('rejects directory traversal and non-template filenames', async () => {
      const maliciousNames = [
        '../database.js',
        '../../.env',
        '../../../../etc/passwd',
        '..\\database.js',
        'ai-context.hbs/../../database.js',
        'visulate-for-oracle-hbs-templates.yaml',
        ['../database.js']
      ];
      for (const name of maliciousNames) {
        let failed = false;
        try {
          await templateEngine.applyTemplate('list', ['EMP'], {
            protocol: 'http',
            headers: { host: 'localhost' },
            url: '/api/test',
            params: {},
            query: { template: name }
          });
        } catch (err) {
          failed = true;
          expect(String(err)).to.match(/Invalid template name|not found/i);
        }
        expect(failed, `Expected template '${name}' to be rejected`).to.be.true;
      }
    });

    it('resolves valid bundled .hbs and .mu templates cleanly', () => {
      const hbsPath = templateEngine.resolveTemplateFile('ai-context.hbs');
      const muPath = templateEngine.resolveTemplateFile('sql_loader.mu');
      expect(hbsPath).to.be.a('string').and.include('ai-context.hbs');
      expect(muPath).to.be.a('string').and.include('sql_loader.mu');
    });
  });

  describe('C-2: Parameterized searchObjectsInternal (SQLi Prevention)', () => {
    let originalSimpleExecute;
    let capturedSql;
    let capturedBinds;

    beforeEach(() => {
      originalSimpleExecute = dbService.simpleExecute;
      capturedSql = null;
      capturedBinds = null;
      dbService.simpleExecute = async (poolAlias, sql, binds) => {
        capturedSql = sql;
        capturedBinds = binds;
        return [];
      };
    });

    afterEach(() => {
      dbService.simpleExecute = originalSimpleExecute;
    });

    it('rejects invalid or injected object_types', async () => {
      let threw = false;
      try {
        await aiService.searchObjectsInternal('pdb21', {
          search_terms: ['rental'],
          object_types: ["TABLE') UNION SELECT 1 FROM DUAL --"]
        });
      } catch (err) {
        threw = true;
        expect(err.message).to.include('valid object_type');
      }
      expect(threw).to.be.true;
      expect(capturedSql).to.be.null;
    });

    it('uses bind variables for both object_types and search_terms and escapes LIKE wildcards', async () => {
      await aiService.searchObjectsInternal('pdb21', {
        search_terms: ["rent'_%\\test"],
        object_types: ['TABLE', 'VIEW']
      });
      expect(capturedSql).to.include('o.object_type IN (:type_0, :type_1)');
      expect(capturedSql).to.include("LIKE :term_0 ESCAPE '\\'");
      expect(capturedSql).to.not.include("rent'");
      expect(capturedBinds.type_0.val).to.equal('TABLE');
      expect(capturedBinds.type_1.val).to.equal('VIEW');
      // Exact escaped pattern: % + rent' + \_ + \% + \\ + test + %
      expect(capturedBinds.term_0.val).to.equal("%rent'\\_\\%\\\\test%");
    });
  });

  describe('C-5: Git Service .git Metadata Write Block & Option/SSRF Injection Prevention', () => {
    let tmpBase;
    let origReposDir;

    beforeEach(async () => {
      origReposDir = process.env.GIT_REPOS_DIR;
      tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'visulate-git-sec-'));
      process.env.GIT_REPOS_DIR = tmpBase;
      await gitService.saveFileContent('sec-repo', 'hello.sql', 'SELECT 1;\n');
    });

    afterEach(() => {
      process.env.GIT_REPOS_DIR = origReposDir;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    });

    it('blocks reading, writing, and deleting .git/config and .git/hooks', async () => {
      const forbidden = ['.git/config', '.git/hooks/pre-commit', '.GIT/config', 'sub/../../.git/config'];
      for (const p of forbidden) {
        let saveFailed = false;
        try {
          await gitService.saveFileContent('sec-repo', p, 'malicious');
        } catch (err) {
          saveFailed = true;
          expect(err.message).to.match(/\.git|escapes/i);
        }
        expect(saveFailed, `Expected saveFileContent('${p}') to fail`).to.be.true;

        let readFailed = false;
        try {
          await gitService.getFileContent('sec-repo', p);
        } catch (err) {
          readFailed = true;
          expect(err.message).to.match(/\.git|escapes/i);
        }
        expect(readFailed, `Expected getFileContent('${p}') to fail`).to.be.true;
      }
    });

    it('rejects option injection, file://, ext::, and metadata/loopback URLs in cloneRepoToFolder', async () => {
      const badUrls = [
        '--upload-pack=id',
        'file:///etc/passwd',
        'ext::sh -c id',
        'http://169.254.169.254/latest/meta-data',
        'http://127.0.0.1:8080/repo.git',
        'https://localhost/repo.git'
      ];
      for (const url of badUrls) {
        let failed = false;
        try {
          await gitService.cloneRepoToFolder(url, 'cloned-repo');
        } catch (err) {
          failed = true;
          expect(err.message).to.include('Invalid remote URL');
        }
        expect(failed, `Expected cloneRepoToFolder('${url}') to be rejected`).to.be.true;
      }
    });

    it('rejects option-like branch names in cloneRepoToFolder and createAndCheckoutBranch', async () => {
      let cloneFailed = false;
      try {
        await gitService.cloneRepoToFolder('https://github.com/example/repo.git', 'cloned', '--help');
      } catch (err) {
        cloneFailed = true;
        expect(err.message).to.include('Invalid branch name');
      }
      expect(cloneFailed).to.be.true;

      let branchFailed = false;
      try {
        await gitService.createAndCheckoutBranch('sec-repo', '--orphan');
      } catch (err) {
        branchFailed = true;
        expect(err.message).to.include('Invalid branch name');
      }
      expect(branchFailed).to.be.true;
    });
  });

  describe('Option B: Runtime Credential Resolver & One-Way TLS/TCPS', () => {
    let tmpDir;
    const savedEnv = {};
    const envKeys = [
      'NODE_ENV', 'ALLOW_PLAINTEXT_DB_PASSWORDS',
      'VISULATE_DB_PASSWORD_PDB_TEST', 'VISULATE_DB_PASSWORD_FILE_PDB_TEST',
      'VISULATE_DB_PASSWORD', 'CUSTOM_DB_PASS', 'DB_SSL_MODE'
    ];

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'visulate-cred-'));
      for (const k of envKeys) {
        savedEnv[k] = process.env[k];
        delete process.env[k];
      }
    });

    afterEach(() => {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('resolves passwordFile at runtime without mutating source config and reflects rotated secrets', () => {
      const secretFile = path.join(tmpDir, 'db_pass');
      fs.writeFileSync(secretFile, 'initial-secret\n', { mode: 0o600 });

      const sourceConnect = {
        poolAlias: 'pdb-test',
        dbType: 'oracle',
        user: 'visulate',
        passwordFile: secretFile,
        connectString: 'db.example.com:1521/pdb1'
      };

      const resolved1 = credentialResolver.resolveConnectConfig(sourceConnect, 'pdb-test');
      expect(resolved1.password).to.equal('initial-secret');
      expect(resolved1.passwordFile).to.be.undefined;
      expect(sourceConnect.password).to.be.undefined;

      // Rotate secret file and verify runtime re-read picks up new value
      fs.writeFileSync(secretFile, 'rotated-secret\r\n', { mode: 0o600 });
      const resolved2 = credentialResolver.resolveConnectConfig(sourceConnect, 'pdb-test');
      expect(resolved2.password).to.equal('rotated-secret');
    });

    it('resolves passwordEnv and convention-based environment variables', () => {
      process.env.CUSTOM_DB_PASS = 'from-explicit-env';
      const r1 = credentialResolver.resolveConnectConfig({
        poolAlias: 'pdb-test',
        user: 'visulate',
        passwordEnv: 'CUSTOM_DB_PASS',
        connectString: 'localhost:1521/pdb1'
      }, 'pdb-test');
      expect(r1.password).to.equal('from-explicit-env');
      expect(r1.passwordEnv).to.be.undefined;

      process.env.VISULATE_DB_PASSWORD_PDB_TEST = 'from-convention-env';
      const r2 = credentialResolver.resolveConnectConfig({
        poolAlias: 'pdb-test',
        user: 'visulate',
        connectString: 'localhost:1521/pdb1'
      }, 'pdb-test');
      expect(r2.password).to.equal('from-convention-env');
    });

    it('rejects inline plaintext passwords in production or when ALLOW_PLAINTEXT_DB_PASSWORDS=false', () => {
      process.env.NODE_ENV = 'production';
      expect(() => credentialResolver.resolveConnectConfig({
        poolAlias: 'prod-db',
        user: 'visulate',
        password: 'hardcoded-plaintext-password',
        connectString: 'db.internal:2484/prod'
      }, 'prod-db')).to.throw(/Plaintext password.*disabled/i);

      delete process.env.NODE_ENV;
      process.env.ALLOW_PLAINTEXT_DB_PASSWORDS = 'false';
      expect(() => credentialResolver.resolveConnectConfig({
        poolAlias: 'prod-db',
        user: 'visulate',
        password: 'hardcoded-plaintext-password',
        connectString: 'db.internal:2484/prod'
      }, 'prod-db')).to.throw(/Plaintext password.*disabled/i);
    });

    it('transforms Oracle Easy Connect to one-way TLS/TCPS without requiring Oracle Wallet', () => {
      const tcpsSimple = credentialResolver.buildOracleTlsConnectString('db.example.com/orclpdb', true);
      expect(tcpsSimple).to.equal('tcps://db.example.com:2484/orclpdb');

      const tcpsWithDn = credentialResolver.buildOracleTlsConnectString('db.example.com:2484/orclpdb', {
        enabled: true,
        serverCertDn: 'CN=db.example.com,O=Visulate',
        matchServerDn: true
      });
      expect(tcpsWithDn).to.include('(PROTOCOL=TCPS)');
      expect(tcpsWithDn).to.include('(PORT=2484)');
      expect(tcpsWithDn).to.include('(SSL_SERVER_CERT_DN="CN=db.example.com,O=Visulate")');
      expect(tcpsWithDn).to.include('(SSL_SERVER_DN_MATCH=ON)');

      // Verify config-sanitizer host/port extraction handles TCPS properly
      expect(configSanitizer.extractHostAndPort(tcpsSimple)).to.deep.equal({ host: 'db.example.com', port: 2484 });
      expect(configSanitizer.extractHostAndPort(tcpsWithDn)).to.deep.equal({ host: 'db.example.com', port: 2484 });
      expect(configSanitizer.extractHostAndPort('vis25adb_tp')).to.be.null;
    });

    it('builds PostgreSQL one-way TLS ssl options with optional CA PEM file', () => {
      const caFile = path.join(tmpDir, 'ca.pem');
      fs.writeFileSync(caFile, '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n');

      const resolved = credentialResolver.resolveConnectConfig({
        poolAlias: 'pg-prod',
        dbType: 'postgres',
        user: 'visulate',
        passwordEnv: 'CUSTOM_DB_PASS',
        connectString: 'pg.example.com:5432/appdb',
        tls: {
          enabled: true,
          sslMode: 'verify-full',
          caCertFile: caFile
        }
      }, 'pg-prod');

      expect(resolved.ssl).to.be.an('object');
      expect(resolved.ssl.rejectUnauthorized).to.be.true;
      expect(resolved.ssl.ca).to.include('BEGIN CERTIFICATE');
      expect(resolved.tls).to.be.undefined;
    });

    it('parses pure JSON endpoints.json without executing require() and preserves sqlEnabled', () => {
      const jsonFile = path.join(tmpDir, 'endpoints.json');
      fs.writeFileSync(jsonFile, JSON.stringify({
        endpoints: [
          {
            namespace: 'pure-json-db',
            sqlEnabled: true,
            connect: {
              poolAlias: 'pure-json-db',
              dbType: 'oracle',
              user: 'visulate',
              passwordEnv: 'VISULATE_DB_PASSWORD_PURE_JSON_DB',
              connectString: 'tcps://db.example.com:2484/pdb1'
            }
          },
          {
            namespace: 'catalog-only-db',
            sqlEnabled: false,
            connect: {
              poolAlias: 'catalog-only-db',
              dbType: 'postgres',
              user: 'visulate',
              passwordEnv: 'VISULATE_DB_PASSWORD_CATALOG_ONLY_DB',
              connectString: 'pg.example.com:5432/appdb'
            }
          }
        ]
      }));
      const { dbConfig } = configSanitizer.loadDatabaseConfig(jsonFile);
      expect(dbConfig.endpoints).to.have.lengthOf(2);
      expect(dbConfig.endpoints[0].namespace).to.equal('pure-json-db');
      expect(dbConfig.endpoints[0].sqlEnabled).to.equal(true);
      expect(dbConfig.endpoints[1].sqlEnabled).to.equal(false);
    });

    it('resolves default config path from ENDPOINTS_FILE or config/endpoints.json', () => {
      const savedDbCfg = process.env.DB_CONFIG_FILE;
      const savedEpFile = process.env.ENDPOINTS_FILE;
      try {
        delete process.env.DB_CONFIG_FILE;
        delete process.env.ENDPOINTS_FILE;
        expect(configSanitizer.resolveDefaultConfigPath()).to.match(/config[/\\]endpoints\.json$/);

        const customEp = path.join(tmpDir, 'custom-endpoints.json');
        process.env.ENDPOINTS_FILE = customEp;
        expect(configSanitizer.resolveDefaultConfigPath()).to.equal(path.resolve(customEp));
      } finally {
        if (savedDbCfg === undefined) delete process.env.DB_CONFIG_FILE;
        else process.env.DB_CONFIG_FILE = savedDbCfg;
        if (savedEpFile === undefined) delete process.env.ENDPOINTS_FILE;
        else process.env.ENDPOINTS_FILE = savedEpFile;
      }
    });
  });
});
