// Persistent PG-wire + S3 HTTP SigV4 data plane for cluster chaos and handoff tests.

import { lstatSync } from 'node:fs'
import { pgConnect } from '../pg/sqllogictest/wire.js'
import { isAnyDbRequestId, signSigV4Headers, verifyS3Endpoint } from '../s3/config.js'
import { hexToBytes, keyToHex, sha256Hex } from './ledger.js'

const formatHost = (host) => (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host)
const AK1_ACCESS_KEY_RE = /^AK[0-9A-Fa-f]{32}$/i
const AK2_ACCESS_KEY_RE = /^AK2[0-9A-Fa-f]{48}$/

const assertValidS3AccessKey = (accessKey, { requireAk2 = true } = {}) => {
  if (typeof accessKey !== 'string' || !accessKey) {
    throw new Error('S3 target requires a non-empty accessKey')
  }
  if (AK1_ACCESS_KEY_RE.test(accessKey)) {
    throw new Error(
      `legacy AK1 S3 access key is unsupported; expected AK2<48hex> (got ${JSON.stringify(accessKey)})`
    )
  }
  if (requireAk2 && !AK2_ACCESS_KEY_RE.test(accessKey)) {
    throw new Error(
      `invalid S3 access key format; expected AK2<48hex> (got ${JSON.stringify(accessKey)})`
    )
  }
  return accessKey
}

const parseFiniteFenceNum = (raw) => {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN
  if (typeof raw === 'string') {
    if (raw.trim() === '') return NaN
    const num = Number(raw)
    return Number.isFinite(num) ? num : NaN
  }
  return NaN
}

const parseS3Endpoint = (raw, defaultRegion) => {
  const parsed = new URL(String(raw))
  let endpoint = ''
  if (parsed.protocol === 's3:') {
    if (!parsed.hostname) {
      throw new Error(`invalid S3 DSN ${JSON.stringify(raw)}`)
    }
    endpoint = `http://${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`
  } else if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    endpoint = `${parsed.protocol}//${parsed.host}`
  } else {
    throw new Error(`unsupported S3 URI scheme ${JSON.stringify(parsed.protocol)}`)
  }
  const urlAccessKey = parsed.username ? decodeURIComponent(parsed.username) : null
  const urlSecretKey = parsed.password ? decodeURIComponent(parsed.password) : null
  return {
    endpoint: endpoint.replace(/\/+$/, ''),
    urlAccessKey,
    urlSecretKey,
    region: defaultRegion
  }
}

const isLocalAdminUdsAvailable = (driver, nodeId) => {
  if (driver?.mode !== 'local') return false
  if (typeof driver?.adminUdsWitnessStatus !== 'function') return false
  const spec = typeof driver.getSpec === 'function' ? driver.getSpec(nodeId) : null
  if (!spec?.adminUds) return false
  try {
    lstatSync(spec.adminUds)
    return true
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return false
    }
    throw err
  }
}

// Persistent PG-wire + S3 HTTP SigV4 data plane backed by server-side row-lock
// fencing (`chaos_fence_<prefix>`) and isolated KV ledger (`chaos_ledger_<prefix>`).
export const createPgCliDataPlane = (driver, options = {}) => {
  const safePrefix = String(driver.topology.keyspacePrefix).replace(/[^A-Za-z0-9_]/g, '_'),
    kvTable = `chaos_ledger_${safePrefix}`,
    fenceTable = `chaos_fence_${safePrefix}`,
    resolvedBucket = (
      options.s3Bucket ??
      driver.s3Bucket ??
      process.env.ANYDB_S3_BUCKET ??
      `chaos-${safePrefix.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`
    )
      .slice(0, 63)
      .replace(/^-+|-+$/g, '0'),
    connectImpl = options.pgConnectImpl ?? driver.pgConnectFn ?? pgConnect,
    fetchImpl = options.fetchImpl ?? driver.fetchFn ?? ((url, init) => fetch(url, init)),
    pgUser = driver.pgLoginUser ?? 'anydb@root',
    pgPassword =
      driver.pgPassword ??
      process.env.ANYDB_INIT_PASSWORD ??
      process.env.ANYDB_POSTGRESQL_PASSWORD ??
      'cluster-chaos-test-pw',
    sessionsByNode = new Map(),
    ensuredBuckets = new Set(),
    verifiedS3Endpoints = new Set(),
    verifyS3Opt = options.verifyS3Endpoint ?? driver.verifyS3Endpoint ?? true

  let schemaReady = false
  let cachedS3Cred = null
  let mintS3CredPromise = null

  const getNodePool = (nodeId) => {
    let entry = sessionsByNode.get(nodeId)
    if (!entry) {
      entry = { idle: [], active: new Set() }
      sessionsByNode.set(nodeId, entry)
    }
    return entry
  }

  const acquireSession = async (nodeId, { allowPool = true } = {}) => {
    const entry = getNodePool(nodeId)
    if (allowPool && entry.idle.length > 0) {
      const client = entry.idle.pop()
      entry.active.add(client)
      return { client, fromPool: true }
    }
    const spec = driver.getSpec(nodeId)
    if (!spec.pgPort) {
      throw new Error(`node ${nodeId} has no pgPort configured`)
    }
    let client
    try {
      client = await connectImpl({
        host: spec.bindIp,
        port: spec.pgPort,
        user: pgUser,
        password: pgPassword,
        database: 'postgres',
        raw_rows: true,
        timeout_ms: options.pgTimeoutMs
      })
    } catch (err) {
      if (err && typeof err === 'object') {
        err.isTransportError = true
      }
      throw err
    }
    entry.active.add(client)
    return { client, fromPool: false }
  }

  const releaseSession = (nodeId, client, broken) => {
    const entry = sessionsByNode.get(nodeId)
    if (!entry) {
      try {
        client.close()
      } catch {
        // Ignore close errors on already-evicted session.
      }
      return
    }
    entry.active.delete(client)
    if (broken) {
      try {
        client.close()
      } catch {
        // Ignore close errors on broken socket.
      }
      return
    }
    entry.idle.push(client)
  }

  const invalidateNode = (nodeId) => {
    for (const key of verifiedS3Endpoints) {
      if (key.startsWith(`${nodeId}:`)) {
        verifiedS3Endpoints.delete(key)
      }
    }
    const entry = sessionsByNode.get(nodeId)
    if (!entry) return
    sessionsByNode.delete(nodeId)
    for (const client of [...entry.idle, ...entry.active]) {
      try {
        client.close()
      } catch {
        // Ignore close errors during node invalidation.
      }
    }
  }

  const closeAllSessions = async () => {
    for (const nodeId of Array.from(sessionsByNode.keys())) {
      invalidateNode(nodeId)
    }
  }

  const withPgSession = async (nodeId, fn) => {
    let { client, fromPool } = await acquireSession(nodeId)
    let broken = false
    let queryCount = 0
    const runSql = async (sql) => {
      let res
      for (;;) {
        try {
          res = await client.query(sql)
          break
        } catch (err) {
          // Only reconnect once on the first packet of a pooled idle socket
          // (before any SQL/transaction begins); never retry mid-transaction.
          if (fromPool && queryCount === 0) {
            releaseSession(nodeId, client, true)
            broken = true
            ;({ client, fromPool } = await acquireSession(nodeId, { allowPool: false }))
            broken = false
            continue
          }
          broken = true
          if (err && typeof err === 'object') {
            err.isTransportError = true
          }
          throw err
        }
      }
      queryCount += 1
      if (res?.error) {
        const sqlstate = res.error.code ? `[${res.error.code}] ` : ''
        throw new Error(`pg error ${sqlstate}${res.error.message || 'unknown backend error'}`)
      }
      return {
        columns: res?.column_li ?? [],
        rows: res?.row_li ?? [],
        tag: res?.tag ?? null
      }
    }
    try {
      return await fn(runSql)
    } finally {
      releaseSession(nodeId, client, broken)
    }
  }

  const resolveWritableNodeId = (preferredId = null) => {
    if (preferredId !== null && preferredId !== undefined) return preferredId
    const fallback = driver.runningNodes()[0] ?? driver.topology.nodes[0]
    if (!fallback) throw new Error('no anydbd nodes configured in topology')
    return fallback.nodeId
  }

  const ensureTables = async (nodeId) => {
    if (schemaReady) return
    const targetNodeId = resolveWritableNodeId(nodeId)
    await withPgSession(targetNodeId, async (runSql) => {
      await runSql(
        `CREATE TABLE IF NOT EXISTS ${kvTable} (k TEXT PRIMARY KEY, v TEXT NOT NULL, gen BIGINT NOT NULL)`
      )
      await runSql(
        `CREATE TABLE IF NOT EXISTS ${fenceTable} (id TEXT PRIMARY KEY, gen BIGINT NOT NULL, watermark BIGINT NOT NULL)`
      )
      await runSql(
        `INSERT INTO ${fenceTable} (id, gen, watermark) VALUES ('active', 1, 0) ON CONFLICT (id) DO NOTHING`
      )
    })
    schemaReady = true
  }

  const mintS3Credential = async (nodeId, secretKey) => {
    if (cachedS3Cred && cachedS3Cred.secretKey === secretKey) return cachedS3Cred
    if (mintS3CredPromise) return mintS3CredPromise
    mintS3CredPromise = (async () => {
      if (typeof secretKey !== 'string' || !secretKey || secretKey.includes('\0')) {
        throw new Error('S3 AK2 credential provisioning requires a valid non-empty secret key')
      }
      const escapedSecret = secretKey.replaceAll("'", "''")
      const res = await withPgSession(nodeId, (runSql) =>
        runSql(`SELECT anydb.s3_key_new(1::bigint, '${escapedSecret}')::text`)
      )
      const raw = res.rows?.[0]?.[0]?.trim()
      if (!raw) {
        throw new Error(
          `failed to provision S3 AK2 credential on node ${nodeId}: empty s3_key_new response`
        )
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch (err) {
        throw new Error(
          `failed to provision S3 AK2 credential on node ${nodeId}: invalid JSON (${err?.message || err})`
        )
      }
      if (parsed?.ok !== true) {
        throw new Error(
          `failed to provision S3 AK2 credential on node ${nodeId}: unexpected s3_key_new response ${raw}`
        )
      }
      const accessKey = assertValidS3AccessKey(parsed.access_key, { requireAk2: true })
      cachedS3Cred = { accessKey, secretKey }
      return cachedS3Cred
    })()
    try {
      return await mintS3CredPromise
    } finally {
      mintS3CredPromise = null
    }
  }

  const resolveS3Endpoint = (nodeId) => {
    const spec = driver.getSpec(nodeId)
    if (spec.s3Enabled === false) {
      throw new Error(`S3 gateway disabled on node ${nodeId}; refusing PG table fallback`)
    }
    const defaultRegion =
        options.s3Region ?? driver.s3Region ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1',
      perNodeExplicit =
        typeof options.s3Endpoints === 'function'
          ? options.s3Endpoints(nodeId)
          : options.s3Endpoints?.[nodeId]
    if (perNodeExplicit === null || perNodeExplicit === '') {
      throw new Error(`missing S3 endpoint for node ${nodeId}; refusing PG table fallback`)
    }
    if (perNodeExplicit === undefined && (spec.s3Endpoint === null || spec.s3Endpoint === '')) {
      throw new Error(`missing S3 endpoint for node ${nodeId}; refusing PG table fallback`)
    }
    const nodeEndpoint =
      perNodeExplicit ??
      (spec.s3Endpoint !== undefined
        ? spec.s3Endpoint
        : Number.isInteger(spec.s3Port) && spec.s3Port > 0 && spec.bindIp
          ? `http://${formatHost(spec.bindIp)}:${spec.s3Port}`
          : null) ??
      options.s3Dsn ??
      options.s3Endpoint ??
      driver.s3Dsn ??
      driver.s3Endpoint ??
      process.env.ANYDB_S3_DSN ??
      process.env.ANYDB_S3_ENDPOINT

    if (!nodeEndpoint) {
      throw new Error(`missing S3 endpoint for node ${nodeId}; refusing PG table fallback`)
    }
    return parseS3Endpoint(nodeEndpoint, defaultRegion)
  }

  const resolveS3Target = async (nodeId) => {
    const resolved = resolveS3Endpoint(nodeId)
    await ensureS3Verified(nodeId, resolved)
    const explicitAccessKey =
        resolved.urlAccessKey ??
        options.s3AccessKey ??
        driver.s3AccessKey ??
        process.env.AWS_ACCESS_KEY_ID ??
        process.env.ANYDB_S3_ACCESS_KEY,
      explicitSecretKey =
        resolved.urlSecretKey ??
        options.s3SecretKey ??
        driver.s3SecretKey ??
        process.env.AWS_SECRET_ACCESS_KEY ??
        process.env.ANYDB_S3_SECRET_KEY ??
        pgPassword
    if (explicitSecretKey === undefined || explicitSecretKey === null || explicitSecretKey === '') {
      throw new Error('S3 target requires valid accessKey and secretKey')
    }
    if (explicitAccessKey !== null && explicitAccessKey !== undefined) {
      const accessKey = assertValidS3AccessKey(explicitAccessKey, {
        requireAk2: verifyS3Opt !== false
      })
      return {
        endpoint: resolved.endpoint,
        accessKey,
        secretKey: explicitSecretKey,
        region: resolved.region
      }
    }
    const provisioned = await mintS3Credential(nodeId, explicitSecretKey)
    return {
      endpoint: resolved.endpoint,
      accessKey: provisioned.accessKey,
      secretKey: provisioned.secretKey,
      region: resolved.region
    }
  }

  const ensureS3Verified = async (nodeId, target) => {
    if (verifyS3Opt === false) return
    const cacheKey = `${nodeId}:${target.endpoint}`
    if (verifiedS3Endpoints.has(cacheKey)) return
    if (typeof verifyS3Opt === 'function') {
      await verifyS3Opt(target.endpoint)
    } else if (!options.fetchImpl && !driver.fetchFn) {
      await verifyS3Endpoint(target.endpoint)
    } else {
      const res = await fetchImpl(`${target.endpoint}/`, { method: 'HEAD' }),
        reqId = res.headers.get('x-amz-request-id') ?? '',
        server = res.headers.get('server') ?? ''
      await res.body?.cancel?.().catch(() => {})
      if (/rustfs/i.test(server)) {
        throw new Error(`refusing reference RustFS endpoint ${target.endpoint} (server: ${server})`)
      }
      if (!isAnyDbRequestId(reqId)) {
        throw new Error(
          `endpoint ${target.endpoint} is not an AnyDB S3 gateway ` +
            `(status ${res.status}, x-amz-request-id ${JSON.stringify(reqId)})`
        )
      }
    }
    verifiedS3Endpoints.add(cacheKey)
  }

  const ensureS3Bucket = async (target) => {
    const cacheKey = `${target.endpoint}/${resolvedBucket}`
    if (ensuredBuckets.has(cacheKey)) return
    const url = `${target.endpoint}/${encodeURIComponent(resolvedBucket)}`,
      headers = signSigV4Headers({
        method: 'PUT',
        url,
        body: '',
        access_key: target.accessKey,
        secret_key: target.secretKey,
        region: target.region
      }),
      resp = await fetchImpl(url, { method: 'PUT', headers, body: '' })
    if (resp.status === 200 || resp.status === 204) {
      await resp.body?.cancel?.().catch(() => {})
      ensuredBuckets.add(cacheKey)
      return
    }
    const text = await resp.text()
    if (
      resp.status === 409 &&
      (text.includes('BucketAlreadyOwnedByYou') || text.includes('BucketAlreadyExists'))
    ) {
      ensuredBuckets.add(cacheKey)
      return
    }
    throw new Error(`S3 bucket create ${resolvedBucket} failed with HTTP ${resp.status}: ${text}`)
  }

  return {
    async init() {
      await ensureTables(resolveWritableNodeId())
    },
    async advanceOwner({ ownerId = null, generation } = {}) {
      if (!Number.isInteger(generation) || generation < 1) {
        throw new Error(`generation must be a positive integer, got ${JSON.stringify(generation)}`)
      }
      const targetNodeId = resolveWritableNodeId(ownerId)
      await ensureTables(targetNodeId)
      return withPgSession(targetNodeId, async (runSql) => {
        let inTxn = false
        try {
          await runSql('BEGIN')
          inTxn = true
          await runSql(
            `INSERT INTO ${fenceTable} (id, gen, watermark) VALUES ('active', ${generation}, 0) ` +
              `ON CONFLICT (id) DO UPDATE SET gen = EXCLUDED.gen WHERE ${fenceTable}.gen < EXCLUDED.gen`
          )
          const res = await runSql(
            `SELECT gen, watermark FROM ${fenceTable} WHERE id = 'active' FOR UPDATE`
          )
          const serverGen = parseFiniteFenceNum(res.rows?.[0]?.[0]),
            serverWatermark = parseFiniteFenceNum(res.rows?.[0]?.[1])
          if (!Number.isFinite(serverGen) || serverGen < generation) {
            throw new Error(
              `server fence generation on node ${targetNodeId} failed to advance to ${generation} (got ${serverGen})`
            )
          }
          if (!Number.isFinite(serverWatermark)) {
            throw new Error(`invalid server fence state on node ${targetNodeId}`)
          }
          await runSql('COMMIT')
          inTxn = false
          return {
            generation: serverGen,
            watermark: serverWatermark
          }
        } catch (err) {
          if (inTxn && !err?.isTransportError) {
            try {
              await runSql('ROLLBACK')
            } catch {
              // Ignore rollback failure on broken session.
            }
          }
          throw err
        }
      })
    },
    async write({ entryNodeId, op, key, value, expected, hasExpected, generation, seq }) {
      if (!Number.isInteger(generation) || generation < 1) {
        throw new Error(`generation must be a positive integer, got ${JSON.stringify(generation)}`)
      }
      if (!Number.isInteger(seq) || seq < 1) {
        throw new Error(`seq must be a positive integer, got ${JSON.stringify(seq)}`)
      }
      await ensureTables(entryNodeId)
      const kHex = keyToHex(key),
        vHex = value === null || value === undefined ? '' : keyToHex(value)
      return withPgSession(entryNodeId, async (runSql) => {
        let inTxn = false
        try {
          await runSql('BEGIN')
          inTxn = true
          const fenceRes = await runSql(
            `SELECT gen, watermark FROM ${fenceTable} WHERE id = 'active' FOR UPDATE`
          )
          if (!fenceRes.rows?.length) {
            throw new Error(`missing server fence row on node ${entryNodeId}`)
          }
          const serverGen = parseFiniteFenceNum(fenceRes.rows[0][0]),
            serverWatermark = parseFiniteFenceNum(fenceRes.rows[0][1])
          if (!Number.isFinite(serverGen) || !Number.isFinite(serverWatermark)) {
            throw new Error(`invalid server fence state on node ${entryNodeId}`)
          }
          if (generation < serverGen) {
            await runSql('ROLLBACK')
            inTxn = false
            return {
              ok: false,
              fenced: true,
              reason: 'fenced_stale_generation',
              serverGeneration: serverGen
            }
          }

          if (op === 'delete') {
            const delRes = await runSql(
              `DELETE FROM ${kvTable} WHERE k = '${kHex}' AND gen <= ${generation} RETURNING k`
            )
            if (delRes.rows.length === 0) {
              const rowGenRes = await runSql(
                `SELECT gen FROM ${kvTable} WHERE k = '${kHex}' FOR UPDATE`
              )
              if (rowGenRes.rows.length > 0) {
                const rowGen = parseFiniteFenceNum(rowGenRes.rows[0][0])
                if (!Number.isFinite(rowGen)) {
                  throw new Error(`invalid server row generation on node ${entryNodeId}`)
                }
                if (rowGen > generation) {
                  await runSql('ROLLBACK')
                  inTxn = false
                  return { ok: false, fenced: true, reason: 'fenced_stale_generation' }
                }
              }
            }
          } else if (op === 'cas') {
            const casRes =
              !hasExpected || expected === null || expected === undefined
                ? await runSql(
                    `INSERT INTO ${kvTable} (k, v, gen) VALUES ('${kHex}', '${vHex}', ${generation}) ` +
                      `ON CONFLICT (k) DO NOTHING RETURNING k`
                  )
                : await runSql(
                    `UPDATE ${kvTable} SET v = '${vHex}', gen = ${generation} ` +
                      `WHERE k = '${kHex}' AND v = '${keyToHex(expected)}' AND gen <= ${generation} RETURNING k`
                  )
            if (casRes.rows.length === 0) {
              const rowGenRes = await runSql(
                `SELECT gen FROM ${kvTable} WHERE k = '${kHex}' FOR UPDATE`
              )
              if (rowGenRes.rows.length > 0) {
                const rowGen = parseFiniteFenceNum(rowGenRes.rows[0][0])
                if (!Number.isFinite(rowGen)) {
                  throw new Error(`invalid server row generation on node ${entryNodeId}`)
                }
                if (rowGen > generation) {
                  await runSql('ROLLBACK')
                  inTxn = false
                  return { ok: false, fenced: true, reason: 'fenced_stale_generation' }
                }
              }
              await runSql('ROLLBACK')
              inTxn = false
              return { ok: false, fenced: false, reason: 'cas_mismatch' }
            }
          } else {
            const putRes = await runSql(
              `INSERT INTO ${kvTable} (k, v, gen) VALUES ('${kHex}', '${vHex}', ${generation}) ` +
                `ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, gen = EXCLUDED.gen ` +
                `WHERE ${kvTable}.gen <= EXCLUDED.gen RETURNING k`
            )
            if (putRes.rows.length === 0) {
              await runSql('ROLLBACK')
              inTxn = false
              return { ok: false, fenced: true, reason: 'fenced_stale_generation' }
            }
          }

          const nextWatermark = Math.max(serverWatermark + 1, seq),
            wmRes = await runSql(
              `UPDATE ${fenceTable} SET watermark = ${nextWatermark} WHERE id = 'active' RETURNING watermark`
            ),
            committedWatermark = parseFiniteFenceNum(wmRes.rows?.[0]?.[0])
          if (!Number.isFinite(committedWatermark)) {
            throw new Error(`invalid server RETURNING watermark on node ${entryNodeId}`)
          }
          await runSql('COMMIT')
          inTxn = false
          return {
            ok: true,
            generation,
            commitWatermark: committedWatermark,
            ackPosition: committedWatermark
          }
        } catch (err) {
          if (inTxn && !err?.isTransportError) {
            try {
              await runSql('ROLLBACK')
            } catch {
              // Ignore rollback failure on broken session.
            }
          }
          throw err
        }
      })
    },
    async readPoint({ entryNodeId, key }) {
      await ensureTables(entryNodeId)
      const kHex = keyToHex(key),
        res = await withPgSession(entryNodeId, (runSql) =>
          runSql(`SELECT v FROM ${kvTable} WHERE k = '${kHex}'`)
        )
      if (res.rows.length === 0) return { present: false, value: null }
      return { present: true, value: hexToBytes(res.rows[0][0]) }
    },
    async scanPrefix({ entryNodeId, prefix }) {
      await ensureTables(entryNodeId)
      const pHex = keyToHex(prefix),
        res = await withPgSession(entryNodeId, (runSql) =>
          runSql(`SELECT k, v FROM ${kvTable} WHERE k LIKE '${pHex}%' ORDER BY k ASC`)
        )
      return res.rows.map(([kHex, vHex]) => ({
        key: hexToBytes(kHex),
        value: hexToBytes(vHex)
      }))
    },
    async readFenceState({ entryNodeId = null } = {}) {
      const targetNodeId = resolveWritableNodeId(entryNodeId)
      await ensureTables(targetNodeId)
      const res = await withPgSession(targetNodeId, (runSql) =>
        runSql(`SELECT gen, watermark FROM ${fenceTable} WHERE id = 'active'`)
      )
      if (res.rows.length === 0) return null
      const gen = parseFiniteFenceNum(res.rows[0][0]),
        watermark = parseFiniteFenceNum(res.rows[0][1])
      if (!Number.isFinite(gen) || !Number.isFinite(watermark)) {
        throw new Error(`invalid server fence state on node ${targetNodeId}`)
      }
      return {
        id: 'active',
        gen,
        watermark
      }
    },
    async readClusterLease({ entryNodeId = null } = {}) {
      const targetId = resolveWritableNodeId(entryNodeId)
      const st = isLocalAdminUdsAvailable(driver, targetId)
        ? await driver.adminUdsWitnessStatus(targetId)
        : await driver.witnessStatus(targetId)
      if (
        Number.isInteger(st.owner_id) &&
        st.owner_id >= 1 &&
        Number.isInteger(st.owner_gen) &&
        st.owner_gen >= 1
      ) {
        return { ownerId: st.owner_id, ownerGen: st.owner_gen }
      }
      return null
    },
    async putObject({ entryNodeId, id, payload }) {
      const target = await resolveS3Target(entryNodeId)
      await ensureS3Bucket(target)
      const body = payload instanceof Uint8Array ? payload : Buffer.from(payload),
        url = `${target.endpoint}/${encodeURIComponent(resolvedBucket)}/${encodeURIComponent(id)}`,
        headers = signSigV4Headers({
          method: 'PUT',
          url,
          body,
          access_key: target.accessKey,
          secret_key: target.secretKey,
          region: target.region
        }),
        resp = await fetchImpl(url, { method: 'PUT', headers, body })
      if (!resp.ok) {
        const text = await resp.text()
        throw new Error(
          `S3 PUT ${resolvedBucket}/${id} on node ${entryNodeId} failed (HTTP ${resp.status}): ${text}`
        )
      }
      await resp.body?.cancel?.().catch(() => {})
      return { id, nodeId: entryNodeId, sha256: sha256Hex(body), size: body.length }
    },
    async readObjectDigest({ entryNodeId, id }) {
      const target = await resolveS3Target(entryNodeId)
      const url = `${target.endpoint}/${encodeURIComponent(resolvedBucket)}/${encodeURIComponent(id)}`,
        headers = signSigV4Headers({
          method: 'GET',
          url,
          body: '',
          access_key: target.accessKey,
          secret_key: target.secretKey,
          region: target.region
        }),
        resp = await fetchImpl(url, { method: 'GET', headers })
      if (resp.status === 404) {
        const errText = await resp.text()
        if (errText.includes('NoSuchBucket')) {
          throw new Error(
            `S3 GET ${resolvedBucket}/${id} on node ${entryNodeId} failed (HTTP 404 NoSuchBucket): ${errText}`
          )
        }
        return null
      }
      if (!resp.ok) {
        const text = await resp.text()
        throw new Error(
          `S3 GET ${resolvedBucket}/${id} on node ${entryNodeId} failed (HTTP ${resp.status}): ${text}`
        )
      }
      const bytes = new Uint8Array(await resp.arrayBuffer())
      return { sha256: sha256Hex(bytes), size: bytes.length }
    },
    invalidateNode,
    close: closeAllSessions
  }
}
