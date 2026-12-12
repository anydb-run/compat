//! Direct binary-safety probe against the live daemon.
//!
//! The generated suite replays upstream cases; this test additionally pins the
//! default RESP2 handshake and a `\\0` / `\\xFF` key-value round trip.

#[test]
fn binary_safe_key_value() {
  anydb_compat_valkey_regress::binary_roundtrip().expect("binary round trip");
}
