package org.anydb.compat.redisson;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.redisson.api.RAtomicLong;
import org.redisson.api.RRateLimiter;
import org.redisson.api.RSemaphore;
import java.time.Duration;
import org.redisson.api.RateType;
import org.redisson.api.RedissonClient;

class PrimitiveE2ETest {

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
  void semaphorePermitBlocksAndReleases() throws Exception {
    RSemaphore semaphore = client.getSemaphore(E2EBase.name("semaphore"));
    assertTrue(semaphore.trySetPermits(2));
    assertEquals(2, semaphore.availablePermits());
    assertTrue(semaphore.tryAcquire(Duration.ofSeconds(2)));
    assertTrue(semaphore.tryAcquire(Duration.ofSeconds(2)));
    assertEquals(0, semaphore.availablePermits());
    assertFalse(semaphore.tryAcquire());
    CountDownLatch acquired = new CountDownLatch(1);
    Thread waiter = Thread.ofPlatform().start(() -> {
      try {
        semaphore.acquire();
        acquired.countDown();
      } catch (InterruptedException error) {
        Thread.currentThread().interrupt();
      }
    });
    Thread.sleep(200);
    assertFalse(acquired.await(200, TimeUnit.MILLISECONDS));
    semaphore.release(2);
    assertTrue(acquired.await(3, TimeUnit.SECONDS), "release must wake the blocked acquire");
    waiter.join(2000);
    semaphore.delete();
  }

  @Test
  void rateLimiterUsesPackedPermitAndTimeWindow() throws Exception {
    RRateLimiter limiter = client.getRateLimiter(E2EBase.name("rate"));
    assertTrue(limiter.trySetRate(RateType.OVERALL, 2, Duration.ofSeconds(1)));
    assertTrue(limiter.tryAcquire());
    assertTrue(limiter.tryAcquire());
    assertFalse(limiter.tryAcquire());
    Thread.sleep(1200);
    assertTrue(limiter.tryAcquire());
    assertEquals(1, limiter.availablePermits());
    limiter.delete();
  }

  @Test
  void atomicLongSupportsCasAndDelta() {
    RAtomicLong counter = client.getAtomicLong(E2EBase.name("atomic"));
    assertEquals(0, counter.get());
    assertEquals(1, counter.incrementAndGet());
    assertEquals(11, counter.addAndGet(10));
    assertTrue(counter.compareAndSet(11, 20));
    assertFalse(counter.compareAndSet(11, 30));
    assertEquals(20, counter.get());
    counter.delete();
  }
}
