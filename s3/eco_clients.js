#!/usr/bin/env -S bun --no-env-file
// Real third-party S3 ecosystem client end-to-end evaluator (rclone, restic, AWS CLI).

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { optParse } from '../lib/daemon.js'
import {
  DEFAULT_REGION,
  MAX_TIMER_MS,
  S3_ENGINE,
  assertTimeoutMs,
  configResolve,
  sha256Hex
} from './config.js'
import { S3Client } from './suite/client.js'

export const CLIENT_LI = ['rclone', 'restic', 'aws']
export const DEFAULT_ECO_TIMEOUT_MS = 120_000
export const DEFAULT_MULTIPART_BYTES = 5 * 1024 * 1024 + 65_536

const ECO_OPTION = {
  endpoint: { type: 'string' },
  dsn: { type: 'string' },
  'access-key': { type: 'string' },
  'secret-key': { type: 'string' },
  region: { type: 'string', default: DEFAULT_REGION },
  out: { type: 'string' },
  clients: { type: 'string' },
  'timeout-ms': { type: 'string' },
  json: { type: 'boolean', default: false },
  help: { type: 'boolean', default: false }
}

export const help = () => {
  console.log(`S3 real ecosystem client evaluator (rclone, restic, aws)

Options:
  --endpoint <url>       S3 gateway URL (http://... or https://...)
  --dsn <dsn>            Alias for --endpoint (supports s3://AK:SK@host:port)
  --access-key <ak>      S3 access key (or AWS_ACCESS_KEY_ID)
  --secret-key <sk>      S3 secret key (or AWS_SECRET_ACCESS_KEY)
  --region <region>      SigV4 signing region (default: ${DEFAULT_REGION})
  --clients <c1,c2,...>  Subset of clients: ${CLIENT_LI.join(', ')} (default: all)
  --out <path>           Write sanitized JSON report to file
  --timeout-ms <ms>      Per-command timeout in ms (default: ${DEFAULT_ECO_TIMEOUT_MS})
  --json                 Print sanitized JSON report to stdout
  --help                 Show this help
`)
}

export const parseEcoArgs = (arg_li = Bun.argv.slice(2)) => optParse(ECO_OPTION, arg_li)

export const parseClientList = (raw) => {
  if (raw === undefined) return [...CLIENT_LI]
  const text = String(raw).trim()
  if (!text) throw new Error('--clients must be a non-empty comma-separated list')
  const out = []
  for (const part of text.split(',')) {
    const name = part.trim()
    if (!name) throw new Error('--clients contains an empty entry')
    if (!CLIENT_LI.includes(name)) {
      throw new Error(`unknown client "${name}"; expected ${CLIENT_LI.join(', ')}`)
    }
    if (!out.includes(name)) out.push(name)
  }
  return out
}

export const resolveEcoConfig = (argv = {}, env = process.env) => {
  const raw_target = argv.endpoint ?? argv.dsn ?? env.ANYDB_S3_ENDPOINT ?? env.ANYDB_DSN,
    cfg = configResolve(
      {
        ...argv,
        engine: S3_ENGINE,
        dsn: raw_target
      },
      env
    ),
    raw_timeout = argv['timeout-ms'] ?? env.ANYDB_S3_ECO_TIMEOUT_MS,
    timeout_ms =
      raw_timeout === undefined || String(raw_timeout).trim() === ''
        ? DEFAULT_ECO_TIMEOUT_MS
        : assertTimeoutMs(Number(raw_timeout), '--timeout-ms'),
    clients = parseClientList(argv.clients),
    has_secret_input =
      argv['secret-key'] !== undefined ||
      env.AWS_SECRET_ACCESS_KEY !== undefined ||
      env.ANYDB_S3_SECRET_KEY !== undefined ||
      env.ANYDB_INIT_PASSWORD !== undefined ||
      env.ANYDB_PASSWORD !== undefined ||
      Boolean(raw_target && /:\/\/[^/:@]+:[^/@]*@/.test(String(raw_target)))

  if (!cfg.access_key) {
    throw new Error('missing S3 access key: pass --access-key or set AWS_ACCESS_KEY_ID')
  }
  if (!has_secret_input || !cfg.secret_key) {
    throw new Error('missing S3 secret key: pass --secret-key or set AWS_SECRET_ACCESS_KEY')
  }
  if (timeout_ms > MAX_TIMER_MS) {
    throw new Error(`--timeout-ms must be <= ${MAX_TIMER_MS}`)
  }

  return {
    endpoint: cfg.endpoint,
    access_key: cfg.access_key,
    secret_key: cfg.secret_key,
    region: cfg.region,
    out: argv.out ? resolve(String(argv.out)) : null,
    clients,
    timeout_ms,
    json: Boolean(argv.json)
  }
}

export const sanitizeEndpoint = (endpoint) => {
  try {
    const url = new URL(endpoint),
      host = url.hostname.toLowerCase(),
      is_loopback =
        host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]',
      safe_host = is_loopback ? url.hostname : '<endpoint>',
      port_part = url.port ? `:${url.port}` : ''
    return `${url.protocol}//${safe_host}${port_part}`
  } catch {
    return '<endpoint>'
  }
}

export const redactOutput = (text, secrets = []) => {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (secret && String(secret).length >= 3) {
      out = out.replaceAll(String(secret), '[REDACTED]')
    }
  }
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
  out = out.replace(
    /\b(?!(?:127\.0\.0\.1|0\.0\.0\.0)\b)(?:\d{1,3}\.){3}\d{1,3}\b/g,
    '[REDACTED_IP]'
  )
  return out
}

export const computeFileSha256 = (file_path) => sha256Hex(readFileSync(file_path))

export const collectDirSha256 = (root_dir) => {
  const out = {}
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    )
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        const rel = relative(root_dir, full).replaceAll('\\', '/')
        out[rel] = computeFileSha256(full)
      }
    }
  }
  if (existsSync(root_dir)) walk(root_dir)
  return out
}

export const resolveClientBins = (clients, env = process.env, custom_bins = {}) => {
  const resolved = {},
    missing = []
  for (const name of clients) {
    const custom = custom_bins[name]
    if (custom) {
      if (!existsSync(custom)) missing.push(name)
      else resolved[name] = custom
      continue
    }
    const found = Bun.which(name, { PATH: env.PATH ?? '' })
    if (!found) missing.push(name)
    else resolved[name] = found
  }
  if (missing.length > 0) {
    throw new Error(
      `missing required external S3 client binary: ${missing.join(', ')} (install required tools before running eco_clients)`
    )
  }
  return resolved
}

export const buildRcloneConfig = ({ endpoint, access_key, secret_key, region }) =>
  [
    '[anydb]',
    'type = s3',
    'provider = Other',
    'env_auth = false',
    `access_key_id = ${access_key}`,
    `secret_access_key = ${secret_key}`,
    `region = ${region}`,
    `endpoint = ${endpoint}`,
    'force_path_style = true',
    ''
  ].join('\n')

export const buildAwsConfig = () =>
  ['[default]', 's3 =', '    addressing_style = path', ''].join('\n')

export const runCommand = async (
  bin,
  args,
  { cwd, env, timeout_ms = DEFAULT_ECO_TIMEOUT_MS, secrets = [] } = {}
) => {
  assertTimeoutMs(timeout_ms, 'timeout_ms')
  return new Promise((resolve_p, reject_p) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const stdout_chunks = [],
      stderr_chunks = []
    let timed_out = false,
      settled = false

    const finish = (err, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject_p(err)
      else resolve_p(result)
    }

    const timer = setTimeout(() => {
      timed_out = true
      child.kill('SIGKILL')
    }, timeout_ms)

    child.stdout.on('data', (chunk) => stdout_chunks.push(chunk))
    child.stderr.on('data', (chunk) => stderr_chunks.push(chunk))
    child.on('error', (err) => {
      finish(new Error(`failed to execute ${bin}: ${redactOutput(err.message, secrets)}`))
    })
    child.on('close', (code, signal) => {
      const stdout = Buffer.concat(stdout_chunks).toString('utf8'),
        stderr = Buffer.concat(stderr_chunks).toString('utf8'),
        safe_stderr = redactOutput(stderr.trim(), secrets),
        safe_stdout = redactOutput(stdout.trim(), secrets)
      if (timed_out) {
        finish(new Error(`command ${bin} ${args[0] ?? ''} timed out after ${timeout_ms}ms`))
        return
      }
      if (code !== 0) {
        const detail = safe_stderr || safe_stdout || `signal ${signal ?? 'unknown'}`
        finish(new Error(`command ${bin} ${args.join(' ')} failed (exit ${code}): ${detail}`))
        return
      }
      finish(null, { code, stdout, stderr })
    })
  })
}

const makePatternBuffer = (size_bytes, seed_label) => {
  const buf = Buffer.allocUnsafe(size_bytes),
    seed = Buffer.from(seed_label, 'utf8')
  for (let i = 0; i < size_bytes; ++i) {
    buf[i] = (seed[i % seed.length] + (i % 251)) & 0xff
  }
  return buf
}

const createTempWorkdir = (prefix) => mkdtempSync(join(tmpdir(), `anydb-s3-${prefix}-`))

const makeBucketName = (client_name) => {
  const stamp = Date.now().toString(36),
    rand = randomBytes(3).toString('hex')
  return `eco-${client_name}-${stamp}-${rand}`.toLowerCase()
}

export const runRcloneWorkflow = async ({
  bin,
  endpoint,
  access_key,
  secret_key,
  region,
  timeout_ms,
  multipart_bytes = DEFAULT_MULTIPART_BYTES,
  env = process.env,
  s3_client
}) => {
  const started = Date.now(),
    work_dir = createTempWorkdir('rclone'),
    conf_path = join(work_dir, 'rclone.conf'),
    src_dir = join(work_dir, 'src'),
    restore_dir = join(work_dir, 'restore'),
    bucket = makeBucketName('rclone'),
    secrets = [access_key, secret_key],
    steps = []

  writeFileSync(conf_path, buildRcloneConfig({ endpoint, access_key, secret_key, region }), {
    mode: 0o600
  })
  chmodSync(conf_path, 0o600)
  mkdirSync(join(src_dir, 'nested'), { recursive: true })
  mkdirSync(restore_dir, { recursive: true })

  writeFileSync(join(src_dir, 'small.txt'), 'rclone-ryow-v1\n')
  writeFileSync(join(src_dir, 'nested', 'sub.bin'), makePatternBuffer(4096, 'rclone-sub'))
  writeFileSync(join(src_dir, 'large.bin'), makePatternBuffer(multipart_bytes, 'rclone-large'))

  const runRclone = (args) =>
    runCommand(bin, ['--config', conf_path, ...args], {
      env,
      timeout_ms,
      secrets
    })

  let purged = false
  try {
    await runRclone(['mkdir', `anydb:${bucket}`])
    steps.push('mkdir')

    await runRclone([
      'copy',
      src_dir,
      `anydb:${bucket}/data`,
      '--s3-upload-cutoff',
      '5M',
      '--s3-chunk-size',
      '5M'
    ])
    steps.push('copy_upload')

    const ls_res = await runRclone(['lsjson', `anydb:${bucket}/data`, '--recursive', '--hash']),
      ls_items = JSON.parse(ls_res.stdout || '[]'),
      ls_paths = new Set(ls_items.filter((item) => !item.IsDir).map((item) => item.Path))
    assert.ok(ls_paths.has('small.txt'), 'rclone lsjson missing small.txt')
    assert.ok(ls_paths.has('nested/sub.bin'), 'rclone lsjson missing nested/sub.bin')
    assert.ok(ls_paths.has('large.bin'), 'rclone lsjson missing large.bin')
    steps.push('lsjson')

    // Mutate source tree and sync to verify updates, additions, and deletions.
    writeFileSync(join(src_dir, 'small.txt'), 'rclone-ryow-v2-updated\n')
    writeFileSync(join(src_dir, 'added.txt'), 'rclone-added-file\n')
    rmSync(join(src_dir, 'nested', 'sub.bin'))
    const expected_hashes = collectDirSha256(src_dir)

    await runRclone([
      'sync',
      src_dir,
      `anydb:${bucket}/data`,
      '--s3-upload-cutoff',
      '5M',
      '--s3-chunk-size',
      '5M'
    ])
    steps.push('sync')

    await runRclone(['check', src_dir, `anydb:${bucket}/data`])
    steps.push('check')

    await runRclone(['copy', `anydb:${bucket}/data`, restore_dir])
    const restored_hashes = collectDirSha256(restore_dir)
    assert.deepEqual(restored_hashes, expected_hashes, 'rclone RYOW SHA256 mismatch after sync')
    steps.push('ryow_restore_sha256')

    await runRclone(['purge', `anydb:${bucket}`])
    purged = true
    steps.push('purge')

    return {
      client: 'rclone',
      ok: true,
      ms: Date.now() - started,
      steps,
      verified_files: Object.keys(expected_hashes).length,
      hashes: expected_hashes
    }
  } finally {
    if (!purged && s3_client) {
      await s3_client.purgeBucket(bucket).catch(() => {})
    }
    rmSync(work_dir, { recursive: true, force: true })
  }
}

export const runResticWorkflow = async ({
  bin,
  endpoint,
  access_key,
  secret_key,
  region,
  timeout_ms,
  env = process.env,
  s3_client
}) => {
  const started = Date.now(),
    work_dir = createTempWorkdir('restic'),
    src_dir = join(work_dir, 'src'),
    restore_dir = join(work_dir, 'restore'),
    cache_dir = join(work_dir, 'cache'),
    bucket = makeBucketName('restic'),
    repo = `s3:${endpoint}/${bucket}/repo`,
    restic_password = randomBytes(18).toString('hex'),
    secrets = [access_key, secret_key, restic_password],
    steps = []

  mkdirSync(join(src_dir, 'docs'), { recursive: true })
  mkdirSync(restore_dir, { recursive: true })
  mkdirSync(cache_dir, { recursive: true })

  writeFileSync(join(src_dir, 'alpha.txt'), 'restic-alpha-v1\n')
  writeFileSync(join(src_dir, 'docs', 'payload.bin'), makePatternBuffer(65_536, 'restic-payload'))
  const v1_hashes = collectDirSha256(src_dir)

  const child_env = {
      ...env,
      AWS_ACCESS_KEY_ID: access_key,
      AWS_SECRET_ACCESS_KEY: secret_key,
      AWS_DEFAULT_REGION: region,
      RESTIC_REPOSITORY: repo,
      RESTIC_PASSWORD: restic_password
    },
    runRestic = (args, cwd = src_dir) =>
      runCommand(bin, ['--cache-dir', cache_dir, ...args], {
        cwd,
        env: child_env,
        timeout_ms,
        secrets
      })

  try {
    if (s3_client) {
      await s3_client.createBucket(bucket)
    }

    await runRestic(['init'])
    steps.push('init')

    await runRestic(['backup', '.', '--tag', 'eco-v1'])
    steps.push('backup_v1')

    await runRestic(['check', '--read-data'])
    steps.push('check_read_data')

    await runRestic(['restore', 'latest', '--target', restore_dir])
    const restored_v1 = collectDirSha256(restore_dir)
    assert.deepEqual(restored_v1, v1_hashes, 'restic v1 restore SHA256 mismatch')
    steps.push('restore_v1_sha256')

    // Second snapshot + forget --keep-last 1 --prune validates snapshot lifecycle.
    writeFileSync(join(src_dir, 'alpha.txt'), 'restic-alpha-v2\n')
    const v2_hashes = collectDirSha256(src_dir)
    await runRestic(['backup', '.', '--tag', 'eco-v2'])
    steps.push('backup_v2')

    await runRestic(['forget', '--keep-last', '1', '--prune'])
    steps.push('forget')

    await runRestic(['check', '--read-data'])
    steps.push('check_after_forget')

    const restore_v2_dir = join(work_dir, 'restore_v2')
    mkdirSync(restore_v2_dir, { recursive: true })
    await runRestic(['restore', 'latest', '--target', restore_v2_dir])
    const restored_v2 = collectDirSha256(restore_v2_dir)
    assert.deepEqual(restored_v2, v2_hashes, 'restic v2 RYOW restore SHA256 mismatch')
    steps.push('restore_v2_sha256')

    return {
      client: 'restic',
      ok: true,
      ms: Date.now() - started,
      steps,
      verified_files: Object.keys(v2_hashes).length,
      hashes: v2_hashes
    }
  } finally {
    if (s3_client) {
      await s3_client.purgeBucket(bucket)
    }
    rmSync(work_dir, { recursive: true, force: true })
  }
}

export const runAwsWorkflow = async ({
  bin,
  endpoint,
  access_key,
  secret_key,
  region,
  timeout_ms,
  multipart_bytes = DEFAULT_MULTIPART_BYTES,
  env = process.env,
  s3_client
}) => {
  const started = Date.now(),
    work_dir = createTempWorkdir('aws'),
    aws_cfg_path = join(work_dir, 'aws.config'),
    aws_creds_path = join(work_dir, 'aws.creds'),
    small_path = join(work_dir, 'small.txt'),
    mp_path = join(work_dir, 'multipart.bin'),
    part1_path = join(work_dir, 'part1.bin'),
    part2_path = join(work_dir, 'part2.bin'),
    dl_small_path = join(work_dir, 'dl-small.txt'),
    dl_mp_path = join(work_dir, 'dl-multipart.bin'),
    bucket = makeBucketName('aws'),
    secrets = [access_key, secret_key],
    steps = []

  writeFileSync(aws_cfg_path, buildAwsConfig(), { mode: 0o600 })
  writeFileSync(aws_creds_path, '', { mode: 0o600 })

  const small_buf = Buffer.from('aws-cli-ryow-payload\n', 'utf8'),
    part_split = Math.max(1, Math.floor(multipart_bytes / 2)),
    mp_buf = makePatternBuffer(multipart_bytes, 'aws-multipart'),
    part1_buf = mp_buf.subarray(0, part_split),
    part2_buf = mp_buf.subarray(part_split),
    small_sha256 = sha256Hex(small_buf),
    mp_sha256 = sha256Hex(mp_buf)

  writeFileSync(small_path, small_buf)
  writeFileSync(mp_path, mp_buf)
  writeFileSync(part1_path, part1_buf)
  writeFileSync(part2_path, part2_buf)

  const child_env = {
      ...env,
      AWS_ACCESS_KEY_ID: access_key,
      AWS_SECRET_ACCESS_KEY: secret_key,
      AWS_DEFAULT_REGION: region,
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_CONFIG_FILE: aws_cfg_path,
      AWS_SHARED_CREDENTIALS_FILE: aws_creds_path
    },
    runAws = (args) =>
      runCommand(bin, [...args, '--endpoint-url', endpoint, '--region', region], {
        env: child_env,
        timeout_ms,
        secrets
      })

  let bucket_removed = false
  try {
    await runAws(['s3', 'mb', `s3://${bucket}`])
    steps.push('mb')

    await runAws(['s3', 'cp', small_path, `s3://${bucket}/small.txt`])
    steps.push('cp_upload')

    const create_mp = await runAws([
        's3api',
        'create-multipart-upload',
        '--bucket',
        bucket,
        '--key',
        'multipart.bin',
        '--output',
        'json'
      ]),
      upload_id = JSON.parse(create_mp.stdout).UploadId
    assert.ok(upload_id, 'aws create-multipart-upload returned empty UploadId')

    const up1 = await runAws([
        's3api',
        'upload-part',
        '--bucket',
        bucket,
        '--key',
        'multipart.bin',
        '--part-number',
        '1',
        '--body',
        part1_path,
        '--upload-id',
        upload_id,
        '--output',
        'json'
      ]),
      etag1 = JSON.parse(up1.stdout).ETag
    assert.ok(etag1, 'aws upload-part #1 returned empty ETag')

    const up2 = await runAws([
        's3api',
        'upload-part',
        '--bucket',
        bucket,
        '--key',
        'multipart.bin',
        '--part-number',
        '2',
        '--body',
        part2_path,
        '--upload-id',
        upload_id,
        '--output',
        'json'
      ]),
      etag2 = JSON.parse(up2.stdout).ETag
    assert.ok(etag2, 'aws upload-part #2 returned empty ETag')

    await runAws([
      's3api',
      'complete-multipart-upload',
      '--bucket',
      bucket,
      '--key',
      'multipart.bin',
      '--upload-id',
      upload_id,
      '--multipart-upload',
      JSON.stringify({
        Parts: [
          { PartNumber: 1, ETag: etag1 },
          { PartNumber: 2, ETag: etag2 }
        ]
      }),
      '--output',
      'json'
    ])
    steps.push('multipart_upload')

    const ls_res = await runAws(['s3', 'ls', `s3://${bucket}/`, '--recursive'])
    assert.ok(ls_res.stdout.includes('small.txt'), 'aws s3 ls missing small.txt')
    assert.ok(ls_res.stdout.includes('multipart.bin'), 'aws s3 ls missing multipart.bin')
    steps.push('ls')

    const head_small = JSON.parse(
      (
        await runAws([
          's3api',
          'head-object',
          '--bucket',
          bucket,
          '--key',
          'small.txt',
          '--output',
          'json'
        ])
      ).stdout
    )
    assert.equal(
      Number(head_small.ContentLength),
      small_buf.length,
      'head-object small length mismatch'
    )
    assert.ok(head_small.ETag, 'head-object small missing ETag')

    const head_mp = JSON.parse(
      (
        await runAws([
          's3api',
          'head-object',
          '--bucket',
          bucket,
          '--key',
          'multipart.bin',
          '--output',
          'json'
        ])
      ).stdout
    )
    assert.equal(
      Number(head_mp.ContentLength),
      mp_buf.length,
      'head-object multipart length mismatch'
    )
    steps.push('head_object')

    await runAws(['s3', 'cp', `s3://${bucket}/small.txt`, dl_small_path])
    await runAws(['s3', 'cp', `s3://${bucket}/multipart.bin`, dl_mp_path])
    assert.equal(
      computeFileSha256(dl_small_path),
      small_sha256,
      'aws small.txt RYOW SHA256 mismatch'
    )
    assert.equal(computeFileSha256(dl_mp_path), mp_sha256, 'aws multipart.bin RYOW SHA256 mismatch')
    assert.equal(statSync(dl_mp_path).size, mp_buf.length)
    steps.push('cp_download_sha256')

    await runAws(['s3', 'rm', `s3://${bucket}/small.txt`])
    await runAws(['s3', 'rm', `s3://${bucket}/multipart.bin`])
    steps.push('rm')

    await runAws(['s3', 'rb', `s3://${bucket}`])
    bucket_removed = true
    steps.push('rb')

    return {
      client: 'aws',
      ok: true,
      ms: Date.now() - started,
      steps,
      verified_files: 2,
      hashes: {
        'small.txt': small_sha256,
        'multipart.bin': mp_sha256
      }
    }
  } finally {
    if (!bucket_removed && s3_client) {
      await s3_client.purgeBucket(bucket).catch(() => {})
    }
    rmSync(work_dir, { recursive: true, force: true })
  }
}

const WORKFLOW_MAP = {
  rclone: runRcloneWorkflow,
  restic: runResticWorkflow,
  aws: runAwsWorkflow
}

export const runEcoClients = async (cfg, custom_deps = {}) => {
  const started = Date.now(),
    env = custom_deps.env ?? process.env,
    bins = (custom_deps.resolveClientBins ?? resolveClientBins)(cfg.clients, env, custom_deps.bins),
    s3_client =
      custom_deps.s3_client === undefined
        ? new S3Client({
            endpoint: cfg.endpoint,
            access_key: cfg.access_key,
            secret_key: cfg.secret_key,
            region: cfg.region,
            request_timeout_ms: Math.min(cfg.timeout_ms, 30_000)
          })
        : custom_deps.s3_client,
    secrets = [cfg.access_key, cfg.secret_key],
    results = []

  for (const name of cfg.clients) {
    const workflow = custom_deps.workflows?.[name] ?? WORKFLOW_MAP[name]
    try {
      const res = await workflow({
        bin: bins[name],
        endpoint: cfg.endpoint,
        access_key: cfg.access_key,
        secret_key: cfg.secret_key,
        region: cfg.region,
        timeout_ms: cfg.timeout_ms,
        multipart_bytes: custom_deps.multipart_bytes ?? DEFAULT_MULTIPART_BYTES,
        env,
        s3_client
      })
      results.push(res)
    } catch (error) {
      const raw_msg = error instanceof Error ? error.message : String(error)
      results.push({
        client: name,
        ok: false,
        ms: 0,
        steps: [],
        error: redactOutput(raw_msg, secrets)
      })
    }
  }

  const passed = results.filter((r) => r.ok).length,
    failed = results.length - passed,
    report = {
      ok: failed === 0,
      endpoint: sanitizeEndpoint(cfg.endpoint),
      region: cfg.region,
      clients: [...cfg.clients],
      passed,
      failed,
      duration_ms: Date.now() - started,
      results
    }

  if (cfg.out) {
    mkdirSync(dirname(cfg.out), { recursive: true })
    writeFileSync(cfg.out, JSON.stringify(report, null, 2) + '\n')
  }

  return report
}

export const main = async (arg_li = Bun.argv.slice(2), env = process.env, custom_deps = {}) => {
  let cfg
  try {
    const argv = parseEcoArgs(arg_li)
    if (argv.help) {
      help()
      return 0
    }
    cfg = resolveEcoConfig(argv, env)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }

  try {
    const report = await runEcoClients(cfg, { ...custom_deps, env: custom_deps.env ?? env })
    if (cfg.json) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(
        `eco_clients: passed=${report.passed}/${report.clients.length}, failed=${report.failed}, endpoint=${report.endpoint}`
      )
      for (const item of report.results) {
        if (item.ok) {
          console.log(`  PASS ${item.client} (${item.ms}ms): ${item.steps.join(' -> ')}`)
        } else {
          console.error(`  FAIL ${item.client}: ${item.error}`)
        }
      }
    }
    return report.ok ? 0 : 1
  } catch (error) {
    const raw_msg = error instanceof Error ? error.message : String(error)
    console.error(redactOutput(raw_msg, [cfg.access_key, cfg.secret_key]))
    return 1
  }
}

if (import.meta.main) process.exit(await main())
