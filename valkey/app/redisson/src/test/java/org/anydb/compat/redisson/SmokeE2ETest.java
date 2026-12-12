package org.anydb.compat.redisson;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

import org.junit.jupiter.api.Test;
import org.redisson.api.RMap;
import org.redisson.api.RedissonClient;

class SmokeE2ETest {

  @Test
  void mapRoundTripOverResp2() {
    RedissonClient client = E2EBase.client();
    try {
      RMap<String, String> map = client.getMap(E2EBase.name("smoke"));
      assertNull(map.put("k", "v"));
      assertEquals("v", map.get("k"));
      assertEquals(1, map.size());
      map.delete();
    } finally {
      E2EBase.close(client);
    }
  }
}
