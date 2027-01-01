import { describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CLIENT_LI,
  DEFAULT_ECO_TIMEOUT_MS,
  DEFAULT_MULTIPART_BYTES,
  buildAwsConfig,
  buildRcloneConfig,
  collectDirSha256,
  computeFileSha256,
  help,
  main,
  parseClientList,
  parseEcoArgs,
  redactOutput,
  resolveClientBins,
  resolveEcoConfig,
  runAwsWorkflow,
  runCommand,
  runEcoClients,
  runRcloneWorkflow,
  runResticWorkflow,
  sanitizeEndpoint
} from './eco_clients.js'

const makeMockSuite = (mock_dir, state_dir) => {
  const runner_js = join(mock_dir, 'mock_driver.js')
  writeFileSync(
    runner_js,
    `
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const state_dir = ${JSON.stringify(state_dir)},
  cmd = process.argv[2],
  args = process.argv.slice(3),
  log_path = join(state_dir, 'invocations.jsonl')

const logCall = (entry) => {
  const prev = existsSync(log_path) ? readFileSync(log_path, 'utf8') : ''
  writeFileSync(log_path, prev + JSON.stringify(entry) + '\\n')
}

if (process.env.MOCK_FAIL_CMD === cmd) {
  console.error('boom secret=' + (process.env.AWS_SECRET_ACCESS_KEY || '') + ' from 10.20.30.40')
  process.exit(2)
}

if (process.env.MOCK_STALL_CMD === cmd) {
  setInterval(() => {}, 1000)
} else if (cmd === 'rclone') {
  const idx = args.indexOf('--config'),
    conf_path = idx >= 0 ? args[idx + 1] : '',
    rest = idx >= 0 ? [...args.slice(0, idx), ...args.slice(idx + 2)] : args,
    sub = rest[0]
  logCall({ cmd, sub, args: rest, has_conf: Boolean(conf_path && existsSync(conf_path)) })

  const remote_dir = join(state_dir, 'rclone_remote')
  if (sub === 'mkdir') {
    const b = rest[1].replace('anydb:', '')
    mkdirSync(join(remote_dir, b), { recursive: true })
  } else if (sub === 'copy' || sub === 'sync') {
    const src = rest[1], dst = rest[2]
    if (dst.startsWith('anydb:')) {
      const target = join(remote_dir, dst.replace('anydb:', ''))
      if (sub === 'sync' && existsSync(target)) rmSync(target, { recursive: true, force: true })
      mkdirSync(target, { recursive: true })
      cpSync(src, target, { recursive: true })
    } else {
      const origin = join(remote_dir, src.replace('anydb:', ''))
      cpSync(origin, dst, { recursive: true })
      if (process.env.MOCK_CORRUPT_RESTORE === 'rclone') {
        writeFileSync(join(dst, 'added.txt'), 'corrupted-bytes')
      }
    }
  } else if (sub === 'lsjson') {
    const origin = join(remote_dir, rest[1].replace('anydb:', '')),
      items = []
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, e.name)
        if (e.isDirectory()) walk(full)
        else items.push({ Path: relative(origin, full).replaceAll('\\\\', '/'), Size: statSync(full).size, IsDir: false })
      }
    }
    walk(origin)
    console.log(JSON.stringify(items))
  } else if (sub === 'check') {
    // Verified by caller SHA256 check after copy back.
  } else if (sub === 'purge') {
    rmSync(join(remote_dir, rest[1].replace('anydb:', '')), { recursive: true, force: true })
  } else {
    process.exit(1)
  }
} else if (cmd === 'restic') {
  const idx = args.indexOf('--cache-dir'),
    rest = idx >= 0 ? [...args.slice(0, idx), ...args.slice(idx + 2)] : args,
    sub = rest[0]
  logCall({ cmd, sub, args: rest, repo: process.env.RESTIC_REPOSITORY, has_pw: Boolean(process.env.RESTIC_PASSWORD) })

  const repo_dir = join(state_dir, 'restic_snaps')
  if (sub === 'init') {
    mkdirSync(repo_dir, { recursive: true })
    writeFileSync(join(repo_dir, 'count.txt'), '0')
  } else if (sub === 'backup') {
    const count = Number(readFileSync(join(repo_dir, 'count.txt'), 'utf8')) + 1
    writeFileSync(join(repo_dir, 'count.txt'), String(count))
    const snap_dir = join(repo_dir, 'latest')
    if (existsSync(snap_dir)) rmSync(snap_dir, { recursive: true, force: true })
    mkdirSync(snap_dir, { recursive: true })
    cpSync(process.cwd(), snap_dir, { recursive: true })
  } else if (sub === 'check') {
    if (!rest.includes('--read-data')) process.exit(3)
  } else if (sub === 'restore') {
    const t_idx = rest.indexOf('--target'),
      target_dir = rest[t_idx + 1]
    cpSync(join(repo_dir, 'latest'), target_dir, { recursive: true })
    if (process.env.MOCK_CORRUPT_RESTORE === 'restic') {
      writeFileSync(join(target_dir, 'alpha.txt'), 'corrupted-restic')
    }
  } else if (sub === 'forget') {
    if (!rest.includes('--prune')) process.exit(4)
  } else {
    process.exit(1)
  }
} else if (cmd === 'aws') {
  logCall({ cmd, args, endpoint_url: args[args.indexOf('--endpoint-url') + 1] })
  const aws_dir = join(state_dir, 'aws_store'),
    svc = args[0],
    sub = args[1]
  const flagVal = (flag) => {
    const i = args.indexOf(flag)
    return i >= 0 ? args[i + 1] : ''
  }

  if (svc === 's3' && sub === 'mb') {
    const b = args[2].replace('s3://', '')
    mkdirSync(join(aws_dir, b), { recursive: true })
  } else if (svc === 's3' && sub === 'cp') {
    const src = args[2], dst = args[3]
    if (dst.startsWith('s3://')) {
      const [b, ...k] = dst.replace('s3://', '').split('/')
      writeFileSync(join(aws_dir, b, k.join('/')), readFileSync(src))
    } else {
      const [b, ...k] = src.replace('s3://', '').split('/')
      let data = readFileSync(join(aws_dir, b, k.join('/')))
      if (process.env.MOCK_CORRUPT_RESTORE === 'aws' && k.join('/') === 'small.txt') {
        data = Buffer.from('tampered')
      }
      writeFileSync(dst, data)
    }
  } else if (svc === 's3api' && sub === 'create-multipart-upload') {
    const b = flagVal('--bucket'), k = flagVal('--key'), uid = 'mp-upload-1'
    mkdirSync(join(aws_dir, '_mp', b, k, uid), { recursive: true })
    console.log(JSON.stringify({ UploadId: uid }))
  } else if (svc === 's3api' && sub === 'upload-part') {
    const b = flagVal('--bucket'), k = flagVal('--key'), pn = flagVal('--part-number'), body = flagVal('--body'), uid = flagVal('--upload-id')
    writeFileSync(join(aws_dir, '_mp', b, k, uid, pn), readFileSync(body))
    console.log(JSON.stringify({ ETag: '"etag-' + pn + '"' }))
  } else if (svc === 's3api' && sub === 'complete-multipart-upload') {
    const b = flagVal('--bucket'), k = flagVal('--key'), uid = flagVal('--upload-id'),
      spec = JSON.parse(flagVal('--multipart-upload')),
      chunks = spec.Parts.map((p) => readFileSync(join(aws_dir, '_mp', b, k, uid, String(p.PartNumber))))
    writeFileSync(join(aws_dir, b, k), Buffer.concat(chunks))
    console.log(JSON.stringify({ ETag: '"etag-final"' }))
  } else if (svc === 's3' && sub === 'ls') {
    const b = args[2].replace('s3://', '').split('/')[0]
    const files = readdirSync(join(aws_dir, b))
    console.log(files.map((f) => '2027-01-01 00:00:00 10 ' + f).join('\\n'))
  } else if (svc === 's3api' && sub === 'head-object') {
    const b = flagVal('--bucket'), k = flagVal('--key'),
      size = statSync(join(aws_dir, b, k)).size
    console.log(JSON.stringify({ ContentLength: size, ETag: '"etag-ok"' }))
  } else if (svc === 's3' && sub === 'rm') {
    const [b, ...k] = args[2].replace('s3://', '').split('/')
    rmSync(join(aws_dir, b, k.join('/')))
  } else if (svc === 's3' && sub === 'rb') {
    const b = args[2].replace('s3://', '')
    rmSync(join(aws_dir, b), { recursive: true, force: true })
  } else {
    process.exit(1)
  }
}
`
  )

  for (const name of CLIENT_LI) {
    const bin_path = join(mock_dir, name)
    writeFileSync(
      bin_path,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(runner_js)} ${name} "$@"\n`
    )
    chmodSync(bin_path, 0o755)
  }
}

const startLoopbackS3 = () => {
  const buckets = new Set(),
    ops = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const url = new URL(req.url),
        bucket = url.pathname.split('/')[1]
      ops.push(`${req.method} ${url.pathname}${url.search}`)
      if (req.method === 'PUT' && bucket) {
        buckets.add(bucket)
        return new Response('', { status: 200 })
      }
      if (req.method === 'DELETE' && bucket) {
        buckets.delete(bucket)
        return new Response('', { status: 204 })
      }
      return new Response('', { status: 404 })
    }
  })
  return { server, buckets, ops }
}

describe('S3 eco_clients configuration, redaction, and binary discovery', () => {
  test('parses CLI flags, defaults, client subsets, and rejects missing credentials or invalid inputs', () => {
    const argv = parseEcoArgs([
        '--endpoint',
        'http://127.0.0.1:9010',
        '--access-key',
        'AKTEST01',
        '--secret-key',
        'SKTEST01',
        '--region',
        'eu-west-1',
        '--clients',
        'rclone,aws',
        '--out',
        '/tmp/eco-report.json',
        '--timeout-ms',
        '45000',
        '--json'
      ]),
      cfg = resolveEcoConfig(argv, {})

    expect(CLIENT_LI).toEqual(['rclone', 'restic', 'aws'])
    expect(DEFAULT_ECO_TIMEOUT_MS).toBe(120_000)
    expect(DEFAULT_MULTIPART_BYTES).toBeGreaterThan(5 * 1024 * 1024)
    expect(cfg.endpoint).toBe('http://127.0.0.1:9010')
    expect(cfg.access_key).toBe('AKTEST01')
    expect(cfg.secret_key).toBe('SKTEST01')
    expect(cfg.region).toBe('eu-west-1')
    expect(cfg.clients).toEqual(['rclone', 'aws'])
    expect(cfg.out).toBe('/tmp/eco-report.json')
    expect(cfg.timeout_ms).toBe(45_000)
    expect(cfg.json).toBe(true)

    expect(parseClientList(undefined)).toEqual(['rclone', 'restic', 'aws'])
    expect(parseClientList('restic, restic')).toEqual(['restic'])
    expect(() => parseClientList('')).toThrow('non-empty')
    expect(() => parseClientList('rclone,')).toThrow('empty entry')
    expect(() => parseClientList('mc')).toThrow('unknown client "mc"')

    expect(() => resolveEcoConfig(parseEcoArgs([]), {})).toThrow('missing S3 access key')
    expect(() => resolveEcoConfig(parseEcoArgs(['--access-key', 'AK1']), {})).toThrow(
      'missing S3 secret key'
    )
    expect(() =>
      resolveEcoConfig(
        parseEcoArgs(['--access-key', 'AK1', '--secret-key', 'SK1', '--timeout-ms', '0']),
        {}
      )
    ).toThrow('positive integer')

    const orig_log = console.log
    console.log = () => {}
    try {
      help()
    } finally {
      console.log = orig_log
    }
  })

  test('redacts secrets, emails, and non-loopback IPs and builds path-style client configs', () => {
    expect(sanitizeEndpoint('http://127.0.0.1:9010')).toBe('http://127.0.0.1:9010')
    expect(sanitizeEndpoint('https://10.0.12.34:9443')).toBe('https://<endpoint>:9443')
    expect(sanitizeEndpoint('not-a-url')).toBe('<endpoint>')

    const scrubbed = redactOutput(
      'err key=MY_AK secret=MY_SK host=10.20.30.40 local=127.0.0.1 mail=ops@example.com',
      ['MY_AK', 'MY_SK']
    )
    expect(scrubbed).not.toContain('MY_AK')
    expect(scrubbed).not.toContain('MY_SK')
    expect(scrubbed).not.toContain('10.20.30.40')
    expect(scrubbed).not.toContain('ops@example.com')
    expect(scrubbed).toContain('127.0.0.1')

    const rclone_ini = buildRcloneConfig({
      endpoint: 'http://127.0.0.1:9010',
      access_key: 'AK1',
      secret_key: 'SK1',
      region: 'us-east-1'
    })
    expect(rclone_ini).toContain('force_path_style = true')
    expect(rclone_ini).toContain('endpoint = http://127.0.0.1:9010')
    expect(buildAwsConfig()).toContain('addressing_style = path')
  })

  test('fails loudly when required external binaries are missing rather than faking pass', async () => {
    const empty_dir = mkdtempSync(join(tmpdir(), 'anydb-eco-empty-'))
    try {
      expect(() => resolveClientBins(['rclone', 'restic', 'aws'], { PATH: empty_dir })).toThrow(
        'missing required external S3 client binary: rclone, restic, aws'
      )

      const err_lines = [],
        orig_err = console.error
      console.error = (...a) => err_lines.push(a.join(' '))
      try {
        const exit_code = await main(
          [
            '--endpoint',
            'http://127.0.0.1:9010',
            '--access-key',
            'AKTEST',
            '--secret-key',
            'SKTEST'
          ],
          { PATH: empty_dir }
        )
        expect(exit_code).toBe(1)
        expect(err_lines.join('\n')).toContain('missing required external S3 client binary')
      } finally {
        console.error = orig_err
      }
    } finally {
      rmSync(empty_dir, { recursive: true, force: true })
    }
  })
})

describe('S3 eco_clients workflows with mock command directory and loopback server', () => {
  test('executes rclone, restic, and aws CLI workflows, verifies SHA256/RYOW, and writes sanitized report', async () => {
    const tmp_root = mkdtempSync(join(tmpdir(), 'anydb-eco-mock-')),
      mock_dir = join(tmp_root, 'bin'),
      state_dir = join(tmp_root, 'state'),
      out_path = join(tmp_root, 'out', 'report.json'),
      { server, buckets } = startLoopbackS3()

    mkdirSync(mock_dir, { recursive: true })
    mkdirSync(state_dir, { recursive: true })
    makeMockSuite(mock_dir, state_dir)

    try {
      const bins = resolveClientBins(CLIENT_LI, { PATH: mock_dir })
      expect(Object.keys(bins)).toEqual(['rclone', 'restic', 'aws'])

      const stdout_lines = [],
        orig_log = console.log
      console.log = (...a) => stdout_lines.push(a.join(' '))
      let exit_code
      try {
        exit_code = await main(
          [
            '--endpoint',
            `http://127.0.0.1:${server.port}`,
            '--access-key',
            'AKMOCK123',
            '--secret-key',
            'SKMOCKSECRET456',
            '--out',
            out_path,
            '--json'
          ],
          { PATH: mock_dir },
          { multipart_bytes: 2048 }
        )
      } finally {
        console.log = orig_log
      }

      expect(exit_code).toBe(0)
      expect(existsSync(out_path)).toBe(true)

      const report = JSON.parse(readFileSync(out_path, 'utf8'))
      expect(report.ok).toBe(true)
      expect(report.passed).toBe(3)
      expect(report.failed).toBe(0)
      expect(report.results.map((r) => r.client)).toEqual(['rclone', 'restic', 'aws'])
      expect(report.results[0].steps).toEqual([
        'mkdir',
        'copy_upload',
        'lsjson',
        'sync',
        'check',
        'ryow_restore_sha256',
        'purge'
      ])
      expect(report.results[1].steps).toEqual([
        'init',
        'backup_v1',
        'check_read_data',
        'restore_v1_sha256',
        'backup_v2',
        'forget',
        'check_after_forget',
        'restore_v2_sha256'
      ])
      expect(report.results[2].steps).toEqual([
        'mb',
        'cp_upload',
        'multipart_upload',
        'ls',
        'head_object',
        'cp_download_sha256',
        'rm',
        'rb'
      ])

      // Verify no credentials appear anywhere in report or stdout.
      const serialized = JSON.stringify(report) + stdout_lines.join('\n')
      expect(serialized).not.toContain('AKMOCK123')
      expect(serialized).not.toContain('SKMOCKSECRET456')

      // Loopback bucket created for restic must have been purged by finally cleanup.
      expect(buckets.size).toBe(0)

      // Confirm SHA256 helpers compute deterministic digests on files and directories.
      const f = join(tmp_root, 'sample.txt')
      writeFileSync(f, 'abc')
      expect(computeFileSha256(f)).toBe(
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
      )
      expect(collectDirSha256(join(tmp_root, 'out'))['report.json'].length).toBe(64)
    } finally {
      server.stop(true)
      rmSync(tmp_root, { recursive: true, force: true })
    }
  })

  test('detects SHA256 RYOW corruption, redacts failing command errors, and enforces timeouts', async () => {
    const tmp_root = mkdtempSync(join(tmpdir(), 'anydb-eco-err-')),
      mock_dir = join(tmp_root, 'bin'),
      state_dir = join(tmp_root, 'state'),
      { server } = startLoopbackS3()

    mkdirSync(mock_dir, { recursive: true })
    mkdirSync(state_dir, { recursive: true })
    makeMockSuite(mock_dir, state_dir)

    try {
      const bins = resolveClientBins(CLIENT_LI, { PATH: mock_dir }),
        base_ctx = {
          endpoint: `http://127.0.0.1:${server.port}`,
          access_key: 'AKERR123',
          secret_key: 'SKERRSECRET789',
          region: 'us-east-1',
          timeout_ms: 5_000,
          multipart_bytes: 1024
        }

      await expect(
        runRcloneWorkflow({
          ...base_ctx,
          bin: bins.rclone,
          env: { PATH: mock_dir, MOCK_CORRUPT_RESTORE: 'rclone' }
        })
      ).rejects.toThrow('rclone RYOW SHA256 mismatch')

      await expect(
        runResticWorkflow({
          ...base_ctx,
          bin: bins.restic,
          env: { PATH: mock_dir, MOCK_CORRUPT_RESTORE: 'restic' }
        })
      ).rejects.toThrow('restic v1 restore SHA256 mismatch')

      await expect(
        runAwsWorkflow({
          ...base_ctx,
          bin: bins.aws,
          env: { PATH: mock_dir, MOCK_CORRUPT_RESTORE: 'aws' }
        })
      ).rejects.toThrow('aws small.txt RYOW SHA256 mismatch')

      // Command failure must redact secret & IP in runEcoClients report.
      const fail_report = await runEcoClients(
        {
          ...base_ctx,
          clients: ['aws'],
          out: null,
          json: true
        },
        {
          env: { PATH: mock_dir, MOCK_FAIL_CMD: 'aws' },
          s3_client: null
        }
      )
      expect(fail_report.ok).toBe(false)
      expect(fail_report.failed).toBe(1)
      expect(fail_report.results[0].error).toContain('[REDACTED]')
      expect(fail_report.results[0].error).toContain('[REDACTED_IP]')
      expect(fail_report.results[0].error).not.toContain('SKERRSECRET789')
      expect(fail_report.results[0].error).not.toContain('10.20.30.40')

      // Stalled subprocess must time out cleanly.
      await expect(
        runCommand(bins.aws, ['s3', 'ls'], {
          env: { PATH: mock_dir, MOCK_STALL_CMD: 'aws' },
          timeout_ms: 50
        })
      ).rejects.toThrow('timed out after 50ms')
    } finally {
      server.stop(true)
      rmSync(tmp_root, { recursive: true, force: true })
    }
  })
})
