package org.anydb.compat.redisson;

import java.util.EnumSet;
import java.util.UUID;
import org.redisson.Redisson;
import org.redisson.api.RedissonClient;
import org.redisson.config.Config;
import org.redisson.config.Protocol;
import org.redisson.config.ValkeyCapability;

// Shared connection and naming helpers for the Redisson E2E suites.
//
// The suite talks to the listener named by the runner environment and creates
// a fresh client per test class, so protocol mode and capability handshakes
// stay isolated without a global static client.
final class E2EBase {

  static final String HOST = env("ANYDB_REDISSON_HOST", "127.0.0.1");
  static final String PORT = env("ANYDB_REDISSON_PORT", "6379");
  static final String PASSWORD = env("ANYDB_REDISSON_PASSWORD", "secret");
  static final long WATCHDOG_MS = 3000;

  private E2EBase() {
  }

  private static String env(String name, String fallback) {
    String value = System.getenv(name);
    return value == null || value.isBlank() ? fallback : value;
  }

  static RedissonClient client(Protocol protocol, boolean capability) {
    Config config = new Config();
    config.setProtocol(protocol);
    config.setLockWatchdogTimeout(WATCHDOG_MS);
    config.setPassword(PASSWORD);
    if (capability) {
      config.setValkeyCapabilities(EnumSet.of(ValkeyCapability.REDIRECT));
    }
    config.useSingleServer()
        .setAddress("redis://" + HOST + ":" + PORT)
        .setDatabase(0)
        .setConnectionMinimumIdleSize(1)
        .setConnectionPoolSize(8)
        .setTimeout(5000)
        .setRetryAttempts(2);
    return Redisson.create(config);
  }

  static RedissonClient client() {
    return client(Protocol.RESP2, false);
  }

  static String name(String label) {
    return "anydb-redisson-" + label + "-" + UUID.randomUUID();
  }

  static void close(RedissonClient client) {
    if (client != null) {
      client.shutdown();
    }
  }
}
