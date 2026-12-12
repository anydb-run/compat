import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_GO,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_TIMEOUT,
  GO_BUILD_TAG,
  endpointText,
  goTestArgv,
  goVetArgv
} from './config.js'

describe('endpointText', () => {
  test('joins the default loopback endpoint', () => {
    expect(endpointText()).toBe(`${DEFAULT_HOST}:${DEFAULT_PORT}`)
  })

  test('keeps an explicit host and port', () => {
    expect(endpointText('10.0.0.5', '7001')).toBe('10.0.0.5:7001')
  })
})

describe('goVetArgv', () => {
  test('builds the web-tagged vet command', () => {
    expect(goVetArgv()).toEqual([
      DEFAULT_GO,
      'vet',
      '-tags',
      GO_BUILD_TAG,
      './...'
    ])
  })

  test('honours an explicit Go toolchain', () => {
    expect(goVetArgv('/opt/go/bin/go')).toEqual([
      '/opt/go/bin/go',
      'vet',
      '-tags',
      GO_BUILD_TAG,
      './...'
    ])
  })
})

describe('goTestArgv', () => {
  test('runs every scenario once with the web build tag', () => {
    expect(goTestArgv()).toEqual([
      DEFAULT_GO,
      'test',
      '-tags',
      GO_BUILD_TAG,
      '-count=1',
      '-timeout',
      DEFAULT_TIMEOUT,
      './...'
    ])
  })

  test('passes an explicit timeout through', () => {
    expect(goTestArgv('go1.27', '5m')).toEqual([
      'go1.27',
      'test',
      '-tags',
      GO_BUILD_TAG,
      '-count=1',
      '-timeout',
      '5m',
      './...'
    ])
  })
})
