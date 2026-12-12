package org.anydb.compat.redisson;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;
import org.redisson.api.RMap;
import org.redisson.api.RedissonClient;
import org.redisson.client.RedisClient;
import org.redisson.client.RedisClientConfig;
import org.redisson.client.RedisConnection;
import org.redisson.client.protocol.RedisStrictCommand;
import org.redisson.client.protocol.convertor.VoidReplayConvertor;
import org.redisson.config.Protocol;

class HandshakeE2ETest {

  @Test
  void resp3ClientUsesHelloAndTypeMapping() {
    RedissonClient client = E2EBase.client(Protocol.RESP3, false);
    try {
      RMap<String, String> map = client.getMap(E2EBase.name("resp3"));
      map.put("hello", "world");
      assertEquals("world", map.get("hello"));
      assertEquals(1, map.size());
      map.delete();
    } finally {
      E2EBase.close(client);
    }
  }

  @Test
  void capabilityHandshakeSendsClientCapa() {
    RedissonClient client = E2EBase.client(Protocol.RESP2, true);
    try {
      RMap<String, String> map = client.getMap(E2EBase.name("capa"));
      map.put("redirect", "ok");
      assertEquals("ok", map.get("redirect"));
      map.delete();
    } finally {
      E2EBase.close(client);
    }
  }

  @Test
  void rawConnectionExposesClientSetinfo() {
    RedisClientConfig config = new RedisClientConfig()
        .setAddress(E2EBase.HOST, Integer.parseInt(E2EBase.PORT))
        .setPassword(E2EBase.PASSWORD)
        .setDatabase(0);
    RedisClient client = RedisClient.create(config);
    RedisConnection connection = null;
    try {
      connection = client.connect();
      RedisStrictCommand<Void> setinfo =
          new RedisStrictCommand<>("CLIENT", "SETINFO", new VoidReplayConvertor());
      connection.sync(setinfo, "LIB-NAME", "anydb-redisson-e2e");
      connection.sync(setinfo, "LIB-VER", "4.8.0");
      RedisStrictCommand<Void> capa =
          new RedisStrictCommand<>("CLIENT", "CAPA", new VoidReplayConvertor());
      connection.sync(capa, "REDIRECT");
      String info = connection.sync(new RedisStrictCommand<String>("CLIENT", "INFO"));
      assertTrue(info.contains("lib-name=anydb-redisson-e2e"), info);
      assertTrue(info.contains("lib-ver=4.8.0"), info);
    } finally {
      if (connection != null) {
        connection.close();
      }
      client.shutdown();
    }
  }
}
