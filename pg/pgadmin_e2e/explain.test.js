import { describe, expect, test } from 'bun:test'
import {
  explainAnyCheck,
  explainJsonCheck,
  explainTextCheck,
  hasTikvMarker,
  jsonParseLoose
} from './explain.js'

const DAG = {
    Operators: [
      { Operator: 'TableScan', 'Table Name': 'e2e_gui' },
      { Operator: 'Selection', Expression: 'id > 0' }
    ],
    'Region Count': 3,
    'Bucket Count': 1,
    'Buckets Version': 0,
    KeyRanges: [{ TableId: 1, ScopeId: 1, StartKey: '', EndKey: '' }]
  },
  // Real `anydbd` shape: `EXPLAIN (ANALYZE, TIKV, FORMAT JSON)` attaches the
  // DAG to the plan node that runs on TiKV, never to the JSON root.
  TIKV_PLAN = {
    Plan: {
      'Node Type': 'Aggregate',
      'Actual Total Time': 0.42,
      Plans: [
        {
          'Node Type': 'Table Scan',
          'Actual Total Time': 0.21,
          TiKvCoprocessorDAG: DAG,
          Plans: []
        }
      ]
    },
    'Planning Time': 0.1,
    'Execution Time': 0.5
  },
  PLAIN_PLAN = {
    Plan: {
      'Node Type': 'Seq Scan',
      'Actual Total Time': 0.012,
      Plans: [
        { 'Node Type': 'Sort', 'Actual Total Time': 0.004 },
        { 'Node Type': 'Index Scan', 'Actual Total Time': 0.002 }
      ]
    }
  },
  RAW = JSON.stringify([PLAIN_PLAN]),
  TIKV_RAW = JSON.stringify([TIKV_PLAN]),
  POLL_BODY = (raw) =>
    JSON.stringify({
      data: {
        result: [{ columns: [{ name: 'QUERY PLAN' }], rows: [[raw]] }],
        status: 'Success',
        result_index: 0
      }
    })

describe('explainJsonCheck', () => {
  test('accepts the pgAdmin array shape and walks children', () => {
    const result = explainJsonCheck(RAW)
    expect(result.nodeCount).toBe(3)
    expect(result.actualTotalTime).toBe(0.012)
    expect(result.plan['Node Type']).toBe('Seq Scan')
  })

  test('accepts a bare object shape', () => {
    expect(explainJsonCheck(PLAIN_PLAN).nodeCount).toBe(3)
  })

  test('requires Actual Total Time only for ANALYZE', () => {
    const no_time = {
      Plan: { 'Node Type': 'Result', Plans: [{ 'Node Type': 'Result' }] }
    }
    expect(() => explainJsonCheck(no_time)).toThrow('Actual Total Time')
    expect(explainJsonCheck(no_time, false).nodeCount).toBe(2)
  })

  test('rejects null/boolean Actual Total Time', () => {
    for (const value of [null, true, '']) {
      const bad = {
        Plan: { 'Node Type': 'Result', 'Actual Total Time': value }
      }
      expect(() => explainJsonCheck(bad)).toThrow('Actual Total Time')
    }
    expect(
      explainJsonCheck({
        Plan: { 'Node Type': 'Result', 'Actual Total Time': '0.5' }
      }).actualTotalTime
    ).toBe(0.5)
  })

  test('rejects a missing Node Type anywhere in the tree', () => {
    const broken = {
      Plan: {
        'Node Type': 'Seq Scan',
        'Actual Total Time': 0,
        Plans: [{ Plans: [] }]
      }
    }
    expect(() => explainJsonCheck(broken)).toThrow('Node Type')
  })

  test('finds TiKvCoprocessorDAG nested inside the Plan tree', () => {
    const result = explainJsonCheck(TIKV_RAW, true, true)
    expect(result.tikvMarker).toBe(true)
    expect(result.nodeCount).toBe(2)
  })

  test('reports no marker for a native plan without TIKV output', () => {
    expect(explainJsonCheck(RAW, true, true).tikvMarker).toBe(false)
    expect(explainJsonCheck(RAW, true, false).tikvMarker).toBe(false)
  })

  test('accepts a TiKV-marked root without a standard node', () => {
    expect(
      explainJsonCheck({ TIKV: { region: 1 } }, true, true).tikvMarker
    ).toBe(true)
  })

  test('detects the marker case-insensitively in keys and strings', () => {
    expect(hasTikvMarker({ Plan: { Plans: [{ tikvDag: {} }] } })).toBe(true)
    expect(
      hasTikvMarker({ Plan: { Plans: [{ Node: 'TiKvCoprocessorDAG' }] } })
    ).toBe(true)
    expect(hasTikvMarker(PLAIN_PLAN)).toBe(false)
  })

  test('parses JSON embedded in psql noise', () => {
    expect(jsonParseLoose(`NOTICE: hi\n${RAW}\n(1 row)`)).toEqual([PLAIN_PLAN])
  })
})

describe('explainAnyCheck', () => {
  test('unpacks the pgAdmin Query Tool /sqleditor/poll data.result payload', () => {
    const result = explainAnyCheck([POLL_BODY(TIKV_RAW)], true, true)
    expect(result.ok).toBe(true)
    expect(result.tikvMarker).toBe(true)
    expect(result.nodeCount).toBe(2)
  })

  test('unpacks data.result when the cell is an object, not a string', () => {
    const body = JSON.stringify({ data: { result: [TIKV_PLAN] } })
    expect(explainAnyCheck([body], true, true).tikvMarker).toBe(true)
  })

  test('reports a poll payload without a TiKV marker as unmarked', () => {
    const result = explainAnyCheck([POLL_BODY(RAW)], true, true)
    expect(result.ok).toBe(true)
    expect(result.tikvMarker).toBe(false)
  })

  test('finds a plan nested in a pgAdmin explain_plan response', () => {
    const body = JSON.stringify({ data: { explain_plan: RAW } })
    const result = explainAnyCheck([body], true, false)
    expect(result.ok).toBe(true)
    expect(result.nodeCount).toBe(3)
  })

  test('parses a stringified explain_plan', () => {
    const body = JSON.stringify({ explain_plan: TIKV_RAW })
    expect(explainAnyCheck([body], true, true).tikvMarker).toBe(true)
  })

  test('rejects text without a valid plan', () => {
    expect(() =>
      explainAnyCheck(['Plan: Node Type: Actual Total Time'])
    ).toThrow('No valid Explain JSON')
    expect(() =>
      explainAnyCheck([JSON.stringify({ data: { result: [] } })])
    ).toThrow('No valid Explain JSON')
  })
})

describe('explainTextCheck', () => {
  test('accepts plain and escaped key spellings', () => {
    expect(explainTextCheck(RAW)).toBe(true)
    expect(
      explainTextCheck(
        '{"explain_plan":"[{\\"Plan\\":{\\"Node Type\\":\\"Result\\",' +
          '\\"Actual Total Time\\":0.1}}]"}'
      )
    ).toBe(true)
  })

  test('detects the TiKvCoprocessorDAG marker in text output', () => {
    expect(explainTextCheck(JSON.stringify(TIKV_PLAN), true)).toBe(true)
    expect(
      explainTextCheck(
        '{"Plan":{"Node Type":"Table Scan","Actual Total Time":0.1},' +
          '"TiKvCoprocessorDAG":{"Region Count":3}}',
        true
      )
    ).toBe(true)
  })

  test('rejects a body without the required keys', () => {
    expect(() => explainTextCheck('{"Plan":{}}')).toThrow('Node Type')
  })

  test('requires a TiKV marker when asked', () => {
    expect(() => explainTextCheck(RAW, true)).toThrow('TiKvCoprocessorDAG')
  })
})
