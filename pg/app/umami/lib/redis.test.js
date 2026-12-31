import { describe, expect, test } from 'bun:test'
import redis from './redis.js'

describe('disabled redis adapter', () => {
  test('reports disabled state for enablement probes', () => {
    expect(redis.enabled).toBe(false)
    expect(redis.client.isConnected).toBe(false)
  })

  test('fails closed on every accidental client invocation', () => {
    for (const [name, fn] of [
      ['client.connect', () => redis.client.connect()],
      ['client.get', () => redis.client.get('k')],
      ['client.set', () => redis.client.set('k', 'v')],
      ['client.del', () => redis.client.del('k')],
      ['client.incr', () => redis.client.incr('k')],
      ['client.expire', () => redis.client.expire('k', 60)],
      ['client.rateLimit', () => redis.client.rateLimit('k', 1, 60)],
      ['client.fetch', () => redis.client.fetch('k', async () => 'v')],
      ['client.remove', () => redis.client.remove('k')],
      ['client.client.get', () => redis.client.client.get('k')],
      ['client.client.set', () => redis.client.client.set('k', 'v')],
      ['client.client.del', () => redis.client.client.del('k')]
    ]) {
      expect(fn).toThrow(`Redis backend is disabled; ${name} is unavailable`)
    }
  })
})
