package org.anydb.compat.redisson;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;

import java.util.List;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.redisson.api.BatchResult;
import org.redisson.api.RAtomicLong;
import org.redisson.api.RBatch;
import org.redisson.api.RBucket;
import org.redisson.api.RMap;
import org.redisson.api.RTransaction;
import org.redisson.api.RedissonClient;
import org.redisson.api.TransactionOptions;

class BatchTransactionE2ETest {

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
  void batchGroupsMapAndCounterWrite() {
    String map_name = E2EBase.name("batch-map");
    String counter_name = E2EBase.name("batch-counter");
    RBatch batch = client.createBatch();
    batch.getMap(map_name).putAsync("a", "1");
    batch.getMap(map_name).putAsync("b", "2");
    batch.getAtomicLong(counter_name).addAndGetAsync(7);
    BatchResult<?> result = batch.execute();
    List<?> response_li = result.getResponses();
    assertEquals(3, response_li.size());

    RMap<String, String> map = client.getMap(map_name);
    assertEquals("1", map.get("a"));
    assertEquals("2", map.get("b"));
    RAtomicLong counter = client.getAtomicLong(counter_name);
    assertEquals(7, counter.get());
    map.delete();
    counter.delete();
  }

  @Test
  void transactionCommitsAndRollsBack() {
    String map_name = E2EBase.name("txn-map");
    String bucket_name = E2EBase.name("txn-bucket");
    RTransaction commit = client.createTransaction(TransactionOptions.defaults());
    commit.getMap(map_name).put("kept", "yes");
    commit.getBucket(bucket_name).set("committed");
    commit.commit();

    RMap<String, String> map = client.getMap(map_name);
    assertEquals("yes", map.get("kept"));
    RBucket<String> bucket = client.getBucket(bucket_name);
    assertEquals("committed", bucket.get());

    RTransaction rollback = client.createTransaction(TransactionOptions.defaults());
    rollback.getMap(map_name).put("dropped", "no");
    rollback.getBucket(bucket_name).set("rolled");
    rollback.rollback();
    assertNull(map.get("dropped"));
    assertFalse(map.containsKey("dropped"));
    assertEquals("committed", bucket.get());
    map.delete();
    bucket.delete();
  }
}
