import { describe, expect, test } from 'bun:test'
import {
  CFG_ANYDB_PORT,
  CFG_BUILD,
  CFG_CONFIG,
  CFG_DSN,
  CFG_EXTERNAL,
  CFG_HOST,
  CFG_JSON,
  CFG_PASSWORD,
  CFG_PD_ENDPOINT_LI,
  CFG_VALKEY_PORT,
  CONTAINER_PRIMARY,
  CONTAINER_REPLICA,
  VALKEY_IMAGE,
  cfgResolve,
  containerCheck,
  endpointText,
  imageCheck,
  portParse
} from './config.js'

const freeSeq = (port_li) => {
  let index = 0
  return () => port_li[index++]
}

describe('portParse', () => {
  test('accepts every TCP port in range', () => {
    expect(portParse('port', '6379')).toBe(6379)
    expect(portParse('port', 1)).toBe(1)
    expect(portParse('port', '65535')).toBe(65535)
  })

  test('rejects empty, fractional and out-of-range values', () => {
    for (const raw of ['', '  ', 0, '65536', -1, 1.5, 'abc'])
      expect(() => portParse('port', raw)).toThrow('--port')
  })
})

describe('containerCheck', () => {
  test('accepts the fixed suite names', () => {
    expect(containerCheck(CONTAINER_PRIMARY)).toBe(CONTAINER_PRIMARY)
    expect(containerCheck(CONTAINER_REPLICA)).toBe(CONTAINER_REPLICA)
  })

  test('rejects a name Docker would refuse', () => {
    for (const name of ['', '-bad', 'a b', 'a/b'])
      expect(() => containerCheck(name)).toThrow('invalid container name')
  })
})

describe('cfgResolve', () => {
  const pd = '127.0.0.1:2379'

  test('allocates both free ports and keeps the tuple slots stable', () => {
    const cfg = cfgResolve({ 'pd-endpoint-li': pd }, {}, freeSeq([7001, 7002]))
    expect(cfg[CFG_HOST]).toBe('127.0.0.1')
    expect(cfg[CFG_ANYDB_PORT]).toBe(7001)
    expect(cfg[CFG_VALKEY_PORT]).toBe(7002)
    expect(cfg[CFG_PD_ENDPOINT_LI]).toBe(pd)
    expect(cfg[CFG_CONFIG]).toBeUndefined()
    expect(cfg[CFG_PASSWORD]).toBe('secret')
    expect(cfg[CFG_BUILD]).toBe(true)
    expect(cfg[CFG_JSON]).toBe(false)
    expect(cfg[CFG_EXTERNAL]).toBe(false)
    expect(cfg[CFG_DSN]).toBeUndefined()
  })

  test('honours explicit ports, environment and flags', () => {
    const cfg = cfgResolve(
      { port: '7003', 'repl-port': '7004', 'no-build': true, json: true },
      { ANYDB_PD_ENDPOINT_LI: pd, ANYDB_VALKEY_PASSWORD: 'other' },
      freeSeq([])
    )
    expect(cfg[CFG_ANYDB_PORT]).toBe(7003)
    expect(cfg[CFG_VALKEY_PORT]).toBe(7004)
    expect(cfg[CFG_PD_ENDPOINT_LI]).toBe(pd)
    expect(cfg[CFG_PASSWORD]).toBe('other')
    expect(cfg[CFG_BUILD]).toBe(false)
    expect(cfg[CFG_JSON]).toBe(true)
  })

  test('requires a control plane for a locally started daemon', () => {
    expect(() => cfgResolve({}, {}, freeSeq([7001, 7002]))).toThrow(
      '--pd-endpoint-li'
    )
  })

  test('accepts a configuration file instead of a PD endpoint', () => {
    const cfg = cfgResolve({ config: './anydb.nt' }, {}, freeSeq([7001, 7002]))
    expect(cfg[CFG_CONFIG]).toBe('./anydb.nt')
  })

  test('an external DSN skips the local control-plane requirement', () => {
    const cfg = cfgResolve(
      { dsn: 'valkey://127.0.0.1:7001/anydb' },
      {},
      freeSeq([7002])
    )
    expect(cfg[CFG_EXTERNAL]).toBe(true)
    expect(cfg[CFG_DSN]).toBe('valkey://127.0.0.1:7001/anydb')
  })

  test('rejects two equal endpoints', () => {
    expect(() =>
      cfgResolve(
        { port: '7001', 'repl-port': '7001', 'pd-endpoint-li': pd },
        {},
        freeSeq([])
      )
    ).toThrow('must differ')
  })
})

describe('imageCheck', () => {
  test('returns the image when it is cached', () => {
    expect(imageCheck(VALKEY_IMAGE, true)).toBe(VALKEY_IMAGE)
  })

  test('fails with the exact pre-pull command', () => {
    expect(() => imageCheck(VALKEY_IMAGE, false)).toThrow(
      `docker pull ${VALKEY_IMAGE}`
    )
  })
})

test('endpointText joins host and port', () => {
  expect(endpointText('127.0.0.1', 6379)).toBe('127.0.0.1:6379')
})
