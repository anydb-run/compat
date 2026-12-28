// Upstream S3 compatibility corpus manifest and reconciliation helpers.
//
// Parses the curated S3 test list and Rust E2E test tree without modifying the
// read-only reference checkout, ensuring every upstream case is either mapped
// to an AnyDB live wire scenario group or accounted for with an explicit
// compatibility boundary reason.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { REPO_ROOT } from '../lib/daemon.js'

export const RUSTFS_ROOT = join(REPO_ROOT, 'ref', 'base', 'obj', 'rustfs'),
  IMPLEMENTED_LIST_PATH = join(
    RUSTFS_ROOT,
    'scripts',
    's3-tests',
    'implemented_tests.txt'
  ),
  E2E_SRC_DIR = join(RUSTFS_ROOT, 'crates', 'e2e_test', 'src'),
  GROUP_LI = ['bucket', 'object', 'multipart', 'auth', 'policy']

// Parses `implemented_tests.txt`, stripping blank lines and `#` comments.
export const parseImplementedTests = (text) => {
  const line_li = String(text).split(/\r?\n/),
    raw_li = [],
    unique_li = [],
    seen = new Set(),
    duplicate_li = []

  for (const line of line_li) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    raw_li.push(trimmed)
    if (seen.has(trimmed)) {
      duplicate_li.push(trimmed)
    } else {
      seen.add(trimmed)
      unique_li.push(trimmed)
    }
  }
  return {
    total_lines: line_li.length,
    raw_li,
    unique_li,
    duplicate_li
  }
}

const walkRsFiles = (dir, out = []) => {
  if (!existsSync(dir)) return out
  const entry_li = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  )
  for (const entry of entry_li) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkRsFiles(full, out)
    else if (entry.isFile() && entry.name.endsWith('.rs')) out.push(full)
  }
  return out
}

const TEST_ATTR_RE = /^\s*#\[(?:tokio::)?test(?:\([^\]]*\))?\]/,
  ATTR_LINE_RE = /^\s*#\[/,
  FN_DEF_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)/

// Extracts every `#[test]` / `#[tokio::test]` function from `crates/e2e_test/src`.
export const enumerateE2eTests = (src_dir = E2E_SRC_DIR) => {
  const file_li = walkRsFiles(src_dir),
    test_li = []
  for (const file_path of file_li) {
    const rel_path = relative(src_dir, file_path).replaceAll('\\', '/'),
      line_li = readFileSync(file_path, 'utf8').split(/\r?\n/)
    let armed = false
    for (const line of line_li) {
      if (TEST_ATTR_RE.test(line)) {
        armed = true
        continue
      }
      if (!armed) continue
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('//') || ATTR_LINE_RE.test(line))
        continue
      const match = FN_DEF_RE.exec(line)
      if (match) {
        test_li.push({
          file: rel_path,
          name: match[1],
          id: `${rel_path}::${match[1]}`
        })
      }
      armed = false
    }
  }
  return test_li
}

const BLOCKED_IMPLEMENTED_RULES = [
  {
    match: /(?:^|_)acl(?:$|_)|canned_acl/,
    reason:
      'legacy XML bucket/object ACL grants are intentionally replaced by tenant RBAC, PublicAccessBlock, and bucket policies'
  },
  {
    match: /(?:sse_kms|sse_s3|encrypted_transfer|_encryption_kms)/,
    reason:
      'external KMS and server-managed SSE-S3 keyrings are excluded; client-provided SSE-C encryption is tested directly'
  },
  {
    match: /_torrent$/,
    reason: 'BitTorrent object distribution subresource is unsupported'
  },
  {
    match: /bucket_logging/,
    reason: 'server access logging delivery targets are outside S3 gateway scope'
  },
  {
    match: /_tenant(?:$|_)/,
    reason:
      'Ceph RGW colon-prefixed tenant bucket syntax is outside standard AWS S3 path/vhost semantics'
  },
  {
    match: /^test_expected_bucket_owner$/,
    reason: 'AWS 12-digit account ID x-amz-expected-bucket-owner validation is not used'
  },
  {
    match: /^test_object_content_encoding_aws_chunked$/,
    reason: 'Content-Encoding aws-chunked legacy header preservation edge case is excluded'
  },
  {
    match: /^test_object_checksum_crc64nvme$/,
    reason:
      'proto/s3/gateway/src/checksum.rs:42-99 S3ChecksumAlg::parse supports only Crc32/Crc32c/Sha1/Sha256 and rejects CRC64NVME with InvalidArgument'
  },
  {
    match:
      /^(?:test_bucket_policy_put_obj_(?:kms_s3|s3_kms|kms_noenc|s3_noenc)|test_encryption_sse_c_(?:deny_algo|enforced)_with_bucket_policy)$/,
    reason:
      'proto/s3/gateway/src/policy_eval.rs:48-56,73-84 compile_bucket_policy allows only aws:principalaccount, aws:userid, aws:username, and s3:prefix'
  },
  {
    match: /^test_encryption_sse_c_post_object_authenticated_request$/,
    reason:
      'proto/s3/gateway/src/post_object.rs:235-244 extract_post_headers rejects SSE-C headers on browser POST form uploads'
  },
  {
    match:
      /^(?:test_lifecycle_transition_set_invalid_date|test_lifecycle_expiration_header_(?:head|put|tags_head|and_tags_head))$/,
    reason:
      'proto/s3/gateway/src/xml_config.rs:323-444 parse_lifecycle_xml ignores <Transition> and the gateway does not emit x-amz-expiration'
  },
  {
    match: /^test_non_multipart_(?:sse_c_)?get_part$/,
    reason:
      'proto/s3/gateway/src/server.rs:607-758 and object_get.rs ignore ?partNumber=N on non-multipart GET/HEAD and omit x-amz-mp-parts-count'
  },
  {
    match: /^test_get_paginated_multipart_object_attributes$/,
    reason:
      'proto/s3/gateway/src/object_meta_ops.rs:505-548 and xml_version.rs:164-193 return only TotalPartsCount without x-amz-max-parts pagination or <Part> entries'
  }
]

// Classifies one upstream s3-tests entry into a live wire group or explicit block.
export const classifyImplementedTest = (name) => {
  for (const rule of BLOCKED_IMPLEMENTED_RULES) {
    if (rule.match.test(name)) {
      return { name, status: 'blocked', reason: rule.reason }
    }
  }
  if (/(?:policy|public_block|object_lock|legal_hold|retention)/.test(name)) {
    return { name, status: 'run', group: 'policy' }
  }
  if (/multipart|abort_multipart|upload_part_copy/.test(name)) {
    return { name, status: 'run', group: 'multipart' }
  }
  if (
    /(?:auth|post_object|presigned|expires|anon|anonymous)/.test(name)
  ) {
    return { name, status: 'run', group: 'auth' }
  }
  if (
    /(?:^test_bucket(?:s|v2)?_|lifecycle|cors|bucket_tagging|set_bucket_tagging|bucket_encryption|encryption_s3)/.test(
      name
    )
  ) {
    return { name, status: 'run', group: 'bucket' }
  }
  return { name, status: 'run', group: 'object' }
}

const BLOCKED_E2E_FILE_RULES = [
  {
    match:
      /^(?:distributed|on_demand_migration|protocols|rpc_fault_proxy)\//,
    reason:
      'internal distributed storage, migration, fault-proxy, and non-S3 protocol harnesses are specific to RustFS internals'
  },
  {
    match:
      /(?:admin_|console_|oidc_|sts_|fault_proxy|chaos|reliability_|replacement_|degraded_|replication_|tier_|snowball_|table_|website_hosting|notification_|observability_|otel_|api_rate_limit|connection_cap|server_startup_|upgrade_|persistence_|dual_stack_|get_stream_failure|get_codec_streaming|stale_multipart_cleanup|cluster_|namespace_lock_quorum|bucket_logging|select_request_root|object_lambda|storage_class_capability|access_request_validation|archive_download_integrity|bucket_stats_regression|compression_test|delete_marker_migration|multipart_upload_id_test|tls_|reliant\/node_interact|reliant\/head_tls|storage_metric)/,
    reason:
      'internal cluster, admin IAM, multi-disk EC, or vendor extension suite outside external S3 wire protocol scope'
  }
]

// Classifies one Rust E2E test entry against AnyDB S3 wire capabilities.
export const classifyE2eTest = (file, name) => {
  for (const rule of BLOCKED_E2E_FILE_RULES) {
    if (rule.match.test(file)) {
      return { id: `${file}::${name}`, file, name, status: 'blocked', reason: rule.reason }
    }
  }
  if (/(?:policy|object_lock|conditional_write)/.test(file)) {
    return { id: `${file}::${name}`, file, name, status: 'run', group: 'policy' }
  }
  if (/multipart/.test(file)) {
    return { id: `${file}::${name}`, file, name, status: 'run', group: 'multipart' }
  }
  if (/(?:sigv4|presigned|anonymous|auth_failure)/.test(file)) {
    return { id: `${file}::${name}`, file, name, status: 'run', group: 'auth' }
  }
  if (/(?:create_bucket|quota)/.test(file)) {
    return { id: `${file}::${name}`, file, name, status: 'run', group: 'bucket' }
  }
  return { id: `${file}::${name}`, file, name, status: 'run', group: 'object' }
}

const summarizeEntries = (entry_li) => {
  const by_group = Object.fromEntries(GROUP_LI.map((g) => [g, 0]))
  let run = 0,
    blocked = 0
  for (const entry of entry_li) {
    if (entry.status === 'run') {
      run += 1
      by_group[entry.group] = (by_group[entry.group] ?? 0) + 1
    } else if (entry.status === 'blocked') {
      blocked += 1
    }
  }
  return { total: entry_li.length, run, blocked, by_group }
}

// Reconciles the upstream manifest and Rust E2E inventory against AnyDB's
// compatibility mapping, throwing if any upstream test is uncategorized.
export const reconcileManifest = (repo_root = REPO_ROOT) => {
  const list_path = join(
      repo_root,
      'ref',
      'base',
      'obj',
      'rustfs',
      'scripts',
      's3-tests',
      'implemented_tests.txt'
    ),
    e2e_dir = join(
      repo_root,
      'ref',
      'base',
      'obj',
      'rustfs',
      'crates',
      'e2e_test',
      'src'
    )

  if (!existsSync(list_path))
    throw new Error(`missing upstream manifest list: ${list_path}`)
  if (!existsSync(e2e_dir))
    throw new Error(`missing upstream e2e_test directory: ${e2e_dir}`)

  const parsed = parseImplementedTests(readFileSync(list_path, 'utf8')),
    implemented_entry_li = parsed.unique_li.map(classifyImplementedTest),
    e2e_raw_li = enumerateE2eTests(e2e_dir),
    e2e_entry_li = e2e_raw_li.map((item) => classifyE2eTest(item.file, item.name))

  const unclassified_li = [
    ...implemented_entry_li.filter(
      (e) =>
        (e.status !== 'run' && e.status !== 'blocked') ||
        (e.status === 'run' && !GROUP_LI.includes(e.group)) ||
        (e.status === 'blocked' && !e.reason)
    ),
    ...e2e_entry_li.filter(
      (e) =>
        (e.status !== 'run' && e.status !== 'blocked') ||
        (e.status === 'run' && !GROUP_LI.includes(e.group)) ||
        (e.status === 'blocked' && !e.reason)
    )
  ]
  if (unclassified_li.length > 0) {
    throw new Error(
      `manifest reconciliation left ${unclassified_li.length} unclassified entries`
    )
  }

  return {
    list_path,
    e2e_dir,
    implemented: {
      total_lines: parsed.total_lines,
      duplicate_li: parsed.duplicate_li,
      entry_li: implemented_entry_li,
      summary: summarizeEntries(implemented_entry_li)
    },
    e2e: {
      entry_li: e2e_entry_li,
      summary: summarizeEntries(e2e_entry_li)
    }
  }
}
