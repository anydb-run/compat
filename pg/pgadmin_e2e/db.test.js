import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_ENV_FILE,
  DEFAULT_PG_COMPOSE,
  PSQL_BASE_LI,
  cfgBuild,
  envParse,
  psqlEnv,
  psqlPrefixLi
} from './db.js'

describe('environment parsing', () => {
  test('reads KEY=VALUE, comments and quoted values', () => {
    const env = envParse(
      '# comment\nPG_PORT=15432\nPGADMIN_PASSWORD="p w"\n\nBAD LINE\nX=\n'
    )
    expect(env).toEqual({
      PG_PORT: '15432',
      PGADMIN_PASSWORD: 'p w',
      X: ''
    })
  })
})

describe('configuration', () => {
  test('defaults target the local compose project', () => {
    const cfg = cfgBuild({})
    expect(cfg.env_file).toBe(DEFAULT_ENV_FILE)
    expect(cfg.pg_compose_file).toBe(DEFAULT_PG_COMPOSE)
    expect(cfg.pg_container).toBe('anydb-pg')
    expect(cfg.pg19.kind).toBe('docker')
    expect(cfg.pg19.service).toBe('postgres')
    expect(cfg.pg19.pgoptions).toContain('TimeZone=UTC')
    expect(cfg.pg19.pgoptions).toContain('DateStyle=ISO,MDY')
    expect(cfg.tikvd.kind).toBe('host')
    expect(cfg.repl.chunk).toBe(2000)
    expect(cfg.repl.dml).toBe(50000)
    expect(cfg.repl.sslmode).toBe('disable')
    expect(cfg.pgadmin.server).toBe('anydbd')
  })

  test('honors overrides and derives subscription hosts', () => {
    const cfg = cfgBuild({
      PG_PORT: '25432',
      ANYDBD_KIND: 'docker',
      ANYDBD_HOST: 'tikvd.internal',
      ANYDBD_PORT: '6543',
      PGADMIN_PORT: '25050',
      PG_REPL_CHUNK: '500',
      PG_REPL_DML: '1000',
      PG_REPL_RECONNECT: '0'
    })
    expect(cfg.pg19.port).toBe(25432)
    expect(cfg.tikvd.kind).toBe('docker')
    expect(cfg.tikvd.host).toBe('tikvd.internal')
    expect(cfg.tikvd.port).toBe(6543)
    expect(cfg.pgadmin.url).toBe('http://127.0.0.1:25050')
    expect(cfg.repl.chunk).toBe(500)
    expect(cfg.repl.dml).toBe(1000)
    expect(cfg.repl.reconnect).toBe(false)
    expect(cfg.repl.pg19_from_tikvd_host).toBe('anydb-pg')
    expect(cfg.repl.pg19_from_tikvd_port).toBe(5432)
    expect(cfg.repl.tikvd_from_pg19_host).toBe('anydbd')
  })

  test('docker exec options precede the service and command', () => {
    const cfg = cfgBuild({
      ANYDBD_KIND: 'docker',
      ANYDBD_COMPOSE_FILE: '/x.yml'
    })
    const prefix = psqlPrefixLi(cfg.pg19, 'pg19'),
      service_at = prefix.indexOf('postgres'),
      first_e = prefix.indexOf('-e'),
      psql_at = prefix.indexOf('psql')
    expect(service_at).toBeGreaterThan(first_e)
    expect(psql_at).toBeGreaterThan(service_at)
    expect(prefix).toContain('PGPASSWORD=anydb')
    expect(prefix).toContain('-e')
    expect(psqlPrefixLi({ kind: 'host', host: 'h', port: 1 }, 'h')).toEqual([
      'psql'
    ])
    expect(psqlEnv({ password: 'p', pgoptions: '-c TimeZone=UTC' })).toEqual({
      PGPASSWORD: 'p',
      PGOPTIONS: '-c TimeZone=UTC'
    })
  })

  test('psql command base never prompts and stops on error', () => {
    expect(PSQL_BASE_LI).toContain('-w')
    expect(PSQL_BASE_LI).toContain('-X')
    expect(PSQL_BASE_LI.join(' ')).toContain('ON_ERROR_STOP=1')
    expect(PSQL_BASE_LI.join(' ')).toContain('pager=off')
  })
})
