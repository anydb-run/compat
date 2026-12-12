// Disabled Kafka adapter for the PostgreSQL-only Umami query suite.
//
// Kafka is an optional ingestion transport, not part of the PostgreSQL query
// path. No broker is configured, so the producer stays absent and a call to
// sendMessage reports the missing service instead of buffering events.

const disabled = {
  enabled: false,
  client: undefined,
  producer: undefined,
  log: () => {},
  connect: async () => undefined,
  sendMessage: async () => {
    throw new Error('Kafka backend is disabled; sendMessage is unavailable')
  }
}

export default disabled
