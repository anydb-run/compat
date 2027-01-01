// Live and offline-testable EV1_06 Valkey security checks:
// `AUTH`, ACL key-prefix enforcement (`NOPERM`), `QUIT`, and `anydb.token_revoke` invalidation.

import { sleep } from '../../lib/daemon.js'
import { pgConnect } from '../../pg/sqllogictest/wire.js'
import { respConnect, respText } from '../repl_e2e/resp.js'
import {
  CAP_MASK_VALKEY_ALL,
  ENGINE_MASK_VALKEY,
  jsonCellParse,
  sqlIdent,
  sqlQuote
} from './config.js'

const ALLOWED_PREFIX = 'ev1_06_acl:',
  FORBIDDEN_PREFIX = 'ev1_06_forbidden:',
  POLL_STEP_MS = 150,
  QUIT_POLL_MS = 1000

const checkAdd = (check_li, id, ok, detail = '') => {
  check_li.push([id, Boolean(ok), detail])
  return Boolean(ok)
}

const pgQuery = async (pg, sql) => {
  const res = await pg.query(sql)
  if (res.error)
    throw new Error(`${res.error.code || 'SQLERR'}: ${res.error.message || 'query failed'}`)
  return res
}

// Decodes a PostgreSQL bytea text literal (`\x...` or plain text) into UTF-8.
export const byteaTextDecode = (raw) => {
  if (raw === null || raw === undefined) return ''
  const text = String(raw)
  if (text.startsWith('\\x') || text.startsWith('\\X')) {
    const hex = text.slice(2)
    if (hex.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(hex))
      return Buffer.from(hex, 'hex').toString('utf8')
  }
  return text
}

const errorExpect = async (fn, pattern_re) => {
  try {
    const value = await fn()
    return [false, `expected error matching ${pattern_re}, got ${respText(value)}`]
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return [pattern_re.test(msg), msg]
  }
}

const quitVerify = async (connectFn, host, port, resourceId, token) => {
  const [cmd, close] = await connectFn(host, port)
  try {
    const authReply = respText(await cmd(['AUTH', String(resourceId), token]))
    if (authReply !== 'OK') return [false, `AUTH replied ${authReply}`]
    const quitReply = respText(await cmd(['QUIT']))
    if (quitReply !== 'OK') return [false, `QUIT replied ${quitReply}`]
    const deadline = Date.now() + QUIT_POLL_MS
    for (;;) {
      try {
        await cmd(['PING'])
      } catch {
        return [true, 'connection closed after QUIT']
      }
      if (Date.now() >= deadline) return [false, 'connection remained open after QUIT']
      await sleep(50)
    }
  } finally {
    close()
  }
}

const liveRevokePoll = async (cmd, timeoutMs) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const reply = respText(await cmd(['PING']))
      if (Date.now() >= deadline)
        return [false, `existing connection still accepted PING (${reply}) after ${timeoutMs}ms`]
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (/NOAUTH|closed/i.test(msg)) return [true, msg]
      return [false, `unexpected error after token_revoke: ${msg}`]
    }
    await sleep(POLL_STEP_MS)
  }
}

// Executes the full EV1_06 token_revoke and Valkey security suite against PG + Valkey endpoints.
export const runAuthRevokeSuite = async ({
  pg: pgCfg,
  valkey: valkeyCfg,
  refreshTimeoutMs = 18_000,
  pid = process.pid,
  pgConnectFn = pgConnect,
  respConnectFn = respConnect
}) => {
  const check_li = [],
    nonce = `${pid}_${Date.now()}`,
    testVal = `v_${nonce}`,
    pg = await pgConnectFn(pgCfg)

  let createdRole = null,
    aclPrincipalId = null,
    addedAcl = false,
    credentialId = null,
    revoked = false,
    primaryClient = null

  try {
    // 1. Ensure Valkey resource is enabled on the tenant and obtain resource_id.
    const enableRes = await pgQuery(pg, 'SELECT anydb.valkey_enable()::text'),
      enabled = jsonCellParse(enableRes.row_li, 'anydb.valkey_enable'),
      resourceId = Number(enabled.resource_id)
    checkAdd(
      check_li,
      'pg:valkey-enable',
      Number.isSafeInteger(resourceId) && resourceId > 0,
      `resource_id=${resourceId}`
    )
    if (!Number.isSafeInteger(resourceId) || resourceId <= 0) return check_li

    // 2. Provision an isolated superuser role + Valkey ACL when permitted, or fall back to caller principal.
    const candidateRole = `ev1_06_vk_${nonce}`
    let principalId = null,
      activePrefix = ALLOWED_PREFIX,
      activeDbId = 0,
      issued = null

    try {
      await pgQuery(pg, `CREATE ROLE ${sqlIdent(candidateRole)} LOGIN SUPERUSER`)
      createdRole = candidateRole
      const userRes = await pgQuery(
          pg,
          `SELECT db_user_id FROM anydb.db_user WHERE name = ${sqlQuote(candidateRole)}`
        ),
        parsedPid = Number(userRes.row_li?.[0]?.[0])
      if (!Number.isSafeInteger(parsedPid) || parsedPid <= 0)
        throw new Error(`failed to resolve db_user_id for ${candidateRole}`)
      principalId = parsedPid
      await pgQuery(
        pg,
        `SELECT anydb.valkey_acl_set(${principalId}::bigint, 0, ${sqlQuote(ALLOWED_PREFIX)}, ${CAP_MASK_VALKEY_ALL}::bigint)`
      )
      aclPrincipalId = principalId
      addedAcl = true
      const issueRes = await pgQuery(
        pg,
        `SELECT anydb.token_new(${principalId}::bigint, ${sqlQuote(`ev1_06-${nonce}`)}, ${ENGINE_MASK_VALKEY}::bigint, ${CAP_MASK_VALKEY_ALL}::bigint, ${resourceId}::bigint, NULL::bigint)::text`
      )
      issued = jsonCellParse(issueRes.row_li, 'anydb.token_new')
    } catch {
      // Non-superuser fallback: mint with 5-arg overload and reuse or temporarily set caller's ACL.
      const issueRes = await pgQuery(
        pg,
        `SELECT anydb.token_new(${sqlQuote(`ev1_06-${nonce}`)}, ${ENGINE_MASK_VALKEY}::bigint, ${CAP_MASK_VALKEY_ALL}::bigint, ${resourceId}::bigint, NULL::bigint)::text`
      )
      issued = jsonCellParse(issueRes.row_li, 'anydb.token_new')
      principalId = Number(issued.principal_id)
      const aclRows = await pgQuery(
        pg,
        `SELECT db_id, cap_mask, key_prefix::text FROM anydb.valkey_acl WHERE principal_id = ${principalId}::bigint`
      )
      if (aclRows.row_li.length === 0) {
        await pgQuery(
          pg,
          `SELECT anydb.valkey_acl_set(${principalId}::bigint, 0, ${sqlQuote(ALLOWED_PREFIX)}, ${CAP_MASK_VALKEY_ALL}::bigint)`
        )
        aclPrincipalId = principalId
        addedAcl = true
      } else {
        activeDbId = Number(aclRows.row_li[0][0] ?? 0)
        activePrefix = byteaTextDecode(aclRows.row_li[0][2])
      }
    }

    credentialId = Number(issued.credential_id)
    const token = String(issued.token ?? '')
    checkAdd(
      check_li,
      'pg:token-new',
      Boolean(issued.ok) &&
        Number.isSafeInteger(credentialId) &&
        credentialId > 0 &&
        token.startsWith('adb1.') &&
        Number(issued.engine_mask) === ENGINE_MASK_VALKEY,
      `credential_id=${credentialId} principal_id=${principalId}`
    )

    // 3. Confirm token_ls reports the newly issued token as enabled.
    const lsBeforeRes = await pgQuery(pg, `SELECT anydb.token_ls(${principalId}::bigint)::text`),
      lsBefore = jsonCellParse(lsBeforeRes.row_li, 'anydb.token_ls'),
      beforeEntry = (lsBefore.tokens ?? []).find(
        (entry) => Number(entry.credential_id) === credentialId
      )
    checkAdd(
      check_li,
      'pg:token-ls-active',
      Boolean(lsBefore.ok) && beforeEntry?.enabled === true,
      `enabled=${beforeEntry?.enabled}`
    )

    // 4. Authenticate on Valkey with `AUTH <resource_id> <token>`.
    primaryClient = await respConnectFn(valkeyCfg.host, valkeyCfg.port)
    const [vkCmd] = primaryClient
    let authOk = false
    try {
      const authReply = respText(await vkCmd(['AUTH', String(resourceId), token]))
      authOk = authReply === 'OK'
      checkAdd(check_li, 'valkey:auth-token', authOk, authReply)
    } catch (error) {
      checkAdd(check_li, 'valkey:auth-token', false, error.message)
    }

    if (authOk) {
      const allowedKey = `${activePrefix}ev1_06_k_${nonce}`
      if (activeDbId !== 0) await vkCmd(['SELECT', String(activeDbId)])
      const setReply = respText(await vkCmd(['SET', allowedKey, testVal])),
        getReply = respText(await vkCmd(['GET', allowedKey])),
        delReply = Number(await vkCmd(['DEL', allowedKey]))
      checkAdd(
        check_li,
        'valkey:acl-allow',
        setReply === 'OK' && getReply === testVal && delReply === 1,
        `set=${setReply} get=${getReply} del=${delReply}`
      )

      if (activePrefix !== '') {
        const forbiddenKey = `${FORBIDDEN_PREFIX}${nonce}`
        const [nopermOk, nopermDetail] = await errorExpect(
          () => vkCmd(['GET', forbiddenKey]),
          /NOPERM/i
        )
        checkAdd(check_li, 'valkey:acl-noperm', nopermOk, nopermDetail)
      }

      const [quitOk, quitDetail] = await quitVerify(
        respConnectFn,
        valkeyCfg.host,
        valkeyCfg.port,
        resourceId,
        token
      )
      checkAdd(check_li, 'valkey:quit', quitOk, quitDetail)
    }

    // 5. Revoke the token via PG SQL `anydb.token_revoke` and verify `token_ls` flips `enabled=false`.
    const revokeRes = await pgQuery(pg, `SELECT anydb.token_revoke(${credentialId}::bigint)::text`),
      revokePayload = jsonCellParse(revokeRes.row_li, 'anydb.token_revoke')
    revoked = Boolean(revokePayload.ok) && revokePayload.revoked === true
    checkAdd(
      check_li,
      'pg:token-revoke',
      revoked,
      `ok=${revokePayload.ok} revoked=${revokePayload.revoked}`
    )

    const lsAfterRes = await pgQuery(pg, `SELECT anydb.token_ls(${principalId}::bigint)::text`),
      lsAfter = jsonCellParse(lsAfterRes.row_li, 'anydb.token_ls'),
      afterEntry = (lsAfter.tokens ?? []).find(
        (entry) => Number(entry.credential_id) === credentialId
      )
    checkAdd(
      check_li,
      'pg:token-ls-revoked',
      Boolean(lsAfter.ok) && afterEntry?.enabled === false,
      `enabled=${afterEntry?.enabled}`
    )

    // 6. Verify immediate rejection on a new Valkey connection.
    const [freshCmd, freshClose] = await respConnectFn(valkeyCfg.host, valkeyCfg.port)
    try {
      const [authDenied, authDeniedDetail] = await errorExpect(
          () => freshCmd(['AUTH', String(resourceId), token]),
          /WRONGPASS|NOAUTH/i
        ),
        [pingDenied, pingDeniedDetail] = await errorExpect(() => freshCmd(['PING']), /NOAUTH/i)
      checkAdd(
        check_li,
        'valkey:revoke-immediate-new-auth',
        authDenied && pingDenied,
        `${authDeniedDetail}; ${pingDeniedDetail}`
      )
    } finally {
      freshClose()
    }

    // 7. Verify existing authenticated connection loses access within the refresh window.
    if (authOk && refreshTimeoutMs > 0) {
      const [liveOk, liveDetail] = await liveRevokePoll(vkCmd, refreshTimeoutMs)
      checkAdd(check_li, 'valkey:revoke-live-conn', liveOk, liveDetail)
    }
  } finally {
    if (primaryClient !== null) primaryClient[1]()
    if (credentialId !== null && !revoked) {
      try {
        await pg.query(`SELECT anydb.token_revoke(${credentialId}::bigint)`)
      } catch {
        // Best-effort cleanup.
      }
    }
    if (addedAcl && aclPrincipalId !== null) {
      try {
        await pg.query(`SELECT anydb.valkey_acl_rm(${aclPrincipalId}::bigint)`)
      } catch {
        // Best-effort cleanup.
      }
    }
    if (createdRole !== null) {
      try {
        await pg.query(`DROP ROLE IF EXISTS ${sqlIdent(createdRole)}`)
      } catch {
        // Best-effort cleanup.
      }
    }
    pg.close()
  }

  return check_li
}
