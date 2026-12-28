import { describe, expect, test } from 'bun:test'
import {
  GROUP_LI,
  classifyE2eTest,
  classifyImplementedTest,
  parseImplementedTests,
  reconcileManifest
} from './manifest.js'

describe('implemented_tests.txt parser', () => {
  test('ignores blank lines and comments and flags duplicates', () => {
    const parsed = parseImplementedTests(
      '# header\n\ntest_a\ntest_b\n# middle\ntest_a\n'
    )
    expect(parsed.raw_li).toEqual(['test_a', 'test_b', 'test_a'])
    expect(parsed.unique_li).toEqual(['test_a', 'test_b'])
    expect(parsed.duplicate_li).toEqual(['test_a'])
  })

  test('reconciles the full upstream RustFS manifest without silent drops', () => {
    const report = reconcileManifest()
    expect(report.implemented.summary.total).toBe(458)
    expect(report.implemented.duplicate_li).toEqual([])
    expect(report.implemented.summary.run).toBe(381)
    expect(report.implemented.summary.blocked).toBe(77)
    expect(
      report.implemented.summary.run + report.implemented.summary.blocked
    ).toBe(report.implemented.summary.total)

    expect(report.e2e.summary.total).toBeGreaterThan(1000)
    expect(report.e2e.summary.run + report.e2e.summary.blocked).toBe(
      report.e2e.summary.total
    )
    for (const group of GROUP_LI) {
      expect(
        report.implemented.summary.by_group[group]
      ).toBeGreaterThanOrEqual(0)
    }
  })
})

describe('manifest classification rules', () => {
  test('maps protocol tests to canonical groups and proprietary cases to blocked', () => {
    expect(classifyImplementedTest('test_bucket_create_exists')).toMatchObject({
      status: 'run',
      group: 'bucket'
    })
    expect(
      classifyImplementedTest('test_multipart_upload_contents')
    ).toMatchObject({
      status: 'run',
      group: 'multipart'
    })
    expect(
      classifyImplementedTest('test_set_get_del_bucket_policy')
    ).toMatchObject({
      status: 'run',
      group: 'policy'
    })
    expect(
      classifyImplementedTest('test_list_buckets_bad_auth')
    ).toMatchObject({
      status: 'run',
      group: 'auth'
    })
    expect(
      classifyImplementedTest('test_bucket_acl_canned_private_to_private').status
    ).toBe('blocked')
    for (const blockedName of [
      'test_object_checksum_crc64nvme',
      'test_bucket_policy_put_obj_kms_s3',
      'test_bucket_policy_put_obj_s3_kms',
      'test_bucket_policy_put_obj_kms_noenc',
      'test_bucket_policy_put_obj_s3_noenc',
      'test_encryption_sse_c_deny_algo_with_bucket_policy',
      'test_encryption_sse_c_enforced_with_bucket_policy',
      'test_encryption_sse_c_post_object_authenticated_request',
      'test_lifecycle_transition_set_invalid_date',
      'test_lifecycle_expiration_header_head',
      'test_lifecycle_expiration_header_put',
      'test_lifecycle_expiration_header_tags_head',
      'test_lifecycle_expiration_header_and_tags_head',
      'test_non_multipart_get_part',
      'test_non_multipart_sse_c_get_part',
      'test_get_paginated_multipart_object_attributes'
    ]) {
      expect(classifyImplementedTest(blockedName)).toMatchObject({
        name: blockedName,
        status: 'blocked'
      })
    }
    expect(classifyE2eTest('distributed/chaos_test.rs', 'test_x').status).toBe(
      'blocked'
    )
    expect(
      classifyE2eTest('reliant/conditional_writes.rs', 'test_y')
    ).toMatchObject({
      status: 'run',
      group: 'policy'
    })
  })
})
