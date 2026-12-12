package org.anydb.compat.redisson;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.redisson.api.RStream;
import org.redisson.api.RedissonClient;
import org.redisson.api.stream.StreamAddArgs;
import org.redisson.api.stream.StreamCreateGroupArgs;
import org.redisson.api.stream.StreamMessageId;
import org.redisson.api.stream.StreamRangeArgs;
import org.redisson.api.stream.StreamReadGroupArgs;

class StreamE2ETest {

  private static RedissonClient client;

  @BeforeAll
  static void connect() {
    client = E2EBase.client();
  }

  @AfterAll
  static void disconnect() {
    E2EBase.close(client);
  }

  @Test
  void addGroupReadAndAck() {
    RStream<String, String> stream = client.getStream(E2EBase.name("stream"));
    StreamMessageId first = stream.add(StreamAddArgs.entry("field", "one"));
    StreamMessageId second = stream.add(StreamAddArgs.entries("field", "two", "extra", "x"));
    assertNotNull(first);
    assertNotNull(second);
    assertFalse(first.equals(second));
    assertEquals(2, stream.size());

    stream.createGroup(
        StreamCreateGroupArgs.name("group").id(StreamMessageId.ALL).makeStream());

    Map<StreamMessageId, Map<String, String>> read_li = stream.readGroup(
        "group", "consumer", StreamReadGroupArgs.neverDelivered().count(10));
    assertEquals(2, read_li.size());
    assertEquals("one", read_li.get(first).get("field"));
    assertEquals("two", read_li.get(second).get("field"));
    assertEquals("x", read_li.get(second).get("extra"));

    long acked = stream.ack("group", first, second);
    assertEquals(2, acked);

    Map<StreamMessageId, Map<String, String>> empty_li = stream.readGroup(
        "group", "consumer", StreamReadGroupArgs.neverDelivered().count(10));
    // A non-blocking XREADGROUP with no new entries replies with a null array,
    // which Redisson exposes as null.
    assertTrue(empty_li == null || empty_li.isEmpty());

    stream.removeGroup("group");
    stream.delete();
  }

  @Test
  void rangeReturnsStoredEntry() {
    RStream<String, String> stream = client.getStream(E2EBase.name("stream-range"));
    StreamMessageId first = stream.add(StreamAddArgs.entry("k", "v1"));
    StreamMessageId second = stream.add(StreamAddArgs.entry("k", "v2"));
    Map<StreamMessageId, Map<String, String>> range =
        stream.range(
            StreamRangeArgs.startId(StreamMessageId.MIN).endId(StreamMessageId.MAX));
    assertEquals(2, range.size());
    assertEquals("v1", range.get(first).get("k"));
    assertEquals("v2", range.get(second).get("k"));
    assertEquals(1, stream.remove(first));
    assertEquals(1, stream.size());
    stream.delete();
  }
}
