#!/usr/bin/env -S bun --no-env-file
// Runs the upstream Umami PostgreSQL query modules against a migrated database.
//
// The suite imports `src/queries/sql/*` and `src/queries/prisma/*` through the
// path aliases in tsconfig.json. It seeds deterministic fixtures, executes every
// analytics query covered by the card, and asserts result shape and values. A
// failure prints the query name and SQLSTATE and ends the process non-zero.

import assert from 'node:assert/strict'
import prisma from '@/lib/prisma'
import { DATA_TYPE, EVENT_TYPE, OPERATORS } from '@/lib/constants'
import { getBreakdown } from '@/queries/sql/breakdown/getBreakdown'
import { getChannelMetrics } from '@/queries/sql/getChannelMetrics'
import { getWebsiteListCharts } from '@/queries/sql/getWebsiteListCharts'
import { getWebsiteStats } from '@/queries/sql/getWebsiteStats'
import { getWeeklyTraffic } from '@/queries/sql/getWeeklyTraffic'
import { getPageviewStats } from '@/queries/sql/pageviews/getPageviewStats'
import { getRetention } from '@/queries/sql/retention/getRetention'
import {
  getFunnel,
  getFunnelBreakdown,
  getFunnelChart,
  getFunnelTimes
} from '@/queries/sql/funnels/getFunnel'
import { getJourney } from '@/queries/sql/journeys/getJourney'
import { getPerformance } from '@/queries/sql/performance/getPerformance'
import { getPerformanceStats } from '@/queries/sql/performance/getPerformanceStats'
import { getEventData } from '@/queries/sql/events/getEventData'
import { getEventDataArraySeries } from '@/queries/sql/events/getEventDataArraySeries'
import { getEventDataById } from '@/queries/sql/events/getEventDataById'
import { getEventDataDateSeries } from '@/queries/sql/events/getEventDataDateSeries'
import { getEventDataEvents } from '@/queries/sql/events/getEventDataEvents'
import { getEventDataFields } from '@/queries/sql/events/getEventDataFields'
import { getEventDataNumericSeries } from '@/queries/sql/events/getEventDataNumericSeries'
import { getEventDataNumericStats } from '@/queries/sql/events/getEventDataNumericStats'
import { getEventDataPivot } from '@/queries/sql/events/getEventDataPivot'
import { getEventDataProperties } from '@/queries/sql/events/getEventDataProperties'
import { getEventDataPropertySeries } from '@/queries/sql/events/getEventDataPropertySeries'
import { getEventDataStats } from '@/queries/sql/events/getEventDataStats'
import { getEventDataUsage } from '@/queries/sql/events/getEventDataUsage'
import { getEventDataValues } from '@/queries/sql/events/getEventDataValues'
import { consumeErrorQuota, saveError } from '@/queries/sql/errors/store'
import {
  getErrorEvent,
  getErrorEvents,
  getErrorIssues,
  getErrorStats,
  getErrorValues
} from '@/queries/sql/errors/query'
import { tryClaimAnonymousSession } from '@/queries/sql/sessions/tryClaimAnonymousSession'
import {
  getWebsite,
  getWebsiteCount,
  getWebsites,
  getUserWebsites
} from '@/queries/prisma/website'
import {
  END_DATE,
  EVENT3_ID,
  EVENT6_ID,
  EVENT8_ID,
  SESSION2_ID,
  SESSION_ID,
  START_DATE,
  USER_ID,
  VISIT1_ID,
  VISIT2_ID,
  WEBSITE2_ID,
  WEBSITE_ID,
  eventId,
  seedRun
} from './seed.js'

const RANGE = { startDate: START_DATE, endDate: END_DATE },
  EVENT_FILTER_PRO_LI = [
    {
      propertyName: 'plan',
      dataType: DATA_TYPE.string,
      operator: OPERATORS.equals,
      value: 'pro'
    }
  ],
  ERROR_START = Date.parse('2026-03-01T00:00:00Z'),
  ERROR_END = Date.parse('2026-03-31T23:59:59Z'),
  FUNNEL_STEP_LI = [
    { type: 'path', value: '/home' },
    { type: 'event', value: 'signup' },
    { type: 'path', value: '/pricing' }
  ],
  FUNNEL_FILTER_STEP_LI = [
    { type: 'path', value: '/home' },
    {
      type: 'event',
      value: 'signup',
      filters: [{ property: 'plan', operator: 'eq', value: 'pro' }]
    },
    { type: 'path', value: '/pricing' }
  ]

const num = (value) => Number(value),
  close = (actual, want, label) =>
    assert.ok(
      Math.abs(num(actual) - want) <= 1e-9,
      `${label}: ${actual} != ${want}`
    ),
  mapBy = (row_li, key_of) => new Map(row_li.map((row) => [key_of(row), row])),
  statVerify = (row_li, pair_li) => {
    for (const [key, value] of pair_li)
      assert.equal(num(row_li[key]), value, key)
  },
  sqlStateOf = (error) => {
    const cause = error?.meta?.driverAdapterError?.cause,
      code = cause?.originalCode ?? cause?.code ?? error?.errno ?? error?.code
    return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : ''
  },
  errorText = (error) => {
    const cause = error?.meta?.driverAdapterError?.cause
    return cause?.originalMessage ?? error?.message ?? String(error)
  },
  check_li = [],
  check = (name, run, verify) => check_li.push([name, run, verify]),
  asyncReject = async (run) => {
    try {
      await run()
    } catch (error) {
      return error
    }
    throw new Error('expected the query to reject')
  }

const client = prisma.client,
  scope = { websiteId: WEBSITE_ID, resetAt: null },
  error_query = {
    startAt: ERROR_START,
    endAt: ERROR_END,
    page: 1,
    pageSize: 10
  }

// --- fixtures -------------------------------------------------------------

for (const model of [
  'errorRateLimit',
  'errorEvent',
  'errorIssue',
  'eventData',
  'websiteEvent',
  'sessionData',
  'sessionLink',
  'session',
  'sessionReplay',
  'website',
  'user'
])
  await client[model].deleteMany({})
await seedRun(client)

// --- website and list queries --------------------------------------------

check(
  'getWebsiteStats',
  () => getWebsiteStats(WEBSITE_ID, RANGE),
  (row_li) =>
    statVerify(row_li, [
      ['pageviews', 6],
      ['visitors', 3],
      ['visits', 5],
      ['bounces', 2],
      ['totaltime', 2100]
    ])
)

check(
  'getWebsiteStats path filter',
  () => getWebsiteStats(WEBSITE_ID, { ...RANGE, path: '/home' }),
  (row_li) =>
    statVerify(row_li, [
      ['pageviews', 4],
      ['visitors', 3],
      ['visits', 4],
      ['bounces', 2],
      ['totaltime', 900]
    ])
)

check(
  'getWebsiteStats excludeBounce',
  () => getWebsiteStats(WEBSITE_ID, { ...RANGE, excludeBounce: true }),
  (row_li) =>
    statVerify(row_li, [
      ['pageviews', 4],
      ['visitors', 3],
      ['visits', 3],
      ['bounces', 0],
      ['totaltime', 2100]
    ])
)

const pageviewBucket = (row_li) => {
  const map = mapBy(row_li, (row) => row.x)
  return [map, [...map.values()].reduce((sum, row) => sum + num(row.y), 0)]
}

check(
  'getPageviewStats day UTC',
  () => getPageviewStats(WEBSITE_ID, { ...RANGE, unit: 'day', timezone: 'utc' }),
  (row_li) => {
    const [map, total] = pageviewBucket(row_li)
    assert.equal(map.size, 5)
    assert.equal(total, 6)
    assert.equal(num(map.get('2026-03-01T00:00:00Z')?.y), 2)
    assert.equal(num(map.get('2026-03-03T00:00:00Z')?.y), 1)
    assert.equal(num(map.get('2026-03-11T00:00:00Z')?.y), 1)
  }
)

check(
  'getPageviewStats hour UTC',
  () => getPageviewStats(WEBSITE_ID, { ...RANGE, unit: 'hour', timezone: 'utc' }),
  (row_li) => {
    const [map, total] = pageviewBucket(row_li)
    assert.equal(map.size, 5)
    assert.equal(total, 6)
    assert.equal(num(map.get('2026-03-01T10:00:00Z')?.y), 2)
    assert.equal(num(map.get('2026-03-03T23:00:00Z')?.y), 1)
  }
)

check(
  'getPageviewStats minute Asia/Shanghai',
  () =>
    getPageviewStats(WEBSITE_ID, {
      ...RANGE,
      unit: 'minute',
      timezone: 'Asia/Shanghai'
    }),
  (row_li) => {
    const [map, total] = pageviewBucket(row_li)
    assert.equal(map.size, 6)
    assert.equal(total, 6)
    assert.equal(num(map.get('2026-03-04T07:30:00Z')?.y), 1)
    assert.equal(num(map.get('2026-03-04T19:00:00Z')?.y), 1)
  }
)

check(
  'getPageviewStats day Asia/Shanghai',
  () =>
    getPageviewStats(WEBSITE_ID, {
      ...RANGE,
      unit: 'day',
      timezone: 'Asia/Shanghai'
    }),
  (row_li) => {
    const [map, total] = pageviewBucket(row_li)
    assert.equal(map.size, 4)
    assert.equal(total, 6)
    assert.equal(num(map.get('2026-03-04T00:00:00Z')?.y), 2)
    assert.equal(map.has('2026-03-03T00:00:00Z'), false)
  }
)

check(
  'getPageviewStats month UTC',
  () => getPageviewStats(WEBSITE_ID, { ...RANGE, unit: 'month', timezone: 'utc' }),
  (row_li) => {
    assert.equal(row_li.length, 1)
    assert.equal(row_li[0].x, '2026-03-01T00:00:00Z')
    assert.equal(num(row_li[0].y), 6)
  }
)

check(
  'getPageviewStats year UTC',
  () => getPageviewStats(WEBSITE_ID, { ...RANGE, unit: 'year', timezone: 'utc' }),
  (row_li) => {
    assert.equal(row_li.length, 1)
    assert.equal(row_li[0].x, '2026-01-01T00:00:00Z')
    assert.equal(num(row_li[0].y), 6)
  }
)

check(
  'getWeeklyTraffic UTC',
  () => getWeeklyTraffic(WEBSITE_ID, { ...RANGE, timezone: 'utc' }),
  (day_li) => {
    assert.equal(day_li.length, 7)
    assert.ok(day_li.every((hour_li) => hour_li.length === 24))
    assert.equal(day_li[0][10], 1)
    assert.equal(day_li[1][9], 1)
    assert.equal(day_li[2][23], 1)
    assert.equal(day_li[3][11], 1)
    assert.equal(day_li[3][8], 1)
    assert.equal(day_li.flat().reduce((sum, value) => sum + value, 0), 5)
  }
)

check(
  'getWeeklyTraffic Asia/Shanghai',
  () => getWeeklyTraffic(WEBSITE_ID, { ...RANGE, timezone: 'Asia/Shanghai' }),
  (day_li) => {
    assert.equal(day_li[0][18], 1)
    assert.equal(day_li[1][17], 1)
    assert.equal(day_li[3][7], 1)
    assert.equal(day_li[3][16], 1)
    assert.equal(day_li[3][19], 1)
    assert.equal(day_li.flat().reduce((sum, value) => sum + value, 0), 5)
  }
)

check(
  'getWebsiteListCharts',
  () =>
    getWebsiteListCharts([WEBSITE_ID, WEBSITE2_ID], {
      ...RANGE,
      timezone: 'Asia/Shanghai'
    }),
  (chart_of) => {
    const first = chart_of[WEBSITE_ID],
      second = chart_of[WEBSITE2_ID]
    assert.equal(first.values.length, 63)
    assert.equal(first.total, 3)
    assert.equal(
      first.values.reduce((sum, value) => sum + value, 0),
      5
    )
    assert.equal(first.values[1], 1)
    assert.equal(first.values[3], 1)
    assert.equal(first.values[6], 1)
    assert.equal(first.values[7], 1)
    assert.equal(first.values[21], 1)
    assert.equal(second.values[1], 1)
    assert.equal(second.total, 1)
  }
)

check(
  'getWebsiteListCharts UTC',
  () =>
    getWebsiteListCharts([WEBSITE_ID, WEBSITE2_ID], {
      ...RANGE,
      timezone: 'UTC'
    }),
  (chart_of) => {
    const first = chart_of[WEBSITE_ID],
      second = chart_of[WEBSITE2_ID]
    assert.equal(first.values.length, 62)
    assert.equal(first.total, 3)
    for (const index of [0, 2, 5, 6, 20])
      assert.equal(first.values[index], 1, `W1 bucket ${index}`)
    assert.equal(
      first.values.reduce((sum, value) => sum + value, 0),
      5
    )
    assert.equal(second.values[0], 0)
    assert.equal(second.values[1], 1)
    assert.equal(second.total, 1)
  }
)

check(
  'getWebsiteListCharts custom event type',
  () =>
    getWebsiteListCharts([WEBSITE_ID], {
      ...RANGE,
      timezone: 'Asia/Shanghai',
      eventType: EVENT_TYPE.customEvent
    }),
  (chart_of) => {
    const chart = chart_of[WEBSITE_ID]
    assert.equal(chart.total, 3)
    assert.equal(chart.values[1], 1)
    assert.equal(chart.values[3], 1)
    assert.equal(chart.values[6], 1)
    assert.equal(
      chart.values.reduce((sum, value) => sum + value, 0),
      3
    )
  }
)

check(
  'getChannelMetrics',
  () => getChannelMetrics(WEBSITE_ID, RANGE),
  (row_li) => {
    const map = mapBy(row_li, (row) => row.x)
    assert.equal(row_li.length, 4)
    assert.equal(num(map.get('direct')?.y), 2)
    assert.equal(num(map.get('organicSearch')?.y), 1)
    assert.equal(num(map.get('referral')?.y), 1)
    assert.equal(num(map.get('paidAds')?.y), 1)
  }
)

// --- retention, funnels and journeys -------------------------------------

check(
  'getRetention Asia/Shanghai',
  () =>
    getRetention(
      WEBSITE_ID,
      { startDate: START_DATE, endDate: END_DATE, timezone: 'Asia/Shanghai' },
      RANGE
    ),
  (row_li) => {
    const map = mapBy(row_li, (row) => `${row.date}|${row.day}`)
    assert.equal(row_li.length, 5)
    assert.equal(num(map.get('2026-03-01T00:00:00Z|0')?.visitors), 1)
    assert.equal(num(map.get('2026-03-01T00:00:00Z|10')?.returnVisitors), 1)
    assert.equal(num(map.get('2026-03-01T00:00:00Z|10')?.percentage), 100)
    assert.equal(num(map.get('2026-03-02T00:00:00Z|2')?.percentage), 100)
    assert.ok(map.has('2026-03-04T00:00:00Z|0'))
    assert.equal(map.has('2026-03-03T00:00:00Z|0'), false)
  }
)

check(
  'getFunnel',
  () =>
    getFunnel(
      WEBSITE_ID,
      { startDate: START_DATE, endDate: END_DATE, window: 60, steps: FUNNEL_STEP_LI },
      RANGE
    ),
  (row_li) => {
    assert.deepEqual(
      row_li.map((row) => row.visitors),
      [3, 2, 1]
    )
    assert.deepEqual(
      row_li.map((row) => row.previous),
      [0, 3, 2]
    )
    assert.deepEqual(
      row_li.map((row) => row.dropped),
      [0, 1, 1]
    )
    close(row_li[0].remaining, 1, 'remaining step 1')
    close(row_li[1].remaining, 2 / 3, 'remaining step 2')
    close(row_li[2].remaining, 1 / 3, 'remaining step 3')
  }
)

check(
  'getFunnel strict',
  () =>
    getFunnel(
      WEBSITE_ID,
      {
        startDate: START_DATE,
        endDate: END_DATE,
        window: 60,
        steps: FUNNEL_STEP_LI,
        strict: true
      },
      RANGE
    ),
  (row_li) =>
    assert.deepEqual(
      row_li.map((row) => row.visitors),
      [3, 2, 1]
    )
)

check(
  'getFunnel event property filter',
  () =>
    getFunnel(
      WEBSITE_ID,
      {
        startDate: START_DATE,
        endDate: END_DATE,
        window: 60,
        steps: FUNNEL_FILTER_STEP_LI
      },
      RANGE
    ),
  (row_li) =>
    assert.deepEqual(
      row_li.map((row) => row.visitors),
      [3, 1, 1]
    )
)

check(
  'getFunnelChart',
  () =>
    getFunnelChart(
      WEBSITE_ID,
      {
        startDate: START_DATE,
        endDate: END_DATE,
        window: 60,
        steps: FUNNEL_STEP_LI,
        unit: 'day',
        timezone: 'utc'
      },
      RANGE
    ),
  (row_li) =>
    assert.deepEqual(row_li, [
      { t: '2026-03-01T00:00:00Z', entered: 1, converted: 1 },
      { t: '2026-03-02T00:00:00Z', entered: 1, converted: 0 },
      { t: '2026-03-03T00:00:00Z', entered: 1, converted: 0 }
    ])
)

check(
  'getFunnelTimes',
  () =>
    getFunnelTimes(
      WEBSITE_ID,
      { startDate: START_DATE, endDate: END_DATE, window: 60, steps: FUNNEL_STEP_LI },
      RANGE
    ),
  (row_li) => assert.deepEqual(row_li, { total: 1200, steps: [null, 300, 600] })
)

check(
  'getFunnelBreakdown',
  () =>
    getFunnelBreakdown(
      WEBSITE_ID,
      {
        startDate: START_DATE,
        endDate: END_DATE,
        window: 60,
        steps: FUNNEL_STEP_LI,
        field: 'country'
      },
      RANGE
    ),
  (row_li) => {
    const map = mapBy(row_li, (row) => row.name)
    assert.deepEqual(map.get('DE')?.visitors, [1, 1, 0])
    assert.deepEqual(map.get('JP')?.visitors, [1, 0, 0])
    assert.deepEqual(map.get('US')?.visitors, [1, 1, 1])
  }
)

check(
  'getJourney',
  () =>
    getJourney(
      WEBSITE_ID,
      { startDate: START_DATE, endDate: END_DATE, steps: 3 },
      RANGE
    ),
  (row_li) => {
    const map = mapBy(row_li, (row) => row.items.filter(Boolean).join('>'))
    assert.equal(row_li.length, 5)
    assert.equal(map.get('/home>signup>/pricing')?.count, 1)
    assert.equal(map.get('/home>signup')?.count, 1)
    assert.equal(map.get('/home>purchase>/home')?.count, 1)
    assert.equal(map.get('/docs')?.count, 1)
    assert.equal(map.get('/home')?.count, 1)
  }
)

check(
  'getJourney startStep',
  () =>
    getJourney(
      WEBSITE_ID,
      { startDate: START_DATE, endDate: END_DATE, steps: 2, startStep: '/home' },
      RANGE
    ),
  (row_li) => {
    assert.ok(row_li.length > 0)
    assert.ok(row_li.every((row) => row.items[0] === '/home'))
    assert.equal(
      row_li.reduce((sum, row) => sum + row.count, 0),
      4
    )
  }
)

// --- performance and breakdown ------------------------------------------

check(
  'getPerformanceStats',
  () =>
    getPerformanceStats(
      WEBSITE_ID,
      {
        startDate: START_DATE,
        endDate: END_DATE,
        unit: 'day',
        timezone: 'utc',
        metric: 'lcp'
      },
      RANGE
    ),
  (summary) => {
    assert.equal(summary.count, 2)
    close(summary.lcp.p50, 3300, 'lcp p50')
    close(summary.lcp.p75, 3700, 'lcp p75')
    close(summary.lcp.p95, 4020, 'lcp p95')
    close(summary.inp.p50, 275, 'inp p50')
    close(summary.cls.p50, 0.175, 'cls p50')
    close(summary.fcp.p50, 1500, 'fcp p50')
    close(summary.ttfb.p50, 400, 'ttfb p50')
  }
)

check(
  'getPerformance',
  () =>
    getPerformance(
      WEBSITE_ID,
      {
        startDate: START_DATE,
        endDate: END_DATE,
        unit: 'day',
        timezone: 'utc',
        metric: 'lcp'
      },
      RANGE
    ),
  (result) => {
    assert.equal(result.chart.length, 2)
    assert.equal(result.chart[0].t, '2026-03-01T00:00:00Z')
    assert.equal(num(result.chart[0].p50), 2500)
    assert.equal(result.chart[1].t, '2026-03-03T00:00:00Z')
    assert.equal(num(result.chart[1].p50), 4100)
    assert.equal(result.summary.count, 2)
  }
)

check(
  'getBreakdown path country',
  () =>
    getBreakdown(
      WEBSITE_ID,
      { startDate: START_DATE, endDate: END_DATE, fields: ['path', 'country'] },
      RANGE
    ),
  (row_li) => {
    const map = mapBy(row_li, (row) => `${row.path}|${row.country}`)
    assert.equal(row_li.length, 5)
    const homeDe = map.get('/home|DE')
    assert.equal(num(homeDe?.views), 2)
    assert.equal(num(homeDe?.visitors), 1)
    assert.equal(num(homeDe?.visits), 2)
    assert.equal(num(homeDe?.bounces), 1)
    assert.equal(num(homeDe?.totaltime), 300)
    const pricingUs = map.get('/pricing|US')
    assert.equal(num(pricingUs?.views), 1)
    assert.equal(num(pricingUs?.bounces), 0)
    assert.equal(num(pricingUs?.totaltime), 600)
  }
)

check(
  'getBreakdown path only',
  () =>
    getBreakdown(
      WEBSITE_ID,
      { startDate: START_DATE, endDate: END_DATE, fields: ['path'] },
      RANGE
    ),
  (row_li) => {
    const map = mapBy(row_li, (row) => row.path)
    const home = map.get('/home')
    assert.equal(num(home?.views), 4)
    assert.equal(num(home?.visitors), 3)
    assert.equal(num(home?.visits), 4)
    assert.equal(num(home?.bounces), 2)
    assert.equal(num(home?.totaltime), 900)
  }
)

// --- event data -----------------------------------------------------------

check(
  'getEventData',
  () => getEventData(WEBSITE_ID, { ...RANGE, page: 1, pageSize: 10 }),
  (result) => {
    assert.equal(num(result.count), 3)
    assert.equal(result.page, 1)
    assert.equal(result.pageSize, 10)
    assert.equal(result.data.length, 9)
    assert.ok(
      result.data.some(
        (row) => row.eventId === EVENT3_ID && row.dataKey === 'plan'
      )
    )
  }
)

check(
  'getEventData paged',
  () => getEventData(WEBSITE_ID, { ...RANGE, page: 1, pageSize: 2 }),
  (result) => {
    assert.equal(num(result.count), 3)
    assert.equal(result.data.length, 4)
    assert.ok(
      result.data.every(
        (row) => row.eventId === EVENT8_ID || row.eventId === EVENT6_ID
      )
    )
  }
)

check(
  'getEventDataById',
  () => getEventDataById(WEBSITE_ID, EVENT3_ID),
  (row_li) => {
    assert.equal(row_li.length, 5)
    assert.deepEqual(
      new Set(row_li.map((row) => row.dataKey)),
      new Set(['plan', 'price', 'trial', 'started', 'tags'])
    )
    assert.ok(row_li.every((row) => row.eventId === EVENT3_ID))
  }
)

check(
  'getEventDataStats',
  () => getEventDataStats(WEBSITE_ID, RANGE),
  (stat) => {
    assert.equal(num(stat.events), 3)
    assert.equal(num(stat.properties), 5)
    assert.equal(num(stat.records), 9)
  }
)

check(
  'getEventDataFields signup',
  () => getEventDataFields(WEBSITE_ID, 'signup', RANGE),
  (row_li) => {
    const map = mapBy(row_li, (row) => row.propertyName)
    assert.equal(row_li.length, 5)
    assert.equal(num(map.get('plan')?.total), 2)
    assert.equal(num(map.get('price')?.total), 2)
    assert.equal(map.get('started')?.dataType, DATA_TYPE.date)
    assert.equal(map.get('tags')?.dataType, DATA_TYPE.array)
  }
)

check(
  'getEventDataFields all events',
  () => getEventDataFields(WEBSITE_ID, undefined, RANGE),
  (row_li) => {
    const map = mapBy(row_li, (row) => row.propertyName)
    assert.equal(row_li.length, 5)
    assert.equal(num(map.get('plan')?.total), 3)
    assert.equal(num(map.get('price')?.total), 3)
  }
)

check(
  'getEventDataEvents',
  () => getEventDataEvents(WEBSITE_ID, RANGE),
  (row_li) => {
    const map = mapBy(row_li, (row) => `${row.eventName}|${row.propertyName}`)
    assert.equal(row_li.length, 7)
    assert.equal(num(map.get('signup|plan')?.total), 2)
    assert.equal(num(map.get('purchase|price')?.total), 1)
  }
)

check(
  'getEventDataEvents event filter',
  () => getEventDataEvents(WEBSITE_ID, { ...RANGE, event: 'signup' }),
  (row_li) => {
    assert.equal(row_li.length, 7)
    assert.ok(row_li.every((row) => row.eventName === 'signup'))
  }
)

check(
  'getEventDataProperties',
  () => getEventDataProperties(WEBSITE_ID, RANGE),
  (row_li) => assert.equal(row_li.length, 7)
)

const valueMap = (row_li) => mapBy(row_li, (row) => row.value)

check(
  'getEventDataValues string',
  () => getEventDataValues(WEBSITE_ID, 'signup', { ...RANGE, propertyName: 'plan' }),
  (row_li) => {
    const map = valueMap(row_li)
    assert.equal(row_li.length, 2)
    assert.equal(num(map.get('pro')?.total), 1)
    assert.equal(num(map.get('basic')?.total), 1)
    assert.equal(num(map.get('pro')?.grandTotal), 2)
  }
)

check(
  'getEventDataValues number',
  () =>
    getEventDataValues(WEBSITE_ID, 'signup', {
      ...RANGE,
      propertyName: 'price',
      dataType: DATA_TYPE.number
    }),
  (row_li) => {
    const map = valueMap(row_li)
    assert.equal(row_li.length, 2)
    assert.equal(num(map.get('99.5000')?.total), 1)
    assert.equal(num(map.get('49.5000')?.total), 1)
    assert.equal(num(map.get('99.5000')?.grandTotal), 2)
  }
)

check(
  'getEventDataValues boolean',
  () =>
    getEventDataValues(WEBSITE_ID, 'signup', {
      ...RANGE,
      propertyName: 'trial',
      dataType: DATA_TYPE.boolean
    }),
  (row_li) => {
    assert.equal(row_li.length, 1)
    assert.equal(row_li[0].value, 'true')
    assert.equal(num(row_li[0].total), 1)
    assert.equal(num(row_li[0].grandTotal), 1)
  }
)

check(
  'getEventDataValues date',
  () =>
    getEventDataValues(WEBSITE_ID, 'signup', {
      ...RANGE,
      propertyName: 'started',
      dataType: DATA_TYPE.date
    }),
  (row_li) => {
    assert.equal(row_li.length, 1)
    assert.equal(row_li[0].value, '2026-03-01T10:00:00Z')
    assert.equal(num(row_li[0].total), 1)
  }
)

check(
  'getEventDataValues array',
  () =>
    getEventDataValues(WEBSITE_ID, 'signup', {
      ...RANGE,
      propertyName: 'tags',
      dataType: DATA_TYPE.array
    }),
  (row_li) => {
    const map = valueMap(row_li)
    assert.equal(row_li.length, 2)
    assert.equal(num(map.get('alpha')?.total), 1)
    assert.equal(num(map.get('beta')?.total), 1)
    assert.equal(num(map.get('alpha')?.grandTotal), 2)
  }
)

check(
  'getEventDataValues all events',
  () =>
    getEventDataValues(WEBSITE_ID, undefined, {
      ...RANGE,
      propertyName: 'plan'
    }),
  (row_li) => {
    const map = valueMap(row_li)
    assert.equal(row_li.length, 2)
    assert.equal(num(map.get('pro')?.total), 2)
    assert.equal(num(map.get('basic')?.total), 1)
    assert.equal(num(map.get('pro')?.grandTotal), 3)
  }
)

check(
  'getEventDataArraySeries',
  () => getEventDataArraySeries(WEBSITE_ID, 'signup', 'tags', RANGE),
  (row_li) => {
    const map = mapBy(row_li, (row) => row.x)
    assert.equal(row_li.length, 2)
    assert.equal(map.get('alpha')?.t, '2026-03-01T00:00:00Z')
    assert.equal(num(map.get('alpha')?.y), 1)
    assert.equal(num(map.get('beta')?.y), 1)
  }
)

check(
  'getEventDataDateSeries',
  () => getEventDataDateSeries(WEBSITE_ID, 'signup', 'started', RANGE),
  (row_li) => {
    assert.equal(row_li.length, 1)
    assert.equal(row_li[0].t, '2026-03-01T10:00:00Z')
    assert.equal(num(row_li[0].y), 1)
  }
)

check(
  'getEventDataNumericSeries sum',
  () => getEventDataNumericSeries(WEBSITE_ID, 'signup', 'price', 'sum', RANGE),
  (row_li) => {
    assert.equal(row_li.length, 1)
    assert.equal(row_li[0].t, '2026-03-01T00:00:00Z')
    close(row_li[0].y, 149, 'price sum')
  }
)

check(
  'getEventDataNumericSeries avg',
  () => getEventDataNumericSeries(WEBSITE_ID, 'signup', 'price', 'avg', RANGE),
  (row_li) => close(row_li[0].y, 74.5, 'price avg')
)

check(
  'getEventDataNumericSeries count',
  () =>
    getEventDataNumericSeries(WEBSITE_ID, 'signup', 'price', 'count', RANGE),
  (row_li) => close(row_li[0].y, 2, 'price count')
)

check(
  'getEventDataNumericSeries property filter',
  () =>
    getEventDataNumericSeries(
      WEBSITE_ID,
      'signup',
      'price',
      'sum',
      RANGE,
      EVENT_FILTER_PRO_LI
    ),
  (row_li) => {
    assert.equal(row_li.length, 1)
    close(row_li[0].y, 99.5, 'filtered price sum')
  }
)

check(
  'getEventDataNumericStats',
  () => getEventDataNumericStats(WEBSITE_ID, 'signup', 'price', RANGE),
  (stat) => {
    close(stat.total, 149, 'numeric total')
    close(stat.average, 74.5, 'numeric average')
    close(stat.median, 74.5, 'numeric median')
    close(stat.max, 99.5, 'numeric max')
    close(stat.min, 49.5, 'numeric min')
  }
)

check(
  'getEventDataPropertySeries',
  () => getEventDataPropertySeries(WEBSITE_ID, 'signup', 'plan', RANGE),
  (row_li) => {
    const map = mapBy(row_li, (row) => row.x)
    assert.equal(row_li.length, 2)
    assert.equal(map.get('pro')?.t, '2026-03-01T00:00:00Z')
    assert.equal(num(map.get('pro')?.y), 1)
    assert.equal(num(map.get('basic')?.y), 1)
  }
)

check(
  'getEventDataPivot',
  () =>
    getEventDataPivot(WEBSITE_ID, 'signup', {
      ...RANGE,
      page: 1,
      pageSize: 10
    }),
  (result) => {
    assert.equal(num(result.count), 2)
    assert.equal(result.data.length, 2)
    const map = mapBy(result.data, (row) => row.eventId)
    assert.deepEqual(map.get(EVENT3_ID)?.propertyKeys, [
      'plan',
      'price',
      'started',
      'tags',
      'trial'
    ])
    assert.deepEqual(map.get(EVENT6_ID)?.propertyKeys, ['plan', 'price'])
    assert.equal(num(map.get(EVENT6_ID)?.propertyValues[1]), 49.5)
  }
)

check(
  'getEventDataUsage relational path is unsupported',
  () =>
    asyncReject(() =>
      getEventDataUsage([WEBSITE_ID], RANGE)
    ),
  (error) => assert.equal(error.message, 'Not implemented.')
)

// --- Prisma query modules -------------------------------------------------

check(
  'getWebsite',
  () => getWebsite(WEBSITE_ID),
  (website) => {
    assert.equal(website.id, WEBSITE_ID)
    assert.equal(website.name, 'Umami E2E')
    assert.equal(website.userId, USER_ID)
    assert.equal(website.shareId, null)
  }
)

check(
  'getWebsite missing',
  () => getWebsite('99999999-9999-4999-8999-999999999999'),
  (website) => assert.equal(website, null)
)

check(
  'getWebsiteCount',
  () => getWebsiteCount(USER_ID),
  (count) => assert.equal(count, 1)
)

check(
  'getUserWebsites',
  () => getUserWebsites(USER_ID, { page: 1, pageSize: 10 }),
  (result) => {
    assert.equal(num(result.count), 1)
    assert.equal(result.data.length, 1)
    assert.equal(result.data[0].user?.username, 'e2e')
  }
)

check(
  'getWebsites',
  () =>
    getWebsites({}, { page: 1, pageSize: 10, orderBy: 'name', sortDescending: false }),
  (result) => {
    assert.equal(num(result.count), 2)
    assert.deepEqual(
      result.data.map((website) => website.name),
      ['Second Site', 'Umami E2E']
    )
  }
)

// --- session claim ----------------------------------------------------------

check(
  'tryClaimAnonymousSession first claim',
  () =>
    tryClaimAnonymousSession({
      websiteId: WEBSITE_ID,
      sessionId: SESSION_ID,
      distinctId: 'anon-1',
      createdAt: new Date('2026-03-05T00:00:00Z')
    }),
  (claimed) => assert.equal(claimed, true)
)

check(
  'tryClaimAnonymousSession conflict',
  () =>
    tryClaimAnonymousSession({
      websiteId: WEBSITE_ID,
      sessionId: SESSION_ID,
      distinctId: 'anon-2',
      createdAt: new Date('2026-03-05T00:01:00Z')
    }),
  (claimed) => assert.equal(claimed, false)
)

check(
  'tryClaimAnonymousSession repeat claim',
  () =>
    tryClaimAnonymousSession({
      websiteId: WEBSITE_ID,
      sessionId: SESSION_ID,
      distinctId: 'anon-1',
      createdAt: new Date('2026-03-05T00:02:00Z')
    }),
  async (claimed) => {
    assert.equal(claimed, true)
    const row_li = await client.sessionLink.findMany({
      where: { websiteId: WEBSITE_ID, sessionId: SESSION_ID }
    })
    assert.equal(row_li.length, 1)
    assert.equal(row_li[0].distinctId, 'anon-1')
  }
)

// --- error tracking ---------------------------------------------------------

const errorPayload = (eventIdValue, message, timestamp, override = {}) => ({
    version: 1,
    website: WEBSITE_ID,
    eventId: eventIdValue,
    timestamp,
    name: 'TypeError',
    message,
    stack:
      'TypeError: ' +
      message +
      '\n    at run (/app/src/page.ts:10:5)\n    at main (/app/src/main.ts:3:1)',
    handled: false,
    url: 'https://example.com/pricing?token=abc',
    release: 'v1.0.0',
    environment: 'production',
    tags: { route: '/pricing' },
    ...override
  }),
  errorContext = (sessionId, visitId) => ({
    sessionId,
    visitId,
    browser: 'Chrome',
    os: 'Mac OS',
    device: 'desktop'
  })

check(
  'consumeErrorQuota',
  () => consumeErrorQuota(WEBSITE_ID),
  (allowed) => assert.equal(allowed, true)
)

const saveErrorCheck = (name, payload, context) =>
  check(
    name,
    () => saveError(payload, context),
    (result) => {
      assert.ok(result.issueId)
      assert.equal(result.eventId, payload.eventId)
    }
  )

saveErrorCheck(
  'saveError first occurrence',
  errorPayload(eventId(701), 'boom at 42', Date.parse('2026-03-05T10:00:00Z')),
  errorContext(SESSION_ID, VISIT1_ID)
)
saveErrorCheck(
  'saveError second occurrence',
  errorPayload(eventId(702), 'boom at 42', Date.parse('2026-03-05T11:00:00Z')),
  errorContext(SESSION2_ID, VISIT2_ID)
)
saveErrorCheck(
  'saveError distinct issue',
  errorPayload(eventId(703), 'other failure', Date.parse('2026-03-06T12:00:00Z'), {
    name: 'RangeError',
    url: 'https://example.com/docs',
    release: 'v2.0.0',
    tags: { route: '/docs' }
  }),
  errorContext(SESSION_ID, VISIT1_ID)
)

const issueOfTypeError = async () => {
  const issue_page = await getErrorIssues(scope, error_query)
  return issue_page.data.find((issue) => issue.title === 'TypeError: boom at 42')
}

check(
  'getErrorIssues',
  async () => {
    const issue_page = await getErrorIssues(scope, error_query)
    return { issue_page, issue: issue_page.data.find((item) => item.title === 'TypeError: boom at 42') }
  },
  ({ issue_page, issue }) => {
    assert.equal(issue_page.count, 2)
    assert.equal(num(issue?.occurrences), 2)
    assert.equal(num(issue?.visits), 2)
  }
)

check(
  'getErrorIssues status search',
  () =>
    getErrorIssues(scope, {
      ...error_query,
      status: 'unresolved',
      search: 'boom'
    }),
  (issue_page) => {
    assert.equal(issue_page.count, 1)
    assert.equal(issue_page.data[0].title, 'TypeError: boom at 42')
  }
)

check(
  'getErrorStats',
  () => getErrorStats(scope, error_query),
  (stat) => {
    assert.equal(num(stat.occurrences), 3)
    assert.equal(num(stat.visits), 2)
    assert.equal(num(stat.issues), 2)
    assert.deepEqual(stat.series, [
      { date: '2026-03-05', occurrences: 2 },
      { date: '2026-03-06', occurrences: 1 }
    ])
  }
)

check(
  'getErrorStats issue scope',
  async () => {
    const issue = await issueOfTypeError()
    return getErrorStats(scope, error_query, issue.id)
  },
  (stat) => {
    assert.equal(num(stat.occurrences), 2)
    assert.equal(num(stat.visits), 2)
    assert.equal(num(stat.issues), 1)
    assert.deepEqual(stat.series, [
      { date: '2026-03-05', occurrences: 2 }
    ])
  }
)

const errorValueMap = async (query) => {
  const row_li = await getErrorValues(scope, query)
  return mapBy(row_li, (row) => row.value)
}

check(
  'getErrorValues release',
  () => errorValueMap({ ...error_query, type: 'release' }),
  (map) => {
    assert.equal(num(map.get('v1.0.0')?.count), 2)
    assert.equal(num(map.get('v2.0.0')?.count), 1)
  }
)

check(
  'getErrorValues environment',
  () => errorValueMap({ ...error_query, type: 'environment' }),
  (map) => {
    assert.equal(map.size, 1)
    assert.equal(num(map.get('production')?.count), 3)
  }
)

check(
  'getErrorValues browser search',
  () => errorValueMap({ ...error_query, type: 'browser', value: 'chr' }),
  (map) => {
    assert.equal(map.size, 1)
    assert.equal(num(map.get('Chrome')?.count), 3)
  }
)

check(
  'getErrorValues urlPath',
  () => errorValueMap({ ...error_query, type: 'urlPath' }),
  (map) => {
    assert.equal(num(map.get('/pricing')?.count), 2)
    assert.equal(num(map.get('/docs')?.count), 1)
  }
)

check(
  'getErrorEvents',
  async () => {
    const issue = await issueOfTypeError()
    return getErrorEvents(scope, issue.id, error_query)
  },
  (result) => {
    assert.equal(num(result.count), 2)
    assert.equal(result.data.length, 2)
    assert.deepEqual(
      result.data.map((row) => row.id),
      [eventId(702), eventId(701)]
    )
  }
)

check(
  'getErrorEvent',
  async () => {
    const issue = await issueOfTypeError()
    return getErrorEvent(scope, issue.id, eventId(702))
  },
  (event) => {
    assert.equal(event.id, eventId(702))
    assert.equal(event.frames.length, 2)
    assert.equal(event.frames[0].filename, '/app/src/page.ts')
    assert.equal(event.tags.route, '/pricing')
    assert.equal(event.replayId, VISIT2_ID)
  }
)

check(
  'getErrorEvent missing',
  async () => {
    const issue = await issueOfTypeError()
    return getErrorEvent(scope, issue.id, eventId(799))
  },
  (event) => assert.equal(event, null)
)

// --- run ----------------------------------------------------------------------

let failed = 0
try {
  for (const [name, run, verify] of check_li) {
    try {
      const result = await run()
      await verify(result)
      console.log(`PASS ${name}`)
    } catch (error) {
      failed += 1
      const state = sqlStateOf(error)
      console.error(
        `FAIL ${name} SQLSTATE ${state || 'none'}: ${errorText(error).split('\n')[0]}`
      )
    }
  }
} finally {
  await client.$disconnect()
}
console.log(`${check_li.length - failed}/${check_li.length} checks passed`)
process.exit(failed === 0 ? 0 : 1)
