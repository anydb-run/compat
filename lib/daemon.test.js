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
  DEFAULT_DB,
  DEFAULT_HOST,
  DEFAULT_PASSWORD,
  DEFAULT_PORT,
  DEFAULT_USER,
  adminPort,
  childStop,
  configResolve,
  daemonArgv,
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
  // Waits for the child to install its signal handlers before the parent
  // races it with SIGTERM.
  readyChild = async (body) => {
    const child = Bun.spawn(
      [process.execPath, '-e', "console.log('ready'); " + body],
      { stdout: 'pipe', stderr: 'ignore' }
    )
    const decoder = new TextDecoder()
    for await (const chunk of child.stdout)
      if (decoder.decode(chunk).includes('ready')) break
    return child
  }

describe('shared lifecycle arguments', () => {
  test('defaults select the standalone mock and enable the build', () => {
    const opt = optParse({}, [])
    expect(opt).toMatchObject({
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
    expect(configResolve(optParse({}, []), {})).toEqual({
      host: DEFAULT_HOST,
      port: DEFAULT_PORT,
      dsn: undefined,
      external: false,
      start: true,
      build: true,
      password: DEFAULT_PASSWORD,
      bin: DEFAULT_BIN
    })
  })

  test('--password overrides ANYDB_PASSWORD and the default', () => {
    expect(
      configResolve(optParse({}, ['--password', 'flag-pw']), {
        ANYDB_PASSWORD: 'env-pw'
      }).password
    ).toBe('flag-pw')
    expect(configResolve(optParse({}, []), { ANYDB_PASSWORD: 'env-pw' }).password).toBe(
      'env-pw'
    )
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
    expect(dsnPairParse('host = db.example.com port = 6432 user = anydb')).toEqual(
      [
        ['host', 'db.example.com'],
        ['port', '6432'],
        ['user', 'anydb']
      ]
    )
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
    expect(dsnUriCheck('postgres://db/anydb')).toBe(true)
    expect(dsnUriCheck('postgresql://db/anydb')).toBe(true)
    expect(dsnUriCheck('POSTGRESQL://db/anydb')).toBe(true)
    expect(dsnUriCheck('host=db port=5432')).toBe(false)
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
    const dsn = dsnBuild(
      'db host',
      '5432',
      "o'brien",
      'p\\a ss',
      'a b'
    )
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
      '--mock',
      '--pg-plain-listen',
      '127.0.0.1:5432',
      '--admin-listen',
      '127.0.0.1:6432'
    ])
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
    const log_path = tempLog('stop'),
      log_fd = openSync(log_path, 'w'),
      child = await readyChild(
        "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"
      )
    try {
      const daemon = { child, log_fd, log_path }
      await daemonStop(daemon, 2_000)
      await daemonStop(daemon)
      expect(child.exitCode).toBe(0)
      expect(() => writeSync(log_fd, 'x')).toThrow()
    } finally {
      rmSync(log_path, { force: true })
    }
    await daemonStop(null)
  })

  test('daemonStart redirects the child output into the log file', async () => {
    const log_path = tempLog('start'),
      bin = join(tmpdir(), `anydb-daemon-fake-${process.pid}.sh`)
    writeFileSync(bin, '#!/bin/sh\necho ready\nexec sleep 30\n')
    chmodSync(bin, 0o755)
    const daemon = daemonStart({
      bin,
      host: DEFAULT_HOST,
      port: closedPort(),
      log_path
    })
    try {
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
    writeFileSync(bin, '#!/bin/sh\necho "password=$ANYDB_PASSWORD"\nexec sleep 30\n')
    chmodSync(bin, 0o755)
    process.env.ANYDB_PASSWORD = 'env-pw'
    const daemon = daemonStart({
      bin,
      host: DEFAULT_HOST,
      port: closedPort(),
      password: 'flag-pw',
      log_path
    })
    try {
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
    writeFileSync(bin, '#!/bin/sh\nexec sleep 30\n')
    chmodSync(bin, 0o755)
    const daemon = daemonStart({
        bin,
        host: DEFAULT_HOST,
        port: closedPort(),
        log_path
      }),
      log_fd = daemon.log_fd
    try {
      // The fake binary never listens, so this stops before readiness.
      await daemonStop(daemon, 2_000)
      expect(daemon.child.signalCode).toBe('SIGTERM')
      expect(() => writeSync(log_fd, 'x')).toThrow()
    } finally {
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
    writeFileSync(bin, '#!/bin/sh\necho $$ > "$TEST_PID_FILE"\nexec sleep 30\n')
    chmodSync(bin, 0o755)
    const child = Bun.spawn([process.execPath, '-e', script], {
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
    let pid = 0
    try {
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
    expect(await daemonLogErrorLi(log_path, Buffer.byteLength(header))).toEqual(
      ['ERROR: boom', 'FATAL: gone', 'PANIC: unwind']
    )
    expect(
      await daemonLogText(join(tmpdir(), 'anydb-daemon-missing.log'))
    ).toBe('')
    expect(await daemonLogErrorLi('')).toEqual([])
    rmSync(log_path, { force: true })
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
