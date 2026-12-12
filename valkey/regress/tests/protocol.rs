//! Direct protocol probes against the live daemon.
//!
//! These pin the default RESP2 handshake and the Lua `setresp(3)` switch that
//! the upstream parser covers only through raw clients.

#[test]
fn hello_negotiates_resp2_and_resp3() {
  anydb_compat_valkey_regress::hello_probe().expect("HELLO handshake");
}

#[test]
fn eval_defaults_to_resp2_and_honours_setresp() {
  anydb_compat_valkey_regress::lua_resp_probe().expect("Lua RESP mode");
}
