import { describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ANYDB_DIR,
  DEFAULT_BIN,
  DEFAULT_DB,
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  DEFAULT_PORT,
  DEFAULT_USER,
  ENGINE_DEFAULT,
  URI_DSN_RE,
  URI_SCHEME_RE,
  adminPort,
  childStop,
  configResolve,
  daemonArgv,
  daemonBuild,
  daemonBuildArgv,
  daemonEnsure,
  daemonLogErrorLi,
  daemonLogOffset,
  daemonLogText,
  daemonSignalBind,
  daemonStart,
  daemonStop,
  dsnBuild,
  dsnEndpoint,
  dsnParse,
  dsnPairParse,
  dsnUriCheck,
  freePort,
  listening,
  optParse,
  waitReady
} from './daemon.js'

const closedPort = () => freePort(DEFAULT_HOST),
  listenStart = (host = DEFAULT_HOST) =>
    Bun.listen({
      hostname: host,
      port: 0,
      socket: { data() {}, open() {}, close() {}, error() {} }
    }),
  tempLog = (name) => join(tmpdir(), `anydb-daemon-test-${process.pid}-${name}.log`),
  // Emits the ready marker after the body finished its synchronous setup, so
  // the parent cannot race SIGTERM against signal-handler installation.
  readyChild = async (body) => {
    const child = Bun.spawn([process.execPath, '-e', body + "\nconsole.log('ready')"], {
      stdout: 'pipe',
      stderr: 'ignore'
    })
    const decoder = new TextDecoder()
    let seen = ''
    for await (const chunk of child.stdout) {
      seen += decoder.decode(chunk)
      if (seen.includes('ready')) break
    }
    return child
  }

const local = {}

describe('shared lifecycle arguments', () => {
  test('defaults select the local daemon and enable the build', () => {
    const opt = optParse({}, [])
    expect(opt).toMatchObject({
      engine: ENGINE_DEFAULT,
      host: DEFAULT_HOST,
      port: DEFAULT_PORT,
      'no-build': false,
      'no-start': false,
      help: false
    })
    expect(opt.dsn).toBeUndefined()
  })

  test('--no-build and --no-start keep their documented meaning', () => {
    expect(optParse({}, ['--no-build'])['no-build']).toBe(true)
    expect(optParse({}, ['--no-start'])['no-start']).toBe(true)
  })

  test('runner options merge with the lifecycle flags', () => {
    const opt = optParse({ python: { type: 'string', default: 'python3' } }, [
      '--python',
      '/opt/python',
      '--port',
      '6432'
    ])
    expect(opt.python).toBe('/opt/python')
    expect(opt.port).toBe('6432')
    expect(opt.host).toBe(DEFAULT_HOST)
  })

  test('unknown options are rejected', () => {
    expect(() => optParse({}, ['--bogus'])).toThrow()
  })

  test('configResolve defaults to a build and start run', () => {
    expect(configResolve(optParse({}, []), local)).toEqual({
      engine: ENGINE_DEFAULT,
      host: DEFAULT_HOST,
      port: DEFAULT_PORT,
      dsn: undefined,
      external: false,
      start: true,
      build: true,
      config: undefined,
      password: DEFAULT_PASSWORD,
      bin: DEFAULT_BIN
    })
  })

  test('--engine selects its default port and keeps PG as the fallback', () => {
    expect(configResolve(optParse({}, ['--engine', 'mariadb']), local)).toMatchObject({
      engine: 'mariadb',
      port: '3306',
      start: true
    })
    expect(configResolve(optParse({}, ['--engine', 'valkey']), local)).toMatchObject({
      engine: 'valkey',
      port: '6379'
    })
    expect(configResolve(optParse({}, ['--engine', 'oracle']), local)).toMatchObject({
      engine: 'oracle',
      port: '1521'
    })
    expect(configResolve(optParse({}, []), local).engine).toBe(ENGINE_DEFAULT)
  })

  test('a self-start works standalone or with an optional config directory', () => {
    expect(configResolve(optParse({}, []), {})).toMatchObject({
      engine: 'pg',
      start: true,
      build: true,
      config: undefined,
      bin: DEFAULT_BIN
    })
    expect(configResolve({ ...optParse({}, []), config: '/etc/anydb' }, {})).toMatchObject({
      config: '/etc/anydb'
    })
    expect(configResolve(optParse({}, []), { ANYDB_CONFIG: '/etc/anydb' }).config).toBe(
      '/etc/anydb'
    )
  })

  test('a MariaDB launch resolves a real local daemon', () => {
    expect(configResolve(optParse({}, ['--engine', 'mariadb']), {})).toMatchObject({
      engine: 'mariadb',
      start: true,
      bin: DEFAULT_BIN
    })
  })

  test('an external or reused MariaDB endpoint bypasses the local adapter', () => {
    for (const dsn of ['mysql://anydb:pw@db.example.com:3307/app', 'mariadb://db.example.com/app'])
      expect(configResolve(optParse({}, ['--engine', 'mariadb', '--dsn', dsn]), {})).toMatchObject({
        engine: 'mariadb',
        host: 'db.example.com',
        external: true,
        start: false,
        build: false
      })
    expect(
      configResolve(optParse({}, ['--engine', 'mariadb']), {
        ANYDB_DSN: 'mysql://db.example.com/app'
      })
    ).toMatchObject({ external: true, start: false })
    expect(configResolve(optParse({}, ['--engine', 'mariadb', '--no-start']), {})).toMatchObject({
      engine: 'mariadb',
      start: false,
      build: false
    })
  })

  test('blank config values count as absent', () => {
    for (const env of [{ ANYDB_CONFIG: '' }, { ANYDB_CONFIG: ' \n\t ' }])
      expect(configResolve(optParse({}, []), env).config).toBeUndefined()
    for (const opt of [{ config: '   ' }])
      expect(configResolve({ ...optParse({}, []), ...opt }, {}).config).toBeUndefined()
    const cfg = configResolve(optParse({}, ['--no-start']), {
      ANYDB_CONFIG: ''
    })
    expect(cfg.config).toBeUndefined()
  })

  test('removed launch modes are rejected', () => {
    for (const flag of ['--mock', '--no-mock']) expect(() => optParse({}, [flag])).toThrow()
  })

  test('external DSNs never request a local build', () => {
    expect(
      configResolve(optParse({}, ['--engine', 'valkey', '--dsn', 'redis://cache:6380/0']), {})
    ).toMatchObject({
      engine: 'valkey',
      host: 'cache',
      port: '6380',
      external: true,
      start: false,
      build: false
    })
  })

  test('engine password variables and ANYDB_INIT_PASSWORD fill the resolved password', () => {
    expect(
      configResolve(optParse({}, ['--engine', 'valkey']), {
        ...local,
        ANYDB_VALKEY_PASSWORD: 'vk-pw'
      }).password
    ).toBe('vk-pw')
    expect(
      configResolve(optParse({}, ['--engine', 'pg']), {
        ...local,
        ANYDB_INIT_PASSWORD: 'init-pg-pw'
      }).password
    ).toBe('init-pg-pw')
    expect(
      configResolve(optParse({}, ['--engine', 'valkey']), {
        ...local,
        ANYDB_INIT_PASSWORD: 'init-vk-pw'
      }).password
    ).toBe('init-vk-pw')
    expect(
      configResolve(optParse({}, ['--engine', 'mariadb']), {
        ...local,
        ANYDB_PASSWORD: 'sql-pw'
      }).password
    ).toBe('sql-pw')
  })

  test('defaults align with anydb init root user and postgres database', () => {
    expect(DEFAULT_USER).toBe('root')
    expect(DEFAULT_DB).toBe('postgres')
  })

  test('--password overrides ANYDB_PASSWORD and the default', () => {
    expect(
      configResolve(optParse({}, ['--password', 'flag-pw']), {
        ...local,
        ANYDB_PASSWORD: 'env-pw'
      }).password
    ).toBe('flag-pw')
    expect(configResolve(optParse({}, []), { ...local, ANYDB_PASSWORD: 'env-pw' }).password).toBe(
      'env-pw'
    )
    expect(configResolve(optParse({}, []), local).password).toBe(DEFAULT_PASSWORD)
  })

  test('an empty explicit password still wins over the environment', () => {
    expect(
      configResolve(optParse({}, ['--password', '']), {
        ...local,
        ANYDB_PASSWORD: 'env-pw'
      }).password
    ).toBe('')
  })

  test('--no-build keeps the local launch but skips cargo', () => {
    expect(configResolve(optParse({}, ['--no-build']), local)).toMatchObject({
      start: true,
      build: false
    })
  })

  test('--no-start connects to an existing daemon without building', () => {
    expect(configResolve(optParse({}, ['--no-start']), {})).toMatchObject({
      start: false,
      build: false
    })
  })

  test('--dsn switches to external mode and probes its endpoint', () => {
    const cfg = configResolve(
      optParse({}, ['--dsn', 'host=10.0.0.5 port=6432 user=u dbname=d']),
      {}
    )
    expect(cfg).toMatchObject({
      host: '10.0.0.5',
      port: '6432',
      dsn: 'host=10.0.0.5 port=6432 user=u dbname=d',
      external: true,
      start: false,
      build: false
    })
  })

  test('ANYDB_DSN and ANYDBD_BIN fill absent flags', () => {
    const cfg = configResolve(optParse({}, []), {
      ANYDB_DSN: 'postgresql://anydb@db.example.com:6543/anydb',
      ANYDBD_BIN: '/opt/anydbd'
    })
    expect(cfg).toMatchObject({
      host: 'db.example.com',
      port: '6543',
      external: true,
      bin: '/opt/anydbd'
    })
  })

  test('an explicit --dsn overrides ANYDB_DSN', () => {
    const cfg = configResolve(optParse({}, ['--dsn', 'host=flag-host port=7000']), {
      ANYDB_DSN: 'host=env-host port=6543'
    })
    expect(cfg.host).toBe('flag-host')
    expect(cfg.port).toBe('7000')
  })
})

describe('DSN parsing', () => {
  test('keyword pairs keep quotes and backslash escapes', () => {
    expect(dsnPairParse("host='a b' port=6543 user=anydb password='p\\'w'")).toEqual([
      ['host', 'a b'],
      ['port', '6543'],
      ['user', 'anydb'],
      ['password', "p'w"]
    ])
  })

  test('keyword pairs accept whitespace around the equals sign', () => {
    expect(dsnPairParse('host = db.example.com port = 6432 user = anydb')).toEqual([
      ['host', 'db.example.com'],
      ['port', '6432'],
      ['user', 'anydb']
    ])
    expect(dsnEndpoint('host = 10.0.0.5 port = 6432')).toEqual({
      host: '10.0.0.5',
      port: '6432'
    })
  })

  test('repeated keyword values keep the last occurrence', () => {
    expect(dsnEndpoint('host=first port=6000 host=last port=7000')).toEqual({
      host: 'last',
      port: '7000'
    })
    // hostaddr still wins over every host value.
    expect(dsnEndpoint('hostaddr=10.0.0.1 host=first hostaddr=10.0.0.2')).toEqual({
      host: '10.0.0.2',
      port: DEFAULT_PORT
    })
  })

  test('keyword DSNs expose host and port', () => {
    expect(dsnEndpoint('host=10.0.0.5 port=6432 user=anydb dbname=anydb')).toEqual({
      host: '10.0.0.5',
      port: '6432'
    })
    expect(dsnEndpoint("host='db host' port=6432")).toEqual({
      host: 'db host',
      port: '6432'
    })
    expect(dsnEndpoint('host=db\\ host port=6432')).toEqual({
      host: 'db host',
      port: '6432'
    })
  })

  test('hostaddr wins over host and missing fields fall back', () => {
    expect(dsnEndpoint('hostaddr=10.0.0.7 port=6432')).toEqual({
      host: '10.0.0.7',
      port: '6432'
    })
    expect(dsnEndpoint('user=u dbname=d')).toEqual({
      host: DEFAULT_HOST,
      port: DEFAULT_PORT
    })
    expect(dsnEndpoint('port=6432 dbname=d').host).toBe(DEFAULT_HOST)
    expect(dsnEndpoint('host=10.0.0.5 dbname=d').port).toBe(DEFAULT_PORT)
  })

  test('dsnUriCheck distinguishes URIs from keyword/value strings', () => {
    expect(URI_DSN_RE).toBe(URI_SCHEME_RE)
    expect(URI_DSN_RE.test('postgres://db/anydb')).toBe(true)
    expect(dsnUriCheck('postgres://db/anydb')).toBe(true)
    expect(dsnUriCheck('postgresql://db/anydb')).toBe(true)
    expect(dsnUriCheck('POSTGRESQL://db/anydb')).toBe(true)
    expect(dsnUriCheck('host=db port=5432')).toBe(false)
    // Empty and missing arguments stay safe instead of throwing.
    expect(dsnUriCheck()).toBe(false)
    expect(dsnUriCheck('')).toBe(false)
  })

  test('an explicit empty password is preserved over the fallback', () => {
    expect(
      dsnParse('postgres://user:@db.example.com:5432/app', {
        password: 'fallback'
      }).password
    ).toBe('')
    expect(dsnParse('mysql://user:@db.example.com:3306/app', {}, 'mariadb').password).toBe('')
    expect(dsnParse('host=db password=', { password: 'fallback' }).password).toBe('')
    // A missing password still falls back.
    expect(
      dsnParse('postgres://user@db.example.com:5432/app', {
        password: 'fallback'
      }).password
    ).toBe('fallback')
    expect(dsnParse('host=db', { password: 'fallback' }).password).toBe('fallback')
  })

  test('URI DSNs expose host and port', () => {
    expect(dsnEndpoint('postgresql://anydb:secret@db.example.com:6543/anydb')).toEqual({
      host: 'db.example.com',
      port: '6543'
    })
    expect(dsnEndpoint('postgres://db.example.com/anydb')).toEqual({
      host: 'db.example.com',
      port: DEFAULT_PORT
    })
    expect(
      dsnEndpoint('postgresql://anydb:secret@db.example.com:6432/anydb?sslmode=require')
    ).toEqual({ host: 'db.example.com', port: '6432' })
  })

  test('URI query parameters override the authority and path fields', () => {
    expect(
      dsnParse(
        'postgresql://base:pw@db.example.com:6543/anydb' +
          '?host=query.example.com&port=7777&user=alice&password=p%20w&dbname=app'
      )
    ).toEqual({
      host: 'query.example.com',
      port: '7777',
      user: 'alice',
      password: 'p w',
      database: 'app'
    })
    expect(dsnParse('postgresql://db.example.com/anydb?sslmode=require&port=6432')).toMatchObject({
      host: 'db.example.com',
      port: '6432'
    })
  })

  test('URI IPv6 and multi-host authorities resolve the first target', () => {
    expect(dsnEndpoint('postgresql://[::1]:6432/anydb')).toEqual({
      host: '::1',
      port: '6432'
    })
    expect(dsnEndpoint('postgresql://h1:5433,h2:5434/anydb')).toEqual({
      host: 'h1',
      port: '5433'
    })
  })

  test('malformed bracketed IPv6 URI authorities fail loudly', () => {
    expect(() => dsnParse('postgres://[::1/db', {}, 'pg')).toThrow('invalid IPv6 host')
    expect(() => dsnParse('postgres://[]/db', {}, 'pg')).toThrow('invalid IPv6 host')
    expect(() => dsnParse('postgres://[::1]abc/db', {}, 'pg')).toThrow(
      'invalid IPv6 port separator'
    )
    expect(() => dsnParse('postgres://user@[::1/db', {}, 'pg')).toThrow('invalid IPv6 host')
    expect(() => dsnParse('postgres://[]:5432/db', {}, 'pg')).toThrow('invalid IPv6 host')
    expect(dsnParse('postgres://[::1]/db', {}, 'pg')).toMatchObject({
      host: '::1',
      port: DEFAULT_PORT,
      database: 'db'
    })
  })

  test('dsnParse returns every connection field', () => {
    expect(dsnParse("host=10.0.0.5 port=6432 user=alice password='se cret' dbname=test")).toEqual({
      host: '10.0.0.5',
      port: '6432',
      user: 'alice',
      password: 'se cret',
      database: 'test'
    })
    expect(dsnParse('postgresql://anydb:pw@db.example.com:6543/anydb')).toEqual({
      host: 'db.example.com',
      port: '6543',
      user: 'anydb',
      password: 'pw',
      database: 'anydb'
    })
  })

  test('dsnParse falls back to the documented defaults', () => {
    expect(dsnParse('')).toEqual({
      host: DEFAULT_HOST,
      port: DEFAULT_PORT,
      user: DEFAULT_USER,
      password: DEFAULT_PASSWORD,
      database: DEFAULT_DB
    })
    expect(
      dsnParse('postgres://db.example.com', {
        user: 'reader',
        database: 'app'
      })
    ).toEqual({
      host: 'db.example.com',
      port: DEFAULT_PORT,
      user: 'reader',
      password: DEFAULT_PASSWORD,
      database: 'app'
    })
  })

  test('dsnBuild names every connection field in one string', () => {
    expect(dsnBuild('127.0.0.1', '5432', 'anydb', 'secret', 'anydb')).toBe(
      'host=127.0.0.1 port=5432 user=anydb password=secret dbname=anydb'
    )
  })

  test('dsnBuild quotes spaces, quotes and backslashes and round-trips', () => {
    const dsn = dsnBuild('db host', '5432', "o'brien", 'p\\a ss', 'a b')
    expect(dsn).toBe("host='db host' port=5432 user='o\\'brien' password='p\\\\a ss' dbname='a b'")
    expect(dsnParse(dsn)).toEqual({
      host: 'db host',
      port: '5432',
      user: "o'brien",
      password: 'p\\a ss',
      database: 'a b'
    })
  })

  test('every engine resolves its default port and URI schemes', () => {
    const case_li = [
        ['pg', '5432', ['postgres://', 'postgresql://']],
        ['mariadb', '3306', ['mysql://', 'mariadb://']],
        ['valkey', '6379', ['valkey://', 'redis://']],
        ['oracle', '1521', ['oracle://']],
        ['s3', '9010', ['s3://', 'http://', 'https://']]
      ],
      host = 'db.example.com'
    for (const [engine, port, prefix_li] of case_li) {
      for (const prefix of prefix_li) {
        expect(dsnUriCheck(prefix + `${host}/app`, engine)).toBe(true)
        expect(dsnEndpoint(prefix + `${host}/app`, engine)).toEqual({
          host,
          port
        })
      }
      expect(dsnParse(`host=${host}`, {}, engine).port).toBe(port)
      expect(adminPort(port)).toBe(Number(port) + 1000)
    }
  })

  test('engine URIs parse credentials and explicit ports', () => {
    expect(dsnParse('mysql://alice:p%20w@db.example.com:3307/app', {}, 'mariadb')).toEqual({
      host: 'db.example.com',
      port: '3307',
      user: 'alice',
      password: 'p w',
      database: 'app'
    })
    expect(dsnEndpoint('redis://cache:6380/0', 'valkey')).toEqual({
      host: 'cache',
      port: '6380'
    })
    expect(dsnEndpoint('oracle://db.example.com:1522/svc', 'oracle')).toEqual({
      host: 'db.example.com',
      port: '1522'
    })
  })

  test('dsnBuild emits the canonical URI for each non-PG engine', () => {
    const case_li = [
      ['mariadb', 'mysql://'],
      ['valkey', 'valkey://'],
      ['oracle', 'oracle://'],
      ['s3', 's3://']
    ]
    for (const [engine, prefix] of case_li) {
      expect(dsnBuild('127.0.0.1', '7000', 'anydb', 'secret', 'anydb', engine)).toBe(
        `${prefix}anydb:secret@127.0.0.1:7000/anydb`
      )
    }
    const dsn = dsnBuild('db.example.com', '3306', 'o brien', 'p@ss', 'a/b', 'mariadb')
    expect(dsn).toBe('mysql://o%20brien:p%40ss@db.example.com:3306/a%2Fb')
    expect(dsnParse(dsn, {}, 'mariadb')).toEqual({
      host: 'db.example.com',
      port: '3306',
      user: 'o brien',
      password: 'p@ss',
      database: 'a/b'
    })
    // The PG form stays the libpq keyword/value string.
    expect(dsnBuild('127.0.0.1', '5432', 'anydb', 'secret', 'anydb', 'pg')).toBe(
      'host=127.0.0.1 port=5432 user=anydb password=secret dbname=anydb'
    )
  })

  test('unknown engines and foreign URI schemes fail loudly', () => {
    expect(() => optParse({}, ['--engine', 'bogus'])).toThrow('unknown engine')
    expect(() => dsnUriCheck('postgres://db/app', 'bogus')).toThrow('unknown engine')
    expect(() => dsnParse('', {}, 'bogus')).toThrow('unknown engine')
    expect(() => dsnEndpoint('postgres://db/app', 'bogus')).toThrow('unknown engine')
    expect(() => daemonArgv('/bin/anydbd', DEFAULT_HOST, '5432', 'bogus')).toThrow('unknown engine')
    expect(() => daemonBuildArgv('bogus')).toThrow('unknown engine')
    expect(() => dsnParse('mysql://db/app', {}, 'pg')).toThrow('does not accept a "mysql://" DSN')
    expect(() => dsnParse('postgres://db/app', {}, 'oracle')).toThrow(
      'does not accept a "postgres://" DSN'
    )
  })
})

describe('daemon endpoint helpers', () => {
  test('admin port offsets the PostgreSQL port and stays bounded', () => {
    expect(adminPort('5432')).toBe(6432)
    expect(adminPort('59999')).toBe(60999)
    expect(adminPort('60000')).toBe(19187)
    expect(adminPort('65535')).toBe(24722)
    // High ports must not all collapse onto the fallback.
    expect(adminPort('65000')).not.toBe(adminPort('65001'))
  })

  test('each engine accepts a config directory without explicit PD endpoints', () => {
    for (const engine of ['pg', 'mariadb', 'oracle', 'valkey', 's3']) {
      const argv = daemonArgv(DEFAULT_BIN, DEFAULT_HOST, '5432', engine, {
        config: '/test-conf'
      })
      expect(argv.slice(-2)).toEqual(['--conf-dir', '/test-conf'])
      expect(argv[argv.indexOf('--' + engine + '-enabled') + 1]).toBe('true')
    }
  })

  test('caller-relative paths survive a change to the daemon checkout', () => {
    const opt = optParse({}, ['--config', 'test-conf']),
      env = { ANYDB_CONFIG: 'legacy', ANYDB_CONF_DIR: 'native' },
      cfg = configResolve(opt, env),
      args = daemonArgv('./anydbd', DEFAULT_HOST, '5432', 'pg', cfg)
    expect(args[0]).toBe(join(process.cwd(), 'anydbd'))
    expect(args.slice(-2)).toEqual(['--conf-dir', join(process.cwd(), 'test-conf')])
    expect(args).not.toContain('--config')
    expect(configResolve({}, env).config).toBe('legacy')
    expect(configResolve({}, { ANYDB_CONF_DIR: 'native' }).config).toBe('native')
    expect(() => daemonStart({ bin: 'fake', port: '5432', config: import.meta.path })).toThrow(
      'directory containing node.nt'
    )
  })

  test('a daemon passes optional config and enables one engine', () => {
    expect(daemonArgv('/bin/anydbd', '127.0.0.1', '5432', 'pg')).toEqual([
      '/bin/anydbd',
      '--pg-plain-listen',
      '127.0.0.1:5432',
      '--admin-listen',
      '127.0.0.1:6432',
      '--pg-enabled',
      'true',
      '--mariadb-enabled',
      'false',
      '--oracle-enabled',
      'false',
      '--valkey-enabled',
      'false',
      '--s3-enabled',
      'false'
    ])
    expect(
      daemonArgv('/bin/anydbd', '127.0.0.1', '5432', 'pg', {
        config: '/etc/anydb'
      })
    ).toEqual([
      '/bin/anydbd',
      '--pg-plain-listen',
      '127.0.0.1:5432',
      '--admin-listen',
      '127.0.0.1:6432',
      '--pg-enabled',
      'true',
      '--mariadb-enabled',
      'false',
      '--oracle-enabled',
      'false',
      '--valkey-enabled',
      'false',
      '--s3-enabled',
      'false',
      '--conf-dir',
      '/etc/anydb'
    ])
  })

  test('a daemon launches MariaDB cleanly', () => {
    const arg_li = daemonArgv('/bin/anydbd', '127.0.0.1', '3306', 'mariadb')
    expect(arg_li).toEqual([
      '/bin/anydbd',
      '--mariadb-plain-listen',
      '127.0.0.1:3306',
      '--admin-listen',
      '127.0.0.1:4306',
      '--pg-enabled',
      'false',
      '--mariadb-enabled',
      'true',
      '--oracle-enabled',
      'false',
      '--valkey-enabled',
      'false',
      '--s3-enabled',
      'false'
    ])
    expect(arg_li).not.toContain('--mock')
  })

  test('a daemon launches S3 cleanly', () => {
    const arg_li = daemonArgv('/bin/anydbd', '127.0.0.1', '9010', 's3')
    expect(arg_li).toEqual([
      '/bin/anydbd',
      '--s3-listen',
      '127.0.0.1:9010',
      '--admin-listen',
      '127.0.0.1:10010',
      '--pg-enabled',
      'false',
      '--mariadb-enabled',
      'false',
      '--oracle-enabled',
      'false',
      '--valkey-enabled',
      'false',
      '--s3-enabled',
      'true'
    ])
  })

  test('a daemon treats blank config values as absent', () => {
    expect(daemonArgv('/bin/anydbd', '127.0.0.1', '5432', 'pg', { config: '  ' })).not.toContain(
      '--conf-dir'
    )
  })

  test('a daemon brackets bare IPv6 hosts on listen and admin-listen', () => {
    expect(daemonArgv('/bin/anydbd', '::1', '9010', 'pg').slice(0, 5)).toEqual([
      '/bin/anydbd',
      '--pg-plain-listen',
      '[::1]:9010',
      '--admin-listen',
      '[::1]:10010'
    ])
    expect(daemonArgv('/bin/anydbd', '[::1]', '9010', 's3').slice(0, 5)).toEqual([
      '/bin/anydbd',
      '--s3-listen',
      '[::1]:9010',
      '--admin-listen',
      '[::1]:10010'
    ])
    expect(daemonArgv('/bin/anydbd', 'localhost', '5432', 'pg').slice(0, 5)).toEqual([
      '/bin/anydbd',
      '--pg-plain-listen',
      'localhost:5432',
      '--admin-listen',
      'localhost:6432'
    ])
  })

  test('every engine builds the daemon', () => {
    for (const engine of ['pg', 'mariadb', 'valkey', 'oracle', 's3'])
      expect(daemonBuildArgv(engine)).toEqual([
        'cargo',
        'build',
        '-p',
        'anydb_srv',
        '--bin',
        'anydbd',
        '--manifest-path',
        'app/Cargo.toml',
        '--target-dir',
        'target'
      ])
  })

  test('daemonBuild runs the shared command', async () => {
    const spawn = Bun.spawn,
      log = console.log,
      call_li = []
    Bun.spawn = (arg_li, { cwd }) => {
      call_li.push([arg_li, cwd])
      return { exited: Promise.resolve(0) }
    }
    console.log = () => {}
    try {
      expect(await daemonBuild({ engine: 'mariadb' })).toBe(0)
      expect(await daemonBuild({ engine: 'valkey' })).toBe(0)
    } finally {
      Bun.spawn = spawn
      console.log = log
    }
    const expected = [
      'cargo',
      'build',
      '-p',
      'anydb_srv',
      '--bin',
      'anydbd',
      '--manifest-path',
      'app/Cargo.toml',
      '--target-dir',
      'target'
    ]
    expect(call_li).toEqual([
      [expected, ANYDB_DIR],
      [expected, ANYDB_DIR]
    ])
    expect(DEFAULT_BIN).toBe(join(ANYDB_DIR, 'target', 'debug', 'anydbd'))
  })

  test('daemonBuild reports the exact command that failed', async () => {
    const spawn = Bun.spawn,
      log = console.log
    Bun.spawn = () => ({ exited: Promise.resolve(2) })
    console.log = () => {}
    try {
      await expect(daemonBuild({ engine: 'pg' })).rejects.toThrow(
        'cargo build -p anydb_srv --bin anydbd --manifest-path app/Cargo.toml --target-dir target failed with exit code 2'
      )
      await expect(daemonBuild()).rejects.toThrow(
        'cargo build -p anydb_srv --bin anydbd --manifest-path app/Cargo.toml --target-dir target failed with exit code 2'
      )
    } finally {
      Bun.spawn = spawn
      console.log = log
    }
  })

  test('freePort returns a released ephemeral loopback port', async () => {
    const port = freePort(DEFAULT_HOST)
    expect(port).toBeGreaterThan(0)
    expect(port).toBeLessThan(65_536)
    expect(await listening(DEFAULT_HOST, port)).toBe(false)
  })

  test('waitReady sees a live listener and times out on a closed port', async () => {
    const server = listenStart(),
      port = server.port
    try {
      expect(await waitReady(DEFAULT_HOST, port, 1_000)).toBe(true)
    } finally {
      server.stop(true)
    }
    expect(await waitReady(DEFAULT_HOST, port, 250)).toBe(false)
  })

  test('waitReady probes once with a zero timeout', async () => {
    const server = listenStart(),
      port = server.port
    try {
      expect(await waitReady(DEFAULT_HOST, port, 0)).toBe(true)
    } finally {
      server.stop(true)
    }
    const started = Date.now()
    expect(await waitReady(DEFAULT_HOST, closedPort(), 0)).toBe(false)
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  test('waitReady fails fast when the child already exited', async () => {
    const log_path = tempLog('early-exit')
    let child
    try {
      child = Bun.spawn([process.execPath, '-e', 'process.exit(5)'], {
        stdout: 'ignore',
        stderr: 'ignore'
      })
      writeFileSync(log_path, 'boot line\nFATAL: no pd endpoint\n')
      await child.exited
      await expect(waitReady(DEFAULT_HOST, closedPort(), 30_000, child, log_path)).rejects.toThrow(
        /code 5[\s\S]*FATAL: no pd endpoint/
      )
    } finally {
      child?.kill()
      rmSync(log_path, { force: true })
    }
  })

  test('waitReady aborts as soon as the child exits during the wait', async () => {
    const log_path = tempLog('late-exit'),
      started = Date.now()
    let child
    try {
      child = Bun.spawn([process.execPath, '-e', 'setTimeout(() => process.exit(4), 50)'], {
        stdout: 'ignore',
        stderr: 'ignore'
      })
      writeFileSync(log_path, 'waiting\n')
      await expect(waitReady(DEFAULT_HOST, closedPort(), 30_000, child, log_path)).rejects.toThrow(
        'code 4'
      )
      expect(Date.now() - started).toBeLessThan(5_000)
    } finally {
      child?.kill()
      rmSync(log_path, { force: true })
    }
  })

  test('daemonEnsure rejects an occupied endpoint and a missing reuse', async () => {
    const server = listenStart(),
      port = server.port
    try {
      await expect(
        daemonEnsure({ host: DEFAULT_HOST, port, build: false, start: true })
      ).rejects.toThrow('already serves a daemon')
    } finally {
      server.stop(true)
    }
    await expect(
      daemonEnsure({
        host: DEFAULT_HOST,
        port: closedPort(),
        build: false,
        start: false
      })
    ).rejects.toThrow('no anydbd listening')
  })

  test('daemonEnsure rejects an unknown engine before probing', async () => {
    await expect(
      daemonEnsure({
        host: DEFAULT_HOST,
        port: closedPort(),
        build: false,
        start: false,
        engine: 'bogus'
      })
    ).rejects.toThrow('unknown engine')
  })

  test('configResolve rejects a DSN from another engine', () => {
    expect(() =>
      configResolve(optParse({}, ['--engine', 'pg', '--dsn', 'mysql://db/app']), {})
    ).toThrow('does not accept a "mysql://" DSN')
  })
})

describe('child-process cleanup', () => {
  test('childStop delivers SIGTERM and returns the exit code', async () => {
    const child = await readyChild(
      "process.on('SIGTERM', () => process.exit(7)); setInterval(() => {}, 1000)"
    )
    expect(await childStop(child, 2_000)).toBe(7)
    expect(child.exitCode).toBe(7)
  })

  test('childStop escalates to SIGKILL when SIGTERM is ignored', async () => {
    const child = await readyChild("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)")
    expect(await childStop(child, 100)).toBe(137)
    expect(child.signalCode).toBe('SIGKILL')
  })

  test('childStop leaves an already exited child untouched', async () => {
    const child = Bun.spawn([process.execPath, '-e', 'process.exit(3)'], {
      stdout: 'ignore',
      stderr: 'ignore'
    })
    await child.exited
    expect(await childStop(child)).toBe(3)
  })

  test('daemonStop closes the log descriptor and tolerates no daemon', async () => {
    const log_path = tempLog('stop')
    let child, log_fd
    try {
      log_fd = openSync(log_path, 'w')
      child = await readyChild(
        "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"
      )
      const daemon = { child, log_fd, log_path }
      await daemonStop(daemon, 2_000)
      await daemonStop(daemon)
      expect(child.exitCode).toBe(0)
      expect(() => writeSync(log_fd, 'x')).toThrow()
    } finally {
      child?.kill()
      rmSync(log_path, { force: true })
    }
    await daemonStop(null)
  })

  test('daemonStart redirects the child output into the log file', async () => {
    const log_path = tempLog('start'),
      bin = join(tmpdir(), `anydb-daemon-fake-${process.pid}.sh`)
    let daemon
    try {
      writeFileSync(bin, '#!/bin/sh\necho ready\nexec sleep 30\n')
      chmodSync(bin, 0o755)
      daemon = daemonStart({
        bin,
        host: DEFAULT_HOST,
        port: closedPort(),
        log_path
      })
      for (let index = 0; index < 50 && !(await daemonLogText(log_path)).includes('ready'); ++index)
        await Bun.sleep(20)
      expect(await daemonLogText(log_path)).toContain('ready')
    } finally {
      await daemonStop(daemon, 1_000)
      rmSync(bin, { force: true })
      rmSync(log_path, { force: true })
    }
  })

  test('daemonStart passes the resolved password over the environment', async () => {
    const log_path = tempLog('password'),
      bin = join(tmpdir(), `anydb-daemon-password-${process.pid}.sh`),
      previous = process.env.ANYDB_PASSWORD
    let daemon
    try {
      writeFileSync(bin, '#!/bin/sh\necho "password=$ANYDB_PASSWORD"\nexec sleep 30\n')
      chmodSync(bin, 0o755)
      process.env.ANYDB_PASSWORD = 'env-pw'
      daemon = daemonStart({
        bin,
        host: DEFAULT_HOST,
        port: closedPort(),
        password: 'flag-pw',
        log_path
      })
      for (
        let index = 0;
        index < 50 && !(await daemonLogText(log_path)).includes('password=');
        ++index
      )
        await Bun.sleep(20)
      expect(await daemonLogText(log_path)).toContain('password=flag-pw')
    } finally {
      await daemonStop(daemon, 1_000)
      if (previous === undefined) delete process.env.ANYDB_PASSWORD
      else process.env.ANYDB_PASSWORD = previous
      rmSync(bin, { force: true })
      rmSync(log_path, { force: true })
    }
  })

  test('daemonStart passes ANYDB_INIT_USER and ANYDB_INIT_PASSWORD for pg and valkey', async () => {
    for (const [engine, flag_pw, expected_extra_var] of [
      ['pg', 'pg-init-pw', 'ANYDB_POSTGRESQL_PASSWORD'],
      ['valkey', 'vk-init-pw', 'ANYDB_VALKEY_PASSWORD']
    ]) {
      const log_path = tempLog(`init-env-${engine}`),
        bin = join(tmpdir(), `anydb-daemon-init-${engine}-${process.pid}.sh`)
      let daemon
      try {
        writeFileSync(
          bin,
          '#!/bin/sh\n' +
            'echo "init_user=$ANYDB_INIT_USER"\n' +
            'echo "init_pw=$ANYDB_INIT_PASSWORD"\n' +
            `echo "extra_pw=$${expected_extra_var}"\n` +
            'exec sleep 30\n'
        )
        chmodSync(bin, 0o755)
        daemon = daemonStart({
          bin,
          host: DEFAULT_HOST,
          port: closedPort(),
          user: 'custom_admin',
          password: flag_pw,
          engine,
          log_path
        })
        for (
          let index = 0;
          index < 50 && !(await daemonLogText(log_path)).includes('extra_pw=');
          ++index
        )
          await Bun.sleep(20)
        const text = await daemonLogText(log_path)
        expect(text).toContain('init_user=custom_admin')
        expect(text).toContain(`init_pw=${flag_pw}`)
        expect(text).toContain(`extra_pw=${flag_pw}`)
      } finally {
        await daemonStop(daemon, 1_000)
        rmSync(bin, { force: true })
        rmSync(log_path, { force: true })
      }
    }
  })

  test('daemonStart wires the engine flag and its password variable', async () => {
    const log_path = tempLog('engine-start'),
      bin = join(tmpdir(), `anydb-daemon-engine-${process.pid}.sh`)
    let daemon
    try {
      writeFileSync(
        bin,
        '#!/bin/sh\n' +
          'echo "argv=$*"\n' +
          'echo "init_user=$ANYDB_INIT_USER"\n' +
          'echo "init_pw=$ANYDB_INIT_PASSWORD"\n' +
          'echo "pw=$ANYDB_VALKEY_PASSWORD"\n' +
          'exec sleep 30\n'
      )
      chmodSync(bin, 0o755)
      daemon = daemonStart({
        bin,
        host: DEFAULT_HOST,
        port: closedPort(),
        password: 'vk-pw',
        engine: 'valkey',
        log_path
      })
      for (let index = 0; index < 50 && !(await daemonLogText(log_path)).includes('pw='); ++index)
        await Bun.sleep(20)
      const text = await daemonLogText(log_path)
      expect(text).toContain('--valkey-plain-listen')
      expect(text).not.toContain('--mock')
      expect(text).toContain('--valkey-enabled true')
      expect(text).toContain('--pg-enabled false')
      expect(text).toContain(`init_user=${DEFAULT_USER}`)
      expect(text).toContain('init_pw=vk-pw')
      expect(text).toContain('pw=vk-pw')
    } finally {
      await daemonStop(daemon, 1_000)
      rmSync(bin, { force: true })
      rmSync(log_path, { force: true })
    }
  })

  test('daemonStart wires the S3 listen flag and bootstrap password variable', async () => {
    const log_path = tempLog('s3-engine-start'),
      bin = join(tmpdir(), `anydb-daemon-s3-${process.pid}.sh`)
    let daemon
    try {
      writeFileSync(
        bin,
        '#!/bin/sh\necho "argv=$*"\necho "pw=$ANYDB_INIT_PASSWORD"\nexec sleep 30\n'
      )
      chmodSync(bin, 0o755)
      daemon = daemonStart({
        bin,
        host: DEFAULT_HOST,
        port: closedPort(),
        password: 's3-init-pw',
        engine: 's3',
        log_path
      })
      for (let index = 0; index < 50 && !(await daemonLogText(log_path)).includes('pw='); ++index)
        await Bun.sleep(20)
      const text = await daemonLogText(log_path)
      expect(text).toContain('--s3-listen')
      expect(text).toContain('--s3-enabled true')
      expect(text).toContain('--pg-enabled false')
      expect(text).toContain('pw=s3-init-pw')
    } finally {
      await daemonStop(daemon, 1_000)
      rmSync(bin, { force: true })
      rmSync(log_path, { force: true })
    }
  })

  test('daemonStart rejects an unknown engine before spawning', () => {
    expect(() =>
      daemonStart({
        bin: join(tmpdir(), `anydbd-missing-${process.pid}`),
        host: DEFAULT_HOST,
        port: closedPort(),
        engine: 'bogus'
      })
    ).toThrow('unknown engine')
  })

  test('daemonStart launches a MariaDB with the real argv', async () => {
    const log_path = tempLog('mariadb-real'),
      bin = join(tmpdir(), `anydb-daemon-mariadb-${process.pid}.sh`)
    let daemon
    try {
      writeFileSync(bin, '#!/bin/sh\necho "argv=$*"\nexec sleep 30\n')
      chmodSync(bin, 0o755)
      daemon = daemonStart({
        bin,
        host: DEFAULT_HOST,
        port: closedPort(),
        engine: 'mariadb',
        log_path
      })
      for (let index = 0; index < 50 && !(await daemonLogText(log_path)).includes('argv='); ++index)
        await Bun.sleep(20)
      const text = await daemonLogText(log_path)
      expect(text).toContain('--mariadb-plain-listen')
      expect(text).toContain('--admin-listen')
      expect(text).toContain('--mariadb-enabled true')
      expect(text).toContain('--pg-enabled false')
      expect(text).not.toContain('--mock')
    } finally {
      await daemonStop(daemon, 1_000)
      rmSync(bin, { force: true })
      rmSync(log_path, { force: true })
    }
  })

  test('daemonStart closes the log descriptor when spawn fails', () => {
    if (!existsSync('/proc/self/fd')) return
    const log_path = tempLog('spawn-fail'),
      port = closedPort(),
      bin = join(tmpdir(), `anydb-daemon-missing-${process.pid}`),
      fdCount = () => readdirSync('/proc/self/fd').length,
      before = fdCount()
    try {
      for (let index = 0; index < 8; ++index)
        expect(() =>
          daemonStart({
            bin,
            host: DEFAULT_HOST,
            port,
            log_path
          })
        ).toThrow()
      // A leaked descriptor per attempt would add eight entries.
      expect(fdCount()).toBeLessThanOrEqual(before + 2)
    } finally {
      rmSync(log_path, { force: true })
    }
  })

  test('daemonStop closes the log descriptor while the daemon is starting', async () => {
    const log_path = tempLog('stop-starting'),
      bin = join(tmpdir(), `anydb-daemon-sleep-${process.pid}.sh`)
    let daemon
    try {
      writeFileSync(bin, '#!/bin/sh\nexec sleep 30\n')
      chmodSync(bin, 0o755)
      daemon = daemonStart({
        bin,
        host: DEFAULT_HOST,
        port: closedPort(),
        log_path
      })
      const log_fd = daemon.log_fd
      // The fake binary never listens, so this stops before readiness.
      await daemonStop(daemon, 2_000)
      expect(daemon.child.signalCode).toBe('SIGTERM')
      expect(() => writeSync(log_fd, 'x')).toThrow()
    } finally {
      await daemonStop(daemon, 1_000)
      rmSync(bin, { force: true })
      rmSync(log_path, { force: true })
    }
  })

  test('a signal during startup stops the daemon the caller cannot see yet', async () => {
    const log_path = tempLog('signal-starting'),
      pid_path = tempLog('signal-starting-pid'),
      bin = join(tmpdir(), `anydb-daemon-signal-${process.pid}.sh`),
      script = `
        const { daemonEnsure, daemonSignalBind } = await import(
          process.env.DAEMON_MODULE
        )
        let daemon = null
        daemonSignalBind(() => daemon)
        setTimeout(() => process.kill(process.pid, 'SIGTERM'), 300)
        daemon = (
          await daemonEnsure({
            host: '127.0.0.1',
            port: process.env.TEST_PORT,
            bin: process.env.TEST_BIN,
            build: false,
            start: true,
            log_path: process.env.TEST_LOG
          })
        ).daemon
        setInterval(() => {}, 1000)
      `
    let child,
      pid = 0
    try {
      writeFileSync(bin, '#!/bin/sh\necho $$ > "$TEST_PID_FILE"\nexec sleep 30\n')
      chmodSync(bin, 0o755)
      child = Bun.spawn([process.execPath, '-e', script], {
        env: {
          ...process.env,
          DAEMON_MODULE: pathToFileURL(join(import.meta.dirname, 'daemon.js')).href,
          TEST_PORT: String(closedPort()),
          TEST_BIN: bin,
          TEST_PID_FILE: pid_path,
          TEST_LOG: log_path
        },
        stdout: 'ignore',
        stderr: 'ignore'
      })
      expect(await child.exited).toBe(143)
      for (let index = 0; index < 50; ++index) {
        if (existsSync(pid_path)) {
          pid = Number(readFileSync(pid_path, 'utf8').trim())
          if (pid > 0) break
        }
        await Bun.sleep(20)
      }
      expect(pid).toBeGreaterThan(0)
      // The tracked child was stopped even though `daemon` was still null
      // inside `waitReady`; a leaked process would still answer signal 0.
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      child?.kill()
      if (pid > 0) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // The process is already gone.
        }
      }
      rmSync(bin, { force: true })
      rmSync(log_path, { force: true })
      rmSync(pid_path, { force: true })
    }
  })

  test('daemonSignalBind registers and removes every handler', () => {
    const daemon = { child: { exitCode: 1 }, log_fd: undefined },
      before = {
        SIGINT: process.listenerCount('SIGINT'),
        SIGTERM: process.listenerCount('SIGTERM'),
        exit: process.listenerCount('exit')
      },
      unbind = daemonSignalBind(() => daemon)
    expect(process.listenerCount('SIGINT')).toBe(before.SIGINT + 1)
    expect(process.listenerCount('SIGTERM')).toBe(before.SIGTERM + 1)
    expect(process.listenerCount('exit')).toBe(before.exit + 1)
    unbind()
    expect(process.listenerCount('SIGINT')).toBe(before.SIGINT)
    expect(process.listenerCount('SIGTERM')).toBe(before.SIGTERM)
    expect(process.listenerCount('exit')).toBe(before.exit)
  })
})

describe('daemon logs', () => {
  test('reads an offset slice and filters severity lines', async () => {
    const log_path = tempLog('errors'),
      header = 'LOG: ready\n',
      error_text = 'ERROR: boom\nFATAL: gone\nPANIC: unwind\nLOG: fine\n'
    try {
      writeFileSync(log_path, header + error_text)
      const offset = daemonLogOffset(log_path)
      expect(offset).toBe(Buffer.byteLength(header + error_text))
      expect(await daemonLogText(log_path, offset)).toBe('')
      expect(await daemonLogText(log_path)).toBe(header + error_text)
      expect(await daemonLogErrorLi(log_path)).toEqual([
        'ERROR: boom',
        'FATAL: gone',
        'PANIC: unwind'
      ])
      expect(await daemonLogErrorLi(log_path, Buffer.byteLength(header))).toEqual([
        'ERROR: boom',
        'FATAL: gone',
        'PANIC: unwind'
      ])
      expect(await daemonLogText(join(tmpdir(), 'anydb-daemon-missing.log'))).toBe('')
      expect(await daemonLogErrorLi('')).toEqual([])
    } finally {
      rmSync(log_path, { force: true })
    }
  })

  test('PG_E2E_ALLOW_PG_ERROR filters expected lines', async () => {
    const log_path = tempLog('allow'),
      previous = process.env.PG_E2E_ALLOW_PG_ERROR
    writeFileSync(log_path, 'ERROR: boom allowed\nERROR: other failure\n')
    process.env.PG_E2E_ALLOW_PG_ERROR = 'boom allowed'
    try {
      expect(await daemonLogErrorLi(log_path)).toEqual(['ERROR: other failure'])
    } finally {
      if (previous === undefined) delete process.env.PG_E2E_ALLOW_PG_ERROR
      else process.env.PG_E2E_ALLOW_PG_ERROR = previous
      rmSync(log_path, { force: true })
    }
  })
})
