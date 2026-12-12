//! Replay one converted Valkey unit suite against a live `anydbd`.
//!
//! The converter emits the full file-scope script plus every runnable test
//! name and expected pattern. The runtime evaluates the script once, executes
//! only runnable test bodies in upstream order and collects their failures, so
//! state created by earlier tests remains visible exactly as upstream.

#![forbid(unsafe_code)]

mod ast;
mod builtin;
mod control;
mod dict;
mod expr;
mod harness;
mod interp;
mod resp;
mod string;
mod tcl;
mod value;

use std::{
  fs::{OpenOptions, remove_file},
  path::PathBuf,
  thread,
  time::{Duration, Instant},
};

use ast::CaseFile;
use interp::{Control, Interp, RunCase, control_text};
use resp::RespValue;
use value::text_to_bytes;

pub(crate) fn endpoint() -> Result<(String, u16, String), String> {
  let text =
    std::env::var("ANYDB_VALKEY_ENDPOINT").unwrap_or_else(|_| String::from("127.0.0.1:6379"));
  let (host, port) = text
    .rsplit_once(':')
    .ok_or_else(|| format!("invalid ANYDB_VALKEY_ENDPOINT {text:?}"))?;
  let port = port
    .parse::<u16>()
    .map_err(|_| format!("invalid port in ANYDB_VALKEY_ENDPOINT {text:?}"))?;
  let password = std::env::var("ANYDB_VALKEY_PASSWORD").unwrap_or_else(|_| String::from("secret"));
  Ok((host.to_string(), port, password))
}

/// Verifies default RESP2 negotiation and binary-safe keys and values.
///
/// This direct end-to-end probe never flushes the database and only touches
/// one unique key.
///
/// # Errors
///
/// Returns an error when the daemon rejects the handshake or returns a
/// different value.
pub fn binary_roundtrip() -> Result<(), String> {
  let _guard = lock_acquire()?;
  let (host, port, password) = endpoint()?;
  let mut client = resp::Client::connect(&host, port, &password)?;
  let info = client.command(&[String::from("CLIENT"), String::from("INFO")])?;
  match info {
    RespValue::Bulk(text) if text.contains("resp=2") => {}
    RespValue::Bulk(text) => return Err(format!("expected RESP2, got {text:?}")),
    other => return Err(format!("CLIENT INFO returned {other:?}")),
  }
  let key = b"anydb\0bin\xffkey".to_vec();
  let value = b"\0\xffvalue\0".to_vec();
  let set = client.command_raw(&[b"SET".to_vec(), key.clone(), value.clone()])?;
  if !matches!(set, RespValue::Simple(ref text) if text == "OK") {
    return Err(format!("SET returned {set:?}"));
  }
  let get = client.command_raw(&[b"GET".to_vec(), key.clone()])?;
  let got = match get {
    RespValue::Bulk(text) => text_to_bytes(&text),
    other => return Err(format!("GET returned {other:?}")),
  };
  let _ = client.command_raw(&[b"DEL".to_vec(), key]);
  if got == value {
    Ok(())
  } else {
    Err(format!("binary value mismatch: {got:?} != {value:?}"))
  }
}

fn stale_lock(path: &PathBuf) -> bool {
  let Ok(text) = std::fs::read_to_string(path) else {
    return true;
  };
  if let Ok(pid) = text.trim().parse::<u32>() {
    return !std::path::Path::new("/proc").join(pid.to_string()).exists();
  }
  // The owner writes its pid right after creating the file. A concurrent
  // reader must not treat the tiny empty window as a stale lock.
  std::fs::metadata(path)
    .and_then(|meta| meta.modified())
    .ok()
    .and_then(|modified| std::time::SystemTime::now().duration_since(modified).ok())
    .is_some_and(|age| age.as_secs() >= 2)
}

struct LockGuard {
  path: PathBuf,
}

impl Drop for LockGuard {
  fn drop(&mut self) {
    let _ = remove_file(&self.path);
  }
}

fn lock_acquire() -> Result<LockGuard, String> {
  let path = std::env::temp_dir().join("anydb-valkey-regress.lock");
  let deadline = Instant::now() + Duration::from_secs(300);
  loop {
    match OpenOptions::new().create_new(true).write(true).open(&path) {
      Ok(mut file) => {
        use std::io::Write;
        let _ = write!(file, "{}", std::process::id());
        drop(file);
        return Ok(LockGuard { path });
      }
      Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
        if stale_lock(&path) {
          let _ = remove_file(&path);
          continue;
        }
        if Instant::now() >= deadline {
          return Err(String::from("timed out waiting for the regression lock"));
        }
        thread::sleep(Duration::from_millis(50));
      }
      Err(err) => return Err(format!("create regression lock: {err}")),
    }
  }
}

/// Runs one generated test group while holding the process-shared lock.
///
/// A group owns the daemon for its whole lifetime, so files from different
/// cargo test threads can never interleave their `FLUSHALL` calls.
///
/// # Errors
///
/// Returns the combined replay error or a lock timeout.
pub fn run_group(case_file_li: &[(&str, &str)]) -> Result<(), String> {
  let _guard = lock_acquire()?;
  let filter = std::env::var("VALKEY_REGRESS_FILE").ok();
  let mut fail_li = Vec::new();
  for (file, json) in case_file_li {
    if filter.as_deref().is_some_and(|value| value != *file) {
      continue;
    }
    if let Err(message) = run_file(json) {
      fail_li.push(format!("{file}: {message}"));
    }
  }
  if fail_li.is_empty() {
    Ok(())
  } else {
    Err(fail_li.join("\n"))
  }
}

fn map_value(text: &str, key: &str) -> Option<String> {
  let item_li = value::list_parse(text).ok()?;
  let pos = item_li.iter().position(|item| item == key)?;
  item_li.get(pos + 1).cloned()
}

/// Verifies the RESP2 default and the `HELLO 2` / `HELLO 3` handshake.
///
/// # Errors
///
/// Returns an error when the negotiated protocol is not the requested one.
pub fn hello_probe() -> Result<(), String> {
  let _guard = lock_acquire()?;
  let (host, port, password) = endpoint()?;
  let mut client = resp::Client::connect(&host, port, &password)?;
  let info = match client.command(&[String::from("CLIENT"), String::from("INFO")])? {
    RespValue::Bulk(text) => text,
    other => return Err(format!("CLIENT INFO returned {other:?}")),
  };
  if !info.contains("resp=2") {
    return Err(format!("expected default RESP2, got {info:?}"));
  }
  for version in ["2", "3", "2"] {
    let reply = client.command(&[String::from("HELLO"), version.to_string()])?;
    let text = interp::resp_to_tcl(reply).map_err(|control| control_text(&control))?;
    let proto = map_value(&text, "proto")
      .ok_or_else(|| format!("HELLO {version} reply has no proto field: {text:?}"))?;
    if proto != version {
      return Err(format!("HELLO {version} reported proto {proto}"));
    }
  }
  Ok(())
}

/// Verifies that EVAL starts in RESP2 and `setresp(3)` switches the reply.
///
/// # Errors
///
/// Returns an error when either reply shape differs from the requested mode.
pub fn lua_resp_probe() -> Result<(), String> {
  let _guard = lock_acquire()?;
  let (host, port, password) = endpoint()?;
  let mut client = resp::Client::connect(&host, port, &password)?;
  let key = String::from("anydb:probe:lua:resp");
  let field = String::from("field");
  let val = String::from("value");
  let _ = client.command(&[String::from("DEL"), key.clone()])?;
  let set = client.command(&[String::from("HSET"), key.clone(), field, val])?;
  if !matches!(set, RespValue::Int(1)) {
    return Err(format!("HSET returned {set:?}"));
  }
  let flat = client.command(&[
    String::from("EVAL"),
    String::from("return redis.call('hgetall', KEYS[1])"),
    String::from("1"),
    key.clone(),
  ])?;
  match flat {
    RespValue::Array(ref item_li) if item_li.len() == 2 => {}
    other => return Err(format!("default EVAL reply is not a flat array: {other:?}")),
  }
  let flat3 = client.command(&[
    String::from("EVAL"),
    String::from("redis.setresp(3); return redis.call('hgetall', KEYS[1])"),
    String::from("1"),
    key.clone(),
  ])?;
  match flat3 {
    RespValue::Array(ref item_li) if item_li.len() == 2 => {}
    other => {
      return Err(format!(
        "setresp(3) on a RESP2 client is not a flat array: {other:?}"
      ));
    }
  }
  let hello = client.command(&[String::from("HELLO"), String::from("3")])?;
  if matches!(hello, RespValue::Error(_)) {
    return Err(format!("HELLO 3 returned {hello:?}"));
  }
  let mapped = client.command(&[
    String::from("EVAL"),
    String::from("redis.setresp(3); return redis.call('hgetall', KEYS[1])"),
    String::from("1"),
    key.clone(),
  ])?;
  match mapped {
    RespValue::Map(ref pair_li) if pair_li.len() == 1 => {}
    other => return Err(format!("setresp(3) EVAL reply is not a map: {other:?}")),
  }
  let _ = client.command(&[String::from("HELLO"), String::from("2")])?;
  let _ = client.command(&[String::from("DEL"), key])?;
  Ok(())
}

/// Replays every runnable case of one converted suite.
///
/// # Errors
///
/// Returns a descriptive error for a JSON, transport, assertion or expected
/// pattern failure. Skipped cases are not executed.
pub fn run_file(json: &str) -> Result<(), String> {
  let case_file: CaseFile =
    sonic_rs::from_str(json).map_err(|err| format!("parse case file: {err}"))?;
  let mut interp = Interp::new(case_file.file.clone())?;
  interp.run_case_li = case_file
    .case_li
    .iter()
    .filter(|case| case.skip.is_none())
    .filter(|case| {
      std::env::var("VALKEY_REGRESS_CASE")
        .map(|filter| case.name.contains(&filter))
        .unwrap_or(true)
    })
    .map(|case| RunCase {
      name: case.name.clone(),
      used: false,
    })
    .collect();
  if std::env::var("VALKEY_REGRESS_TRACE").is_ok() {
    eprintln!(
      "file {} with {} runnable cases",
      case_file.file,
      interp.run_case_li.len()
    );
  }
  if let Err(control) = interp.file_reset() {
    return Err(format!(
      "{} reset: {}",
      case_file.file,
      control_text(&control)
    ));
  }
  let script_result = interp.eval_script(&case_file.script);
  let mut fail_li = interp.fail_li.clone();
  match script_result {
    Ok(_) => {}
    Err(Control::Error(message)) => fail_li.push(format!("file scope: {message}")),
    Err(other) => fail_li.push(format!("file scope: {}", control_text(&other))),
  }
  for case in &interp.run_case_li {
    if !case.used {
      fail_li.push(format!("{} was not reached", case.name));
    }
  }
  if fail_li.is_empty() {
    Ok(())
  } else {
    Err(fail_li.join("\n"))
  }
}
