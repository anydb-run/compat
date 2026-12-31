// Deterministic fixtures for the Umami PostgreSQL query suite.
//
// The rows cover every aggregation the upstream query modules rely on:
// multiple websites for the list chart, several visits per session for visit
// counters, pageviews, custom events and performance events, event properties
// of all five data types, sessions spanning days for retention, and referrers
// that exercise each channel classifier. All timestamps sit in March 2026 so
// IANA timezone buckets stay stable regardless of the machine clock.

import { DATA_TYPE, EVENT_TYPE } from '@/lib/constants'

export const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  WEBSITE_ID = '11111111-1111-4111-8111-111111111111',
  WEBSITE2_ID = '22222222-2222-4222-8222-222222222222',
  SESSION_ID = '33333333-3333-4333-8333-333333333331',
  SESSION2_ID = '33333333-3333-4333-8333-333333333332',
  SESSION3_ID = '33333333-3333-4333-8333-333333333333',
  SESSION4_ID = '33333333-3333-4333-8333-333333333334',
  VISIT1_ID = '44444444-4444-4444-8444-444444444441',
  VISIT2_ID = '44444444-4444-4444-8444-444444444442',
  VISIT3_ID = '44444444-4444-4444-8444-444444444443',
  VISIT4_ID = '44444444-4444-4444-8444-444444444444',
  VISIT5_ID = '44444444-4444-4444-8444-444444444445',
  VISIT6_ID = '44444444-4444-4444-8444-444444444446',
  START_DATE = new Date('2026-03-01T00:00:00Z'),
  END_DATE = new Date('2026-03-31T23:59:59Z')

export const eventId = (n) => `55555555-5555-4555-8555-${String(500 + n).padStart(12, '0')}`,
  EVENT1_ID = eventId(1),
  EVENT2_ID = eventId(2),
  EVENT3_ID = eventId(3),
  EVENT6_ID = eventId(6),
  EVENT8_ID = eventId(8)

const at = (text) => new Date(text),
  uuid = (n) => `66666666-6666-4666-8666-${String(n).padStart(12, '0')}`,
  pageView = (n, websiteId, sessionId, visitId, createdAt, urlPath, extra) => ({
    id: eventId(n),
    websiteId,
    sessionId,
    visitId,
    createdAt: at(createdAt),
    urlPath,
    eventType: EVENT_TYPE.pageView,
    ...extra
  }),
  customEvent = (n, websiteId, sessionId, visitId, createdAt, eventName, urlPath) => ({
    id: eventId(n),
    websiteId,
    sessionId,
    visitId,
    createdAt: at(createdAt),
    urlPath,
    eventType: EVENT_TYPE.customEvent,
    eventName,
    hostname: 'example.com'
  }),
  performanceEvent = (n, websiteId, sessionId, visitId, createdAt, urlPath, metric_li) => {
    const [lcp, inp, cls, fcp, ttfb] = metric_li
    return {
      id: eventId(n),
      websiteId,
      sessionId,
      visitId,
      createdAt: at(createdAt),
      urlPath,
      eventType: EVENT_TYPE.performance,
      hostname: 'example.com',
      lcp,
      inp,
      cls,
      fcp,
      ttfb
    }
  },
  dataRow = (
    n,
    websiteEventId,
    dataKey,
    dataType,
    stringValue,
    numberValue = null,
    dateValue = null
  ) => ({
    id: uuid(n),
    websiteId: WEBSITE_ID,
    websiteEventId,
    dataKey,
    stringValue,
    numberValue,
    dateValue,
    dataType,
    createdAt: at('2026-03-01T10:10:00Z')
  }),
  userLi = [
    {
      id: USER_ID,
      username: 'e2e',
      password: 'secret',
      role: 'admin',
      createdAt: at('2026-01-01T00:00:00Z')
    }
  ],
  websiteLi = [
    {
      id: WEBSITE_ID,
      name: 'Umami E2E',
      domain: 'example.com',
      userId: USER_ID,
      createdAt: at('2026-01-01T00:00:00Z')
    },
    {
      id: WEBSITE2_ID,
      name: 'Second Site',
      domain: 'second.example',
      createdAt: at('2026-01-02T00:00:00Z')
    }
  ],
  sessionLi = [
    {
      id: SESSION_ID,
      websiteId: WEBSITE_ID,
      browser: 'Chrome',
      os: 'Mac OS',
      device: 'desktop',
      screen: '1440x900',
      language: 'en',
      country: 'US',
      region: 'CA',
      city: 'San Francisco',
      distinctId: 'anon-1',
      createdAt: at('2026-03-01T10:00:00Z')
    },
    {
      id: SESSION2_ID,
      websiteId: WEBSITE_ID,
      browser: 'Firefox',
      os: 'Windows 10',
      device: 'desktop',
      screen: '1920x1080',
      language: 'de',
      country: 'DE',
      region: 'BE',
      city: 'Berlin',
      distinctId: 'anon-2',
      createdAt: at('2026-03-02T09:30:00Z')
    },
    {
      id: SESSION3_ID,
      websiteId: WEBSITE_ID,
      browser: 'Safari',
      os: 'iOS',
      device: 'mobile',
      screen: '390x844',
      language: 'ja',
      country: 'JP',
      region: '13',
      city: 'Tokyo',
      distinctId: 'anon-3',
      createdAt: at('2026-03-03T23:30:00Z')
    },
    {
      id: SESSION4_ID,
      websiteId: WEBSITE2_ID,
      browser: 'Chrome',
      os: 'Mac OS',
      device: 'desktop',
      screen: '1440x900',
      language: 'en',
      country: 'US',
      region: 'NY',
      city: 'New York',
      distinctId: 'anon-4',
      createdAt: at('2026-03-01T12:00:00Z')
    }
  ],
  // One row per upstream query field; optional columns stay null on purpose.
  eventLi = [
    pageView(1, WEBSITE_ID, SESSION_ID, VISIT1_ID, '2026-03-01T10:00:00Z', '/home', {
      referrerDomain: 'google.com',
      utmSource: 'google',
      utmMedium: 'organic',
      hostname: 'example.com',
      pageTitle: 'Home'
    }),
    pageView(2, WEBSITE_ID, SESSION_ID, VISIT1_ID, '2026-03-01T10:20:00Z', '/pricing', {
      referrerDomain: 'google.com',
      hostname: 'example.com',
      pageTitle: 'Pricing'
    }),
    customEvent(3, WEBSITE_ID, SESSION_ID, VISIT1_ID, '2026-03-01T10:10:00Z', 'signup', '/pricing'),
    performanceEvent(
      4,
      WEBSITE_ID,
      SESSION_ID,
      VISIT1_ID,
      '2026-03-01T10:15:00Z',
      '/pricing',
      [2500, 200, 0.1, 1200, 300]
    ),
    pageView(5, WEBSITE_ID, SESSION2_ID, VISIT2_ID, '2026-03-02T09:30:00Z', '/home', {
      referrerDomain: 'news.ycombinator.com',
      utmMedium: 'referral',
      hostname: 'example.com',
      pageTitle: 'Home'
    }),
    customEvent(6, WEBSITE_ID, SESSION2_ID, VISIT2_ID, '2026-03-02T09:35:00Z', 'signup', '/home'),
    pageView(7, WEBSITE_ID, SESSION3_ID, VISIT3_ID, '2026-03-03T23:30:00Z', '/home', {
      urlQuery: 'gclid=abc123',
      utmMedium: 'cpc',
      hostname: 'example.com',
      pageTitle: 'Home'
    }),
    customEvent(8, WEBSITE_ID, SESSION3_ID, VISIT3_ID, '2026-03-03T23:40:00Z', 'purchase', '/home'),
    performanceEvent(
      9,
      WEBSITE_ID,
      SESSION3_ID,
      VISIT3_ID,
      '2026-03-03T23:45:00Z',
      '/home',
      [4100, 350, 0.25, 1800, 500]
    ),
    pageView(10, WEBSITE_ID, SESSION_ID, VISIT4_ID, '2026-03-11T08:00:00Z', '/docs', {
      hostname: 'example.com',
      pageTitle: 'Docs'
    }),
    pageView(11, WEBSITE_ID, SESSION2_ID, VISIT5_ID, '2026-03-04T11:00:00Z', '/home', {
      hostname: 'example.com',
      pageTitle: 'Home'
    }),
    pageView(12, WEBSITE2_ID, SESSION4_ID, VISIT6_ID, '2026-03-01T12:00:00Z', '/home', {
      referrerDomain: 'google.com',
      hostname: 'second.example',
      pageTitle: 'Home'
    })
  ],
  eventDataLi = [
    dataRow(1, EVENT3_ID, 'plan', DATA_TYPE.string, 'pro'),
    dataRow(2, EVENT3_ID, 'price', DATA_TYPE.number, '99.5000', 99.5),
    dataRow(3, EVENT3_ID, 'trial', DATA_TYPE.boolean, 'true'),
    dataRow(
      4,
      EVENT3_ID,
      'started',
      DATA_TYPE.date,
      '2026-03-01T10:00:00.000Z',
      null,
      at('2026-03-01T10:00:00Z')
    ),
    dataRow(5, EVENT3_ID, 'tags', DATA_TYPE.array, '["alpha","beta"]'),
    dataRow(6, EVENT6_ID, 'plan', DATA_TYPE.string, 'basic'),
    dataRow(7, EVENT6_ID, 'price', DATA_TYPE.number, '49.5000', 49.5),
    dataRow(8, EVENT8_ID, 'plan', DATA_TYPE.string, 'pro'),
    dataRow(9, EVENT8_ID, 'price', DATA_TYPE.number, '10.0000', 10)
  ]

// Writes every fixture through the Prisma client, so both the ORM write path
// and the SQL read path are exercised before the query assertions run.
export const seedRun = async (client) => {
  await client.user.createMany({ data: userLi })
  await client.website.createMany({ data: websiteLi })
  await client.session.createMany({ data: sessionLi })
  await client.websiteEvent.createMany({ data: eventLi })
  await client.eventData.createMany({ data: eventDataLi })
  // A replay covering the second error event, so `getErrorEvent` finds it.
  await client.sessionReplay.createMany({
    data: [
      {
        id: '88888888-8888-4888-8888-888888888888',
        websiteId: WEBSITE_ID,
        sessionId: SESSION2_ID,
        visitId: VISIT2_ID,
        chunkIndex: 0,
        events: new Uint8Array([1, 2, 3]),
        eventCount: 3,
        startedAt: at('2026-03-05T10:30:00Z'),
        endedAt: at('2026-03-05T11:30:00Z'),
        createdAt: at('2026-03-05T11:31:00Z')
      }
    ]
  })
}
