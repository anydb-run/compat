// End-to-end BullMQ scenarios against a live `anydbd` Valkey listener.
//
// Every scenario drives the real upstream `Queue`, `Worker`, `QueueEvents`,
// `FlowProducer` and `JobScheduler` classes, so the complete `src/commands`
// Lua surface runs on the server. A failure prints its scenario name and exits
// non-zero through `suiteRun`.

import assert from 'node:assert/strict'
import { RedisClient } from 'bun'
import { pathToFileURL } from 'node:url'
import {
  BATCH_ARG_CNT,
  CACHE_ENTRY,
  connectionOf,
  keyPrefixOf,
  queueNameOf,
  redisUrl,
  scenarioIncluded
} from './config.js'

const TIMEOUT_MS = 20_000

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Waits for `count` matching events and rejects past the deadline.
export const eventWaitN = (
  emitter,
  name,
  count,
  label,
  filter = () => true,
  timeout_ms = TIMEOUT_MS
) =>
  new Promise((resolve, reject) => {
    const got = [],
      timer = setTimeout(() => {
        emitter.off(name, on)
        reject(new Error(`timeout waiting for ${count} ${name}: ${label}`))
      }, timeout_ms),
      on = (...args) => {
        if (!filter(...args)) return
        got.push(args)
        if (got.length >= count) {
          clearTimeout(timer)
          emitter.off(name, on)
          resolve(got)
        }
      }
    emitter.on(name, on)
  })

// Resolves once `predicate` is true, polling between event deliveries.
const waitUntil = async (predicate, label, timeout_ms = TIMEOUT_MS) => {
  const deadline = Date.now() + timeout_ms
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timeout waiting for ${label}`)
    await wait(20)
  }
}

// Builds one isolated queue identity and its ioredis options.
const queueBase = (ctx, scenario) => ({
  name: queueNameOf(scenario, ctx.pid),
  prefix: keyPrefixOf(scenario),
  connection: connectionOf(ctx.host, ctx.port, ctx.password)
})

// Removes every key a scenario created; queue names are already isolated.
const queueDrop = async (queue) => {
  await queue.obliterate({ force: true })
}

const scenario_li = [],
  scenario = (name, run) => scenario_li.push([name, run])

scenario('queue-roundtrip', async (bull, ctx) => {
  const { name, prefix, connection } = queueBase(ctx, 'queue-roundtrip'),
    queue = new bull.Queue(name, { connection, prefix }),
    events = new bull.QueueEvents(name, { connection, prefix })
  await events.waitUntilReady()
  const seen_li = []
  events.on('active', ({ jobId }) => seen_li.push(['active', jobId]))
  events.on('completed', ({ jobId, returnvalue }) =>
    seen_li.push(['completed', jobId, returnvalue])
  )
  const worker = new bull.Worker(
    name,
    async (job) => ({ doubled: job.data.n * 2 }),
    { connection, prefix }
  )
  await worker.waitUntilReady()
  const job = await queue.add('double', { n: 21 }, { jobId: `${name}-1` }),
    [completed] = await eventWaitN(worker, 'completed', 1, 'queue-roundtrip')
  assert.deepEqual(completed[1], { doubled: 42 })
  await waitUntil(() => seen_li.length === 2, 'queue events')
  assert.deepEqual(seen_li.map(([kind]) => kind).sort(), [
    'active',
    'completed'
  ])
  const completedEvent = seen_li.find(([kind]) => kind === 'completed')
  assert.deepEqual(completedEvent[2], { doubled: 42 })
  assert.equal(completedEvent[1], job.id)
  const counts = await queue.getJobCounts('waiting', 'active', 'completed')
  assert.equal(counts.completed, 1)
  assert.equal(counts.waiting, 0)
  assert.equal(counts.active, 0)
  await worker.close()
  await events.close()
  await queueDrop(queue)
  await queue.close()
})

scenario('delayed-priority', async (bull, ctx) => {
  const { name, prefix, connection } = queueBase(ctx, 'delayed-priority'),
    queue = new bull.Queue(name, { connection, prefix }),
    order_li = [],
    completedAt = new Map()
  const addedAt = Date.now(),
    high = await queue.add('high', { rank: 1 }, { priority: 1 }),
    mid = await queue.add('mid', { rank: 2 }, { priority: 5 }),
    low = await queue.add('low', { rank: 3 }, { priority: 10 }),
    later = await queue.add('later', { rank: 4 }, { delay: 1_500 })
  const worker = new bull.Worker(
    name,
    async (job) => {
      order_li.push(job.name)
      completedAt.set(job.id, Date.now())
      return job.name
    },
    { connection, prefix, concurrency: 1 }
  )
  const completed = eventWaitN(worker, 'completed', 4, 'delayed-priority')
  await worker.waitUntilReady()
  await completed
  assert.deepEqual(order_li, ['high', 'mid', 'low', 'later'])
  assert.equal(completedAt.has(high.id), true)
  assert.equal(completedAt.has(mid.id), true)
  assert.equal(completedAt.has(low.id), true)
  const delayedFor = completedAt.get(later.id) - addedAt
  assert.ok(delayedFor >= 1_200, `delayed job ran after ${delayedFor}ms`)
  assert.equal(await queue.getJobState(later.id), 'completed')
  await worker.close()
  await queueDrop(queue)
  await queue.close()
})

scenario('job-scheduler', async (bull, ctx) => {
  const { name, prefix, connection } = queueBase(ctx, 'job-scheduler'),
    queue = new bull.Queue(name, { connection, prefix }),
    worker = new bull.Worker(name, async (job) => job.data.tick, {
      connection,
      prefix
    })
  const completed = eventWaitN(worker, 'completed', 3, 'job-scheduler')
  await worker.waitUntilReady()
  await queue.upsertJobScheduler(
    'tick',
    { every: 300 },
    { name: 'tick', data: { tick: 1 }, opts: { removeOnComplete: 100 } }
  )
  const scheduler_li = await queue.getJobSchedulers()
  assert.equal(scheduler_li.length, 1)
  assert.equal(scheduler_li[0].key, 'tick')
  assert.equal(scheduler_li[0].every, 300)
  const completion_li = await completed
  assert.ok(completion_li.every(([job]) => job.name === 'tick'))
  assert.equal(await queue.removeJobScheduler('tick'), true)
  assert.deepEqual(await queue.getJobSchedulers(), [])
  await worker.close()
  await queueDrop(queue)
  await queue.close()
})

scenario('flow-producer', async (bull, ctx) => {
  const { name, prefix, connection } = queueBase(ctx, 'flow-producer'),
    queue = new bull.Queue(name, { connection, prefix }),
    flow = new bull.FlowProducer({ connection, prefix }),
    order_li = []
  const worker = new bull.Worker(
    name,
    async (job) => {
      order_li.push(job.name)
      return job.name
    },
    { connection, prefix }
  )
  const completed = eventWaitN(worker, 'completed', 4, 'flow-producer')
  await worker.waitUntilReady()
  const tree = await flow.add({
    name: 'parent',
    queueName: name,
    data: {},
    children: [
      { name: 'child-a', queueName: name, data: {} },
      {
        name: 'child-b',
        queueName: name,
        data: {},
        children: [{ name: 'grand', queueName: name, data: {} }]
      }
    ]
  })
  await completed
  // Only the grandchild edge is ordered; the two root children may run in any
  // order, but the parent waits for both of them.
  assert.ok(order_li.indexOf('grand') < order_li.indexOf('child-b'))
  assert.ok(order_li.indexOf('child-a') < order_li.indexOf('parent'))
  assert.ok(order_li.indexOf('child-b') < order_li.indexOf('parent'))
  assert.equal(await tree.job.getState(), 'completed')
  await worker.close()
  await flow.close()
  await queueDrop(queue)
  await queue.close()
})

scenario('rate-limit', async (bull, ctx) => {
  const { name, prefix, connection } = queueBase(ctx, 'rate-limit'),
    queue = new bull.Queue(name, { connection, prefix }),
    start_li = []
  const worker = new bull.Worker(
    name,
    async () => {
      start_li.push(Date.now())
      await wait(60)
      return 'ok'
    },
    {
      connection,
      prefix,
      concurrency: 4,
      limiter: { max: 2, duration: 700 }
    }
  )
  const completed = eventWaitN(
    worker,
    'completed',
    6,
    'rate-limit',
    undefined,
    30_000
  )
  await worker.waitUntilReady()
  await queue.addBulk(
    Array.from({ length: 6 }, (_, idx) => ({
      name: 'limited',
      data: { idx }
    }))
  )
  await completed
  start_li.sort((left, right) => left - right)
  assert.equal(start_li.length, 6)
  // The limiter admits two jobs per 700ms window, so the third and fifth start
  // land in later windows instead of bursting past `max`.
  assert.ok(
    start_li[2] - start_li[0] >= 500,
    `third start after ${start_li[2] - start_li[0]}ms`
  )
  assert.ok(
    start_li[4] - start_li[2] >= 500,
    `fifth start after ${start_li[4] - start_li[2]}ms`
  )
  await worker.close()
  await queueDrop(queue)
  await queue.close()
})

scenario('lock-renewal', async (bull, ctx) => {
  const { name, prefix, connection } = queueBase(ctx, 'lock-renewal'),
    queue = new bull.Queue(name, { connection, prefix }),
    stalled_li = [],
    extend_li = []
  const worker = new bull.Worker(
    name,
    async (job) => {
      extend_li.push(await job.extendLock(job.token, 2_000))
      await wait(2_200)
      return 'renewed'
    },
    {
      connection,
      prefix,
      lockDuration: 500,
      stalledInterval: 500,
      maxStalledCount: 1
    }
  )
  worker.on('stalled', (jobId) => stalled_li.push(jobId))
  const completedWait = eventWaitN(
    worker,
    'completed',
    1,
    'lock-renewal',
    undefined,
    30_000
  )
  await worker.waitUntilReady()
  const job = await queue.add('long', { hold: true }),
    [completed] = await completedWait
  assert.equal(completed[1], 'renewed')
  assert.deepEqual(stalled_li, [])
  assert.equal(extend_li.length, 1)
  assert.ok(extend_li[0] > 0, 'extendLock must own the job lock')
  assert.equal(await job.getState(), 'completed')
  await worker.close()
  await queueDrop(queue)
  await queue.close()
})

scenario('retry-backoff', async (bull, ctx) => {
  const { name, prefix, connection } = queueBase(ctx, 'retry-backoff'),
    queue = new bull.Queue(name, { connection, prefix }),
    attempt_li = []
  const worker = new bull.Worker(
    name,
    async (job) => {
      attempt_li.push(Date.now())
      if (job.attemptsMade < 2) throw new Error('transient')
      return 'recovered'
    },
    { connection, prefix }
  )
  const failed = eventWaitN(worker, 'failed', 2, 'retry-backoff'),
    completed = eventWaitN(
      worker,
      'completed',
      1,
      'retry-backoff',
      undefined,
      30_000
    )
  await worker.waitUntilReady()
  const job = await queue.add(
    'flaky',
    { payload: 1 },
    { attempts: 3, backoff: { type: 'fixed', delay: 150 } }
  )
  await failed
  await completed
  const loaded = await bull.Job.fromId(queue, job.id)
  assert.equal(loaded.attemptsMade, 3)
  assert.equal(await loaded.getState(), 'completed')
  assert.equal(attempt_li.length, 3)
  assert.ok(attempt_li[2] - attempt_li[0] >= 200, 'backoff must space attempts')
  await worker.close()
  await queueDrop(queue)
  await queue.close()
})

scenario('binary-payload', async (bull, ctx) => {
  const { name, prefix, connection } = queueBase(ctx, 'binary-payload'),
    queue = new bull.Queue(name, { connection, prefix }),
    jobName = 'nul\u0000ffÿend',
    data = { text: 'a\u0000bÿc', bytes: [0, 255] },
    expectedReturn = 'r\u0000ÿ',
    seen_li = []
  const worker = new bull.Worker(
    name,
    async (job) => {
      seen_li.push([job.name, job.data])
      return expectedReturn
    },
    { connection, prefix }
  )
  const completedWait = eventWaitN(worker, 'completed', 1, 'binary-payload')
  await worker.waitUntilReady()
  const job = await queue.add(jobName, data),
    [completed] = await completedWait
  assert.equal(completed[1], expectedReturn)
  assert.equal(seen_li[0][0], jobName)
  assert.deepEqual(seen_li[0][1], data)
  const loaded = await bull.Job.fromId(queue, job.id)
  assert.equal(loaded.name, jobName)
  assert.deepEqual(loaded.data, data)
  assert.equal(loaded.returnvalue, expectedReturn)
  // JSON payloads cannot carry a raw 0xFF octet, so the same connection also
  // stores one verbatim and reads both octets back through the Lua byte view.
  const raw = new RedisClient(redisUrl(ctx.host, ctx.port, ctx.password)),
    binKey = `${prefix}:raw:${ctx.pid}`
  await raw.connect()
  await raw.send('SET', [binKey, Buffer.from([0x00, 0xff, 0x41])])
  assert.equal(await raw.send('STRLEN', [binKey]), 3)
  const byteAt = async (idx) =>
    raw.send('EVAL', [
      `return string.byte(redis.call('GET', KEYS[1]), ${idx})`,
      '1',
      binKey
    ])
  assert.equal(await byteAt(1), 0)
  assert.equal(await byteAt(2), 255)
  await raw.send('DEL', [binKey])
  raw.close()
  await worker.close()
  await queueDrop(queue)
  await queue.close()
})

scenario('admin-lifecycle', async (bull, ctx) => {
  const { name, prefix, connection } = queueBase(ctx, 'admin-lifecycle'),
    metrics = { maxDataPoints: 10 },
    queue = new bull.Queue(name, { connection, prefix, metrics }),
    worker = new bull.Worker(name, async () => 'done', {
      connection,
      prefix,
      metrics
    }),
    completed = eventWaitN(worker, 'completed', 1, 'admin-lifecycle')
  await worker.waitUntilReady()
  const job = await queue.add('metric', { idx: 1 })
  await completed
  await worker.close()
  const metric = await queue.getMetrics('completed', 0, 10)
  assert.ok(metric.meta.count >= 1, 'completed metric must be recorded')

  // A delayed job is re-prioritized, promoted and then listed by range before
  // the clean and drain scripts remove it.
  const delayed = await queue.add('later', { idx: 2 }, { delay: 60_000 })
  assert.equal(await delayed.getState(), 'delayed')
  await delayed.changePriority({ priority: 2 })
  await queue.promoteJobs(10)
  const state = await delayed.getState()
  assert.ok(state === 'waiting' || state === 'prioritized')
  const priorityCnt = await queue.getCountsPerPriority([0, 2])
  assert.ok(
    Object.values(priorityCnt).reduce((sum, cnt) => sum + cnt, 0) >= 1,
    'promoted job must be counted by priority'
  )
  const range_li = await queue.getRanges(['wait', 'prioritized'], 0, 10)
  assert.ok(range_li.includes(delayed.id))
  const clean_li = await queue.clean(0, 100, 'wait')
  assert.ok(clean_li.includes(delayed.id))
  assert.equal((await queue.getJobCounts('waiting')).waiting, 0)
  await queue.drain(true)
  assert.equal((await queue.getJobCounts()).waiting, 0)
  assert.equal((await queue.getJobCounts()).active, 0)
  assert.equal(await queue.getJobState(job.id), 'completed')
  await queueDrop(queue)
  await queue.close()
})

scenario('bulk-unpack-7000', async (bull, ctx) => {
  const { name, prefix } = queueBase(ctx, 'bulk-unpack-7000'),
    queue = new bull.Queue(name, {
      connection: connectionOf(ctx.host, ctx.port, ctx.password),
      prefix
    }),
    raw = new RedisClient(redisUrl(ctx.host, ctx.port, ctx.password)),
    pausedKey = queue.toKey('paused'),
    waitKey = queue.toKey('wait')
  await raw.connect()
  await queue.pause()
  await raw.send('DEL', [pausedKey, waitKey])
  await raw.send('RPUSH', [waitKey, 'seed'])
  const paused_arg_li = [pausedKey]
  for (let idx = 0; idx < BATCH_ARG_CNT; ++idx) paused_arg_li.push(`bulk${idx}`)
  assert.equal(await raw.send('RPUSH', paused_arg_li), BATCH_ARG_CNT)
  await queue.resume()
  const waitLen = await raw.send('LLEN', [waitKey])
  // The resume script moves the paused list through one 7,000-argument
  // `unpack`, so the seed row is the only one left out of the batch.
  assert.equal(waitLen, BATCH_ARG_CNT + 1)
  await raw.send('DEL', [pausedKey, waitKey])
  raw.close()
  await queueDrop(queue)
  await queue.close()
})

scenario('resp3-bun-client', async (bull, ctx) => {
  const { name, prefix } = queueBase(ctx, 'resp3-bun-client'),
    raw = new RedisClient(redisUrl(ctx.host, ctx.port, ctx.password)),
    client = bull.createBunRedisClient(raw)
  await client.connect()
  const info = await client.sendCommand('CLIENT', ['INFO'])
  assert.match(info, /resp=3/)
  const queue = new bull.Queue(name, { connection: client, prefix }),
    worker = new bull.Worker(
      name,
      async (job) => ({ doubled: job.data.n * 2 }),
      { connection: client, prefix }
    )
  const completedWait = eventWaitN(worker, 'completed', 1, 'resp3-bun-client')
  await worker.waitUntilReady()
  await queue.add('double', { n: 7 })
  const [completed] = await completedWait
  assert.deepEqual(completed[1], { doubled: 14 })
  await worker.close()
  await queueDrop(queue)
  await queue.close()
  await client.quit()
})

// Runs the selected scenarios and returns the process exit code.
export const suiteRun = async (ctx) => {
  const bull = await import(pathToFileURL(CACHE_ENTRY).href),
    selected_li = ctx.scenario_li ?? []
  let failed = 0,
    ran = 0
  for (const [name, run] of scenario_li) {
    if (!scenarioIncluded(selected_li, name)) continue
    const started = Date.now()
    ++ran
    try {
      await run(bull, ctx)
      console.log(`PASS ${name} (${Date.now() - started}ms)`)
    } catch (err) {
      ++failed
      console.error(`FAIL ${name}: ${err?.stack ?? err}`)
    }
  }
  console.log(`bullmq e2e: ${ran - failed}/${ran} scenarios passed`)
  if (ran === 0) console.error('no scenario selected')
  return ran > 0 && failed === 0 ? 0 : 1
}

// Allows a direct run against an already listening daemon.
if (import.meta.main) {
  const { parseArgs } = await import('node:util'),
    { values } = parseArgs({
      options: {
        host: { type: 'string', default: '127.0.0.1' },
        port: { type: 'string', default: '6379' },
        password: { type: 'string', default: 'secret' },
        scenario: { type: 'string', multiple: true, default: [] }
      }
    })
  process.exit(
    await suiteRun({
      host: values.host,
      port: values.port,
      password: values.password,
      pid: process.pid,
      scenario_li: values.scenario
    })
  )
}
