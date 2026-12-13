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
  DEFAULT_BIN,
  DEFAULT_MOCK_BIN,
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
  tempLog = (name) =>
    join(tmpdir(), `anydb-daemon-test-${process.pid}-${name}.log`),
  // Emits the ready marker after the body finished its synchronous setup, so
  // the parent cannot race SIGTERM against signal-handler installation.
  readyChild = async (body) => {
    const child = Bun.spawn(
      [process.execPath, '-e', body + "\nconsole.log('ready')"],
      { stdout: 'pipe', stderr: 'ignore' }
    )
    const decoder = new TextDecoder()
    let seen = ''
    for await (const chunk of child.stdout) {
      seen += decoder.decode(chunk)
      if (seen.includes('ready')) break
    }
    return child
  }

describe('shared lifecycle arguments', () => {
  test('defaults select the standalone mock and enable the build', () => {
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
    expect(opt.mock).toBeUndefined()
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
    expect(configResolve(optParse({}, []), {})).toEqual({
      engine: ENGINE_DEFAULT,
      host: DEFAULT_HOST,
      port: DEFAULT_PORT,
      dsn: undefined,
      external: false,
      start: true,
      build: true,
      mock: true,
      pd_endpoint_li: undefined,
      config: undefined,
      password: DEFAULT_PASSWORD,
      bin: DEFAULT_MOCK_BIN
    })
  })

  test('--engine selects its default port and keeps PG as the fallback', () => {
    expect(
      configResolve(optParse({}, ['--engine', 'mariadb']), {})
    ).toMatchObject({
      engine: 'mariadb',
      port: '3306',
      start: true,
      mock: true
    })
    expect(
      configResolve(optParse({}, ['--engine', 'valkey']), {})
    ).toMatchObject({ engine: 'valkey', port: '6379' })
    expect(
      configResolve(optParse({}, ['--engine', 'oracle']), {})
    ).toMatchObject({ engine: 'oracle', port: '1521' })
    expect(configResolve(optParse({}, []), {}).engine).toBe(ENGINE_DEFAULT)
  })

  test('explicit mock false builds and starts without the mock feature', () => {
    expect(
      configResolve(
        {
          ...optParse({}, []),
          mock: false,
          'pd-endpoint-li': '10.0.0.1:2379'
        },
        {}
      )
    ).toMatchObject({
      engine: 'pg',
      start: true,
      build: true,
      mock: false,
      pd_endpoint_li: '10.0.0.1:2379',
      bin: DEFAULT_BIN
    })
  })

  test('a non-mock self-start needs PD endpoints or a config file', () => {
    expect(() =>
      configResolve({ ...optParse({}, []), mock: false }, {})
    ).toThrow('--pd-endpoint-li or --config')
    expect(
      configResolve(
        { ...optParse({}, []), mock: false, config: '/etc/anydbd.nt' },
        {}
      )
    ).toMatchObject({ config: '/etc/anydbd.nt', mock: false })
    expect(
      configResolve(
        { ...optParse({}, []), mock: false },
        { ANYDB_PD_ENDPOINT_LI: '10.0.0.2:2379' }
      )
    ).toMatchObject({ pd_endpoint_li: '10.0.0.2:2379', mock: false })
    expect(
      configResolve(
        { ...optParse({}, []), mock: false },
        { ANYDB_CONFIG: '/etc/anydbd.nt' }
      ).config
    ).toBe('/etc/anydbd.nt')
  })

  test('a non-mock MariaDB launch resolves a real local daemon', () => {
    expect(
      configResolve(
        {
          ...optParse({}, ['--engine', 'mariadb']),
          mock: false,
          'pd-endpoint-li': '10.0.0.1:2379'
        },
        {}
      )
    ).toMatchObject({
      engine: 'mariadb',
      start: true,
      mock: false,
      pd_endpoint_li: '10.0.0.1:2379',
      bin: DEFAULT_BIN
    })
    expect(
      configResolve(optParse({}, ['--engine', 'mariadb', '--no-mock']), {
        ANYDB_PD_ENDPOINT_LI: '10.0.0.1:2379'
      })
    ).toMatchObject({
      engine: 'mariadb',
      start: true,
      mock: false,
      pd_endpoint_li: '10.0.0.1:2379'
    })
    expect(() =>
      configResolve(
        { ...optParse({}, ['--engine', 'mariadb']), mock: false },
        {}
      )
    ).toThrow('--pd-endpoint-li or --config')
  })

  test('an external or reused MariaDB endpoint bypasses the local adapter', () => {
    for (const dsn of [
      'mysql://anydb:pw@db.example.com:3307/app',
      'mariadb://db.example.com/app'
    ])
      expect(
        configResolve(optParse({}, ['--engine', 'mariadb', '--dsn', dsn]), {})
      ).toMatchObject({
        engine: 'mariadb',
        host: 'db.example.com',
        external: true,
        start: false,
        build: false,
        mock: false
      })
    expect(
      configResolve(optParse({}, ['--engine', 'mariadb']), {
        ANYDB_DSN: 'mysql://db.example.com/app'
      })
    ).toMatchObject({ external: true, start: false, mock: false })
    expect(
      configResolve(optParse({}, ['--engine', 'mariadb', '--no-start']), {})
    ).toMatchObject({ engine: 'mariadb', start: false, build: false })
  })

  test('blank control-plane values count as absent before argv', () => {
    for (const env of [
      { ANYDB_PD_ENDPOINT_LI: '' },
      { ANYDB_PD_ENDPOINT_LI: '   ' },
      { ANYDB_CONFIG: '' },
      { ANYDB_CONFIG: ' \n\t ' }
    ])
      expect(() =>
        configResolve({ ...optParse({}, []), mock: false }, env)
      ).toThrow('--pd-endpoint-li or --config')
    for (const opt of [
      { 'pd-endpoint-li': '' },
      { 'pd-endpoint-li': [] },
      { config: '   ' }
    ])
      expect(() =>
        configResolve({ ...optParse({}, []), mock: false, ...opt }, {})
      ).toThrow('--pd-endpoint-li or --config')
    const cfg = configResolve(optParse({}, []), {
      ANYDB_PD_ENDPOINT_LI: '  ',
      ANYDB_CONFIG: ''
    })
    expect(cfg.pd_endpoint_li).toBeUndefined()
    expect(cfg.config).toBeUndefined()
  })

  test('--no-mock folds into the resolved mock mode', () => {
    expect(optParse({}, ['--no-mock']).mock).toBe(false)
    expect(optParse({}, ['--no-mock'])['no-mock']).toBe(true)
    expect(
      configResolve(optParse({}, ['--no-mock']), {
        ANYDB_PD_ENDPOINT_LI: '10.0.0.1:2379'
      })
    ).toMatchObject({ mock: false, pd_endpoint_li: '10.0.0.1:2379' })
    expect(() => optParse({}, ['--mock', '--no-mock'])).toThrow(
      '--mock cannot be combined with --no-mock'
    )
  })

  test('local mock modes reject --dsn and --no-start', () => {
    for (const flag_li of [
      ['--mock', '--no-start'],
      ['--no-mock', '--no-start'],
      ['--mock', '--dsn', 'host=10.0.0.5'],
      ['--no-mock', '--dsn', 'host=10.0.0.5']
    ])
      expect(() => configResolve(optParse({}, flag_li), {})).toThrow(
        'cannot be combined'
      )
    expect(() =>
      configResolve(optParse({}, ['--no-mock']), {
        ANYDB_DSN: 'host=10.0.0.5'
      })
    ).toThrow('cannot be combined')
  })

  test('external DSNs reject an explicit local mock request', () => {
    expect(() =>
      configResolve(optParse({}, ['--dsn', 'host=10.0.0.5', '--mock']), {})
    ).toThrow('--mock')
    expect(() =>
      configResolve(optParse({}, ['--mock']), { ANYDB_DSN: 'host=10.0.0.5' })
    ).toThrow('--mock')
  })

  test('external DSNs never request mock or a build', () => {
    expect(
      configResolve(
        optParse({}, ['--engine', 'valkey', '--dsn', 'redis://cache:6380/0']),
        {}
      )
    ).toMatchObject({
      engine: 'valkey',
      host: 'cache',
      port: '6380',
      external: true,
      start: false,
      build: false,
      mock: false
    })
  })

  test('engine password variables fill the resolved password', () => {
    expect(
      configResolve(optParse({}, ['--engine', 'valkey']), {
        ANYDB_VALKEY_PASSWORD: 'vk-pw'
      }).password
    ).toBe('vk-pw')
    expect(
      configResolve(optParse({}, ['--engine', 'mariadb']), {
        ANYDB_PASSWORD: 'sql-pw'
      }).password
    ).toBe('sql-pw')
  })

  test('--password overrides ANYDB_PASSWORD and the default', () => {
    expect(
      configResolve(optParse({}, ['--password', 'flag-pw']), {
        ANYDB_PASSWORD: 'env-pw'
      }).password
    ).toBe('flag-pw')
    expect(
      configResolve(optParse({}, []), { ANYDB_PASSWORD: 'env-pw' }).password
    ).toBe('env-pw')
    expect(configResolve(optParse({}, []), {}).password).toBe(DEFAULT_PASSWORD)
  })

  test('an empty explicit password still wins over the environment', () => {
    expect(
      configResolve(optParse({}, ['--password', '']), {
        ANYDB_PASSWORD: 'env-pw'
      }).password
    ).toBe('')
  })

  test('--no-build keeps the mock launch but skips cargo', () => {
    expect(configResolve(optParse({}, ['--no-build']), {})).toMatchObject({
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
    const cfg = configResolve(
      optParse({}, ['--dsn', 'host=flag-host port=7000']),
      { ANYDB_DSN: 'host=env-host port=6543' }
    )
    expect(cfg.host).toBe('flag-host')
    expect(cfg.port).toBe('7000')
  })
})

describe('DSN parsing', () => {
  test('keyword pairs keep quotes and backslash escapes', () => {
    expect(
      dsnPairParse("host='a b' port=6543 user=anydb password='p\\'w'")
    ).toEqual([
      ['host', 'a b'],
      ['port', '6543'],
      ['user', 'anydb'],
      ['password', "p'w"]
    ])
  })

  test('keyword pairs accept whitespace around the equals sign', () => {
    expect(
      dsnPairParse('host = db.example.com port = 6432 user = anydb')
    ).toEqual([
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
    expect(
      dsnEndpoint('hostaddr=10.0.0.1 host=first hostaddr=10.0.0.2')
    ).toEqual({
      host: '10.0.0.2',
      port: DEFAULT_PORT
    })
  })

  test('keyword DSNs expose host and port', () => {
    expect(
      dsnEndpoint('host=10.0.0.5 port=6432 user=anydb dbname=anydb')
    ).toEqual({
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
    expect(
      dsnParse('mysql://user:@db.example.com:3306/app', {}, 'mariadb').password
    ).toBe('')
    expect(
      dsnParse('host=db password=', { password: 'fallback' }).password
    ).toBe('')
    // A missing password still falls back.
    expect(
      dsnParse('postgres://user@db.example.com:5432/app', {
        password: 'fallback'
      }).password
    ).toBe('fallback')
    expect(dsnParse('host=db', { password: 'fallback' }).password).toBe(
      'fallback'
    )
  })

  test('URI DSNs expose host and port', () => {
    expect(
      dsnEndpoint('postgresql://anydb:secret@db.example.com:6543/anydb')
    ).toEqual({ host: 'db.example.com', port: '6543' })
    expect(dsnEndpoint('postgres://db.example.com/anydb')).toEqual({
      host: 'db.example.com',
      port: DEFAULT_PORT
    })
    expect(
      dsnEndpoint(
        'postgresql://anydb:secret@db.example.com:6432/anydb?sslmode=require'
      )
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
    expect(
      dsnParse('postgresql://db.example.com/anydb?sslmode=require&port=6432')
    ).toMatchObject({ host: 'db.example.com', port: '6432' })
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

  test('dsnParse returns every connection field', () => {
    expect(
      dsnParse(
        "host=10.0.0.5 port=6432 user=alice password='se cret' dbname=test"
      )
    ).toEqual({
      host: '10.0.0.5',
      port: '6432',
      user: 'alice',
      password: 'se cret',
      database: 'test'
    })
    expect(dsnParse('postgresql://anydb:pw@db.example.com:6543/anydb')).toEqual(
      {
        host: 'db.example.com',
        port: '6543',
        user: 'anydb',
        password: 'pw',
        database: 'anydb'
      }
    )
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
    expect(dsn).toBe(
      "host='db host' port=5432 user='o\\'brien' password='p\\\\a ss' dbname='a b'"
    )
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
        ['oracle', '1521', ['oracle://']]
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
    expect(
      dsnParse('mysql://alice:p%20w@db.example.com:3307/app', {}, 'mariadb')
    ).toEqual({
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
      ['oracle', 'oracle://']
    ]
    for (const [engine, prefix] of case_li) {
      expect(
        dsnBuild('127.0.0.1', '7000', 'anydb', 'secret', 'anydb', engine)
      ).toBe(`${prefix}anydb:secret@127.0.0.1:7000/anydb`)
    }
    const dsn = dsnBuild(
      'db.example.com',
      '3306',
      'o brien',
      'p@ss',
      'a/b',
      'mariadb'
    )
    expect(dsn).toBe('mysql://o%20brien:p%40ss@db.example.com:3306/a%2Fb')
    expect(dsnParse(dsn, {}, 'mariadb')).toEqual({
      host: 'db.example.com',
      port: '3306',
      user: 'o brien',
      password: 'p@ss',
      database: 'a/b'
    })
    // The PG form stays the libpq keyword/value string.
    expect(
      dsnBuild('127.0.0.1', '5432', 'anydb', 'secret', 'anydb', 'pg')
    ).toBe('host=127.0.0.1 port=5432 user=anydb password=secret dbname=anydb')
  })

  test('unknown engines and foreign URI schemes fail loudly', () => {
    expect(() => optParse({}, ['--engine', 'bogus'])).toThrow('unknown engine')
    expect(() => dsnUriCheck('postgres://db/app', 'bogus')).toThrow(
      'unknown engine'
    )
    expect(() => dsnParse('', {}, 'bogus')).toThrow('unknown engine')
    expect(() => dsnEndpoint('postgres://db/app', 'bogus')).toThrow(
      'unknown engine'
    )
    expect(() =>
      daemonArgv('/bin/anydbd', DEFAULT_HOST, '5432', 'bogus')
    ).toThrow('unknown engine')
    expect(() => daemonBuildArgv('bogus')).toThrow('unknown engine')
    expect(() => dsnParse('mysql://db/app', {}, 'pg')).toThrow(
      'does not accept a "mysql://" DSN'
    )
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

  test('daemon argv pins the mock listener and admin endpoint', () => {
    expect(daemonArgv('/bin/anydbd', '127.0.0.1', '5432')).toEqual([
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
      'false'
    ])
  })

  test('daemon argv follows the engine flag and the mock mode', () => {
    expect(daemonArgv('/bin/anydbd', '127.0.0.1', '3306', 'mariadb')).toEqual([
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
      'false'
    ])
    expect(daemonArgv('/bin/anydbd', '127.0.0.1', '6379', 'valkey')).toEqual([
      '/bin/anydbd',
      '--valkey-plain-listen',
      '127.0.0.1:6379',
      '--admin-listen',
      '127.0.0.1:7379',
      '--pg-enabled',
      'false',
      '--mariadb-enabled',
      'false',
      '--oracle-enabled',
      'false',
      '--valkey-enabled',
      'true'
    ])
    expect(daemonArgv('/bin/anydbd', '127.0.0.1', '1521', 'oracle')).toEqual([
      '/bin/anydbd',
      '--oracle-plain-listen',
      '127.0.0.1:1521',
      '--admin-listen',
      '127.0.0.1:2521',
      '--pg-enabled',
      'false',
      '--mariadb-enabled',
      'false',
      '--oracle-enabled',
      'true',
      '--valkey-enabled',
      'false'
    ])
  })

  test('a non-mock daemon passes its control plane and enables one engine', () => {
    expect(
      daemonArgv('/bin/anydbd', '127.0.0.1', '5432', 'pg', false, {
        pd_endpoint_li: '10.0.0.1:2379'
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
      '--pd-endpoint-li',
      '10.0.0.1:2379'
    ])
    expect(
      daemonArgv('/bin/anydbd', '127.0.0.1', '5432', 'pg', false, {
        pd_endpoint_li: ['10.0.0.1:2379', '10.0.0.2:2379'],
        config: '/etc/anydbd.nt'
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
      '--pd-endpoint-li',
      '10.0.0.1:2379,10.0.0.2:2379',
      '--config',
      '/etc/anydbd.nt'
    ])
  })

  test('a non-mock daemon launches MariaDB against the real cluster', () => {
    const arg_li = daemonArgv(
      '/bin/anydbd',
      '127.0.0.1',
      '3306',
      'mariadb',
      false,
      { pd_endpoint_li: '10.0.0.1:2379' }
    )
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
      '--pd-endpoint-li',
      '10.0.0.1:2379'
    ])
    expect(arg_li).not.toContain('--mock')
    expect(() =>
      daemonArgv('/bin/anydbd', '127.0.0.1', '5432', 'pg', false)
    ).toThrow('--pd-endpoint-li or --config')
  })

  test('a non-mock daemon treats blank control-plane values as absent', () => {
    for (const control of [
      { pd_endpoint_li: '' },
      { pd_endpoint_li: [] },
      { pd_endpoint_li: '   ' },
      { config: '  ' }
    ])
      expect(() =>
        daemonArgv('/bin/anydbd', '127.0.0.1', '5432', 'pg', false, control)
      ).toThrow('--pd-endpoint-li or --config')
  })

  test('daemon build keeps the mock feature behind the local mode', () => {
    const mock_argv = [
        'cargo',
        'build',
        '-p',
        'anydb_srv_mock',
        '--bin',
        'anydbd-mock'
      ],
      real_argv = ['cargo', 'build', '-p', 'anydb_srv', '--bin', 'anydbd']
    expect(daemonBuildArgv()).toEqual(mock_argv)
    expect(daemonBuildArgv('valkey', true)).toEqual(mock_argv)
    expect(daemonBuildArgv('valkey', false)).toEqual(real_argv)
    for (const engine of ['pg', 'mariadb', 'valkey', 'oracle'])
      expect(daemonBuildArgv(engine, true)).toEqual(mock_argv)
    expect(daemonBuildArgv('mariadb', false)).toEqual(real_argv)
  })

  test('daemonBuild runs the command selected by the mock mode', async () => {
    const spawn = Bun.spawn,
      log = console.log,
      call_li = []
    Bun.spawn = (arg_li) => {
      call_li.push(arg_li)
      return { exited: Promise.resolve(0) }
    }
    console.log = () => {}
    try {
      expect(await daemonBuild({ engine: 'mariadb', mock: true })).toBe(0)
      expect(await daemonBuild({ engine: 'valkey', mock: false })).toBe(0)
    } finally {
      Bun.spawn = spawn
      console.log = log
    }
    expect(call_li).toEqual([
      ['cargo', 'build', '-p', 'anydb_srv_mock', '--bin', 'anydbd-mock'],
      ['cargo', 'build', '-p', 'anydb_srv', '--bin', 'anydbd']
    ])
  })

  test('daemonBuild reports the exact command that failed', async () => {
    const spawn = Bun.spawn,
      log = console.log
    Bun.spawn = () => ({ exited: Promise.resolve(2) })
    console.log = () => {}
    try {
      await expect(daemonBuild({ engine: 'pg', mock: false })).rejects.toThrow(
        'cargo build -p anydb_srv --bin anydbd failed with exit code 2'
      )
      await expect(daemonBuild()).rejects.toThrow(
        'cargo build -p anydb_srv_mock --bin anydbd-mock failed with exit code 2'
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
      await expect(
        waitReady(DEFAULT_HOST, closedPort(), 30_000, child, log_path)
      ).rejects.toThrow(/code 5[\s\S]*FATAL: no pd endpoint/)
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
      child = Bun.spawn(
        [process.execPath, '-e', 'setTimeout(() => process.exit(4), 50)'],
        { stdout: 'ignore', stderr: 'ignore' }
      )
      writeFileSync(log_path, 'waiting\n')
      await expect(
        waitReady(DEFAULT_HOST, closedPort(), 30_000, child, log_path)
      ).rejects.toThrow('code 4')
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
      configResolve(
        optParse({}, ['--engine', 'pg', '--dsn', 'mysql://db/app']),
        {}
      )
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
    const child = await readyChild(
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"
    )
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
      for (
        let index = 0;
        index < 50 && !(await daemonLogText(log_path)).includes('ready');
        ++index
      )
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
      writeFileSync(
        bin,
        '#!/bin/sh\necho "password=$ANYDB_PASSWORD"\nexec sleep 30\n'
      )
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

  test('daemonStart wires the engine flag and its password variable', async () => {
    const log_path = tempLog('engine-start'),
      bin = join(tmpdir(), `anydb-daemon-engine-${process.pid}.sh`)
    let daemon
    try {
      writeFileSync(
        bin,
        '#!/bin/sh\necho "argv=$*"\necho "pw=$ANYDB_VALKEY_PASSWORD"\nexec sleep 30\n'
      )
      chmodSync(bin, 0o755)
      daemon = daemonStart({
        bin,
        host: DEFAULT_HOST,
        port: closedPort(),
        password: 'vk-pw',
        engine: 'valkey',
        mock: false,
        pd_endpoint_li: '10.0.0.1:2379',
        log_path
      })
      for (
        let index = 0;
        index < 50 && !(await daemonLogText(log_path)).includes('pw=');
        ++index
      )
        await Bun.sleep(20)
      const text = await daemonLogText(log_path)
      expect(text).toContain('--valkey-plain-listen')
      expect(text).not.toContain('--mock')
      expect(text).toContain('--valkey-enabled true')
      expect(text).toContain('--pg-enabled false')
      expect(text).toContain('--pd-endpoint-li 10.0.0.1:2379')
      expect(text).toContain('pw=vk-pw')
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

  test('daemonStart launches a non-mock MariaDB with the real argv', async () => {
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
        mock: false,
        pd_endpoint_li: '10.0.0.1:2379',
        log_path
      })
      for (
        let index = 0;
        index < 50 && !(await daemonLogText(log_path)).includes('argv=');
        ++index
      )
        await Bun.sleep(20)
      const text = await daemonLogText(log_path)
      expect(text).toContain('--mariadb-plain-listen')
      expect(text).toContain('--admin-listen')
      expect(text).toContain('--mariadb-enabled true')
      expect(text).toContain('--pg-enabled false')
      expect(text).toContain('--pd-endpoint-li 10.0.0.1:2379')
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
          daemonStart({ bin, host: DEFAULT_HOST, port, log_path })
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
      writeFileSync(
        bin,
        '#!/bin/sh\necho $$ > "$TEST_PID_FILE"\nexec sleep 30\n'
      )
      chmodSync(bin, 0o755)
      child = Bun.spawn([process.execPath, '-e', script], {
        env: {
          ...process.env,
          DAEMON_MODULE: pathToFileURL(join(import.meta.dirname, 'daemon.js'))
            .href,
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
      expect(
        await daemonLogErrorLi(log_path, Buffer.byteLength(header))
      ).toEqual(['ERROR: boom', 'FATAL: gone', 'PANIC: unwind'])
      expect(
        await daemonLogText(join(tmpdir(), 'anydb-daemon-missing.log'))
      ).toBe('')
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
