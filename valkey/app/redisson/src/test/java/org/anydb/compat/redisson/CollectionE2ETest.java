package org.anydb.compat.redisson;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.redisson.api.RListMultimap;
import org.redisson.api.RMap;
import org.redisson.api.RMapCache;
import org.redisson.api.RMapCacheNative;
import org.redisson.api.RScoredSortedSet;
import org.redisson.api.RSet;
import org.redisson.api.RedissonClient;

class CollectionE2ETest {

  private static final int MULTIMAP_VALUE_CNT = 5001;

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
  void mapSupportsBulkAndScan() {
    RMap<String, String> map = client.getMap(E2EBase.name("map"));
    assertNull(map.put("a", "1"));
    assertEquals("1", map.put("a", "2"));
    map.putAll(Map.of("b", "3", "c", "4"));
    assertEquals(3, map.size());
    assertTrue(map.containsKey("b"));
    assertEquals("3", map.get("b"));
    assertEquals(3, map.readAllMap().size());
    assertTrue(map.keySet().contains("c"));
    assertEquals("4", map.remove("c"));
    assertFalse(map.containsKey("c"));
    map.delete();
  }

  @Test
  void mapCacheExpiresFieldThroughHashScan() throws Exception {
    RMapCache<String, String> cache = client.getMapCache(E2EBase.name("mapcache"));
    assertNull(cache.put("k", "v", 3, TimeUnit.SECONDS));
    assertEquals("v", cache.get("k"));
    assertTrue(cache.remainTimeToLive("k") > 0);
    assertEquals(1, cache.size());
    assertTrue(cache.keySet().contains("k"));
    Thread.sleep(3500);
    assertNull(cache.get("k"));
    assertFalse(cache.keySet().contains("k"));
    cache.delete();
  }

  @Test
  void nativeMapCacheExpiresFieldThroughHExpire() throws Exception {
    RMapCacheNative<String, String> cache =
        client.getMapCacheNative(E2EBase.name("mapcache-native"));
    assertNull(cache.put("k", "v", Duration.ofSeconds(3)));
    assertEquals("v", cache.get("k"));
    assertTrue(cache.remainTimeToLive("k") > 0);
    assertEquals(1, cache.size());
    Thread.sleep(3500);
    assertNull(cache.get("k"));
    assertEquals(0, cache.size());
    cache.delete();
  }

  @Test
  void scoredSortedSetOrdersByScore() {
    RScoredSortedSet<String> set = client.getScoredSortedSet(E2EBase.name("zset"));
    assertTrue(set.add(2.5, "b"));
    assertTrue(set.add(1.5, "a"));
    assertTrue(set.add(3.5, "c"));
    assertEquals(3, set.size());
    assertEquals(1, set.rank("b"));
    assertEquals(2.5, set.getScore("b"));
    assertEquals(List.of("a", "b", "c"), List.copyOf(set.valueRange(0, -1)));
    assertTrue(set.remove("b"));
    assertFalse(set.contains("b"));
    set.delete();
  }

  @Test
  void setMembershipAndRemoval() {
    RSet<String> set = client.getSet(E2EBase.name("set"));
    assertTrue(set.add("x"));
    assertTrue(set.add("y"));
    assertFalse(set.add("x"));
    assertEquals(2, set.size());
    assertTrue(set.contains("y"));
    assertEquals(2, set.readAll().size());
    assertTrue(set.remove("x"));
    assertEquals(1, set.size());
    set.delete();
  }

  @Test
  void listMultimapPushesBeyondTheUnpackBatch() throws Exception {
    RListMultimap<String, String> multimap =
        client.getListMultimap(E2EBase.name("listmultimap"));
    List<String> value_li = new ArrayList<>(MULTIMAP_VALUE_CNT);
    for (int idx = 0; idx < MULTIMAP_VALUE_CNT; ++idx) {
      value_li.add("value-" + idx);
    }
    assertTrue(multimap.putAll("key", value_li));
    List<String> stored_li = new ArrayList<>(multimap.getAll("key"));
    assertEquals(MULTIMAP_VALUE_CNT, stored_li.size());
    assertEquals("value-0", stored_li.get(0));
    assertEquals("value-" + (MULTIMAP_VALUE_CNT - 1), stored_li.get(MULTIMAP_VALUE_CNT - 1));
    assertEquals(MULTIMAP_VALUE_CNT, multimap.size());
    assertTrue(multimap.containsKey("key"));
    assertEquals(MULTIMAP_VALUE_CNT, multimap.removeAll("key").size());
    multimap.delete();
  }
}
