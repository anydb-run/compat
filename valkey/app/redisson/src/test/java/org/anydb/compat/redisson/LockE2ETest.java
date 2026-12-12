package org.anydb.compat.redisson;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.redisson.api.RLock;
import org.redisson.api.RTopic;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.LongCodec;

class LockE2ETest {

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
  void reentrantLockRenewsThroughWatchdog() throws Exception {
    RLock lock = client.getLock(E2EBase.name("lock-reentry"));
    lock.lock();
    try {
      assertTrue(lock.isLocked());
      assertTrue(lock.isHeldByCurrentThread());
      assertEquals(1, lock.getHoldCount());
      lock.lock();
      assertEquals(2, lock.getHoldCount());
      long firstTtl = lock.remainTimeToLive();
      assertTrue(firstTtl > 0);
      // The watchdog renews before the lease expires; a missing PEXPIRE would
      // drop the lock around the configured timeout.
      Thread.sleep(E2EBase.WATCHDOG_MS + 1500);
      assertTrue(lock.isHeldByCurrentThread());
      assertTrue(lock.remainTimeToLive() > 0);
      lock.unlock();
      assertEquals(1, lock.getHoldCount());
    } finally {
      lock.unlock();
      client.getKeys().delete(lock.getName());
    }
    assertFalse(lock.isLocked());
  }

  @Test
  void unlockPublishesOnTheLockChannel() throws Exception {
    String name = E2EBase.name("lock-publish");
    RLock lock = client.getLock(name);
    RTopic topic = client.getTopic("redisson_lock__channel:{" + name + "}", LongCodec.INSTANCE);
    CountDownLatch published = new CountDownLatch(1);
    topic.addListener(Long.class, (channel, message) -> {
      if (message != null && message == 0L) {
        published.countDown();
      }
    });
    lock.lock();
    lock.unlock();
    assertTrue(published.await(5, TimeUnit.SECONDS), "unlock must PUBLISH the release message");
    topic.removeAllListeners();
    client.getKeys().delete(lock.getName());
  }

  @Test
  void waitingThreadIsWokenByUnlockWithoutPolling() throws Exception {
    RLock lock = client.getLock(E2EBase.name("lock-wait"));
    CountDownLatch acquired = new CountDownLatch(1);
    AtomicBoolean held = new AtomicBoolean();
    lock.lock();
    Thread waiter = Thread.ofPlatform().start(() -> {
      lock.lock();
      held.set(lock.isHeldByCurrentThread());
      acquired.countDown();
      lock.unlock();
    });
    try {
      Thread.sleep(300);
      assertFalse(acquired.await(200, TimeUnit.MILLISECONDS));
    } finally {
      lock.unlock();
    }
    assertTrue(acquired.await(2, TimeUnit.SECONDS), "PUBLISH must wake the waiter");
    waiter.join(2000);
    assertTrue(held.get());
    client.getKeys().delete(lock.getName());
  }

  @Test
  void tryLockHonorsTheLeaseAndContention() throws Exception {
    RLock lock = client.getLock(E2EBase.name("lock-try"));
    CountDownLatch holding = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    Thread holder = Thread.ofPlatform().start(() -> {
      lock.lock();
      holding.countDown();
      try {
        release.await(5, TimeUnit.SECONDS);
      } catch (InterruptedException error) {
        Thread.currentThread().interrupt();
      } finally {
        lock.unlock();
      }
    });
    assertTrue(holding.await(2, TimeUnit.SECONDS));
    assertFalse(lock.tryLock(200, -1, TimeUnit.MILLISECONDS));
    release.countDown();
    holder.join(2000);
    assertTrue(lock.tryLock(2, 5, TimeUnit.SECONDS));
    lock.unlock();
    client.getKeys().delete(lock.getName());
  }

  @Test
  void readWriteLockSharesReaderAndExcludesWriter() throws Exception {
    String name = E2EBase.name("rwlock");
    var rw = client.getReadWriteLock(name);
    var read = rw.readLock();
    var write = rw.writeLock();
    CountDownLatch secondReader = new CountDownLatch(1);
    AtomicInteger read_fail = new AtomicInteger();
    read.lock();
    Thread reader = Thread.ofPlatform().start(() -> {
      boolean acquired = false;
      try {
        acquired = rw.readLock().tryLock(2, -1, TimeUnit.SECONDS);
      } catch (InterruptedException error) {
        Thread.currentThread().interrupt();
      }
      try {
        if (acquired) {
          rw.readLock().unlock();
        } else {
          read_fail.incrementAndGet();
        }
      } finally {
        secondReader.countDown();
      }
    });
    assertTrue(secondReader.await(3, TimeUnit.SECONDS));
    assertEquals(0, read_fail.get());
    assertFalse(write.tryLock(200, TimeUnit.MILLISECONDS));
    read.unlock();
    reader.join(2000);
    assertTrue(write.tryLock(2, 5, TimeUnit.SECONDS));
    write.unlock();
    client.getKeys().delete(name);
  }

  @Test
  void fairLockSerializesContendingThread() throws Exception {
    RLock lock = client.getFairLock(E2EBase.name("fairlock"));
    CountDownLatch first = new CountDownLatch(1);
    CountDownLatch second = new CountDownLatch(1);
    AtomicInteger order = new AtomicInteger();
    Thread a = Thread.ofPlatform().start(() -> {
      lock.lock();
      order.compareAndSet(0, 1);
      first.countDown();
      try {
        second.await(3, TimeUnit.SECONDS);
      } catch (InterruptedException error) {
        Thread.currentThread().interrupt();
      } finally {
        lock.unlock();
      }
    });
    assertTrue(first.await(2, TimeUnit.SECONDS));
    Thread b = Thread.ofPlatform().start(() -> {
      lock.lock();
      order.compareAndSet(1, 2);
      lock.unlock();
    });
    Thread.sleep(200);
    assertEquals(1, order.get());
    second.countDown();
    a.join(2000);
    b.join(3000);
    assertEquals(2, order.get());
    client.getKeys().delete(lock.getName());
  }
}
