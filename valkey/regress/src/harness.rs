//! Upstream test harness commands.
//!
//! `r`/`s` drive the live daemon, `assert_*` implement the assertion family
//! from `tests/support/test.tcl`, and helpers such as `populate`,
//! `wait_for_condition` and `randstring` reproduce `tests/support/util.tcl`.

use std::{
  thread,
  time::{Duration, SystemTime, UNIX_EPOCH},
};

use crate::{
  ast::Word,
  expr::eval_expr,
  interp::{Control, Interp, int_arg, num_arg, resp_to_tcl},
  value::{format_text, glob_match, list_format, list_item_format, list_parse},
};

fn rand_u64() -> u64 {
  SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|dur| dur.as_nanos() as u64)
    .unwrap_or(0)
    .wrapping_mul(6_364_136_223_846_793_005)
    .wrapping_add(1_442_695_040_888_963_407)
}

fn rand_range(min: u64, max: u64) -> u64 {
  if max <= min {
    return min;
  }
  min + rand_u64() % (max - min + 1)
}

fn info_property(info: &str, property: &str) -> String {
  for line in info.split(['\r', '\n']) {
    if let Some((key, value)) = line.split_once(':')
      && key == property
    {
      return value.to_string();
    }
  }
  String::new()
}

fn attr_text(attr_li: &[(crate::resp::RespValue, crate::resp::RespValue)]) -> String {
  let mut flat_li = Vec::with_capacity(attr_li.len() * 2);
  for (key, value) in attr_li {
    if let Ok(key_text) = resp_to_tcl(key.clone()) {
      flat_li.push(key_text);
    }
    if let Ok(value_text) = resp_to_tcl(value.clone()) {
      flat_li.push(value_text);
    }
  }
  list_format(&flat_li)
}

fn cmd_r(interp: &mut Interp, arg_li: &[String]) -> Result<String, Control> {
  let mut at = 0;
  if arg_li
    .first()
    .is_some_and(|text| text.trim().parse::<i64>().is_ok())
  {
    let _level = int_arg(&arg_li[0])?;
    at = 1;
  }
  let Some(method) = arg_li.get(at) else {
    return Err(Control::Error(String::from("wrong # args: r")));
  };
  let upper = method.to_ascii_uppercase();
  if upper == "DEBUG" {
    return Ok(String::new());
  }
  if upper == "CONFIG"
    && !arg_li
      .get(at + 1)
      .is_some_and(|sub| sub.eq_ignore_ascii_case("GET"))
  {
    return Ok(String::new());
  }
  if std::env::var("VALKEY_REGRESS_TRACE").is_ok()
    && matches!(upper.as_str(), "EVAL" | "EVALSHA" | "FCALL")
  {
    eprintln!("command {:?}", &arg_li[at..]);
  }
  match upper.as_str() {
    "CLOSE" => {
      interp.client_close(0);
      Ok(String::new())
    }
    "RECONNECT" => {
      interp.client_close(0);
      interp.primary_ensure()?;
      Ok(String::new())
    }
    "ATTRIBUTES" => Ok(attr_text(&interp.client_attr(0))),
    "CHANNEL" => Ok(String::from("client0")),
    "READ" | "WRITE" | "FLUSH" | "READRAW" | "DEFERRED" | "BLOCKING" | "RAWREAD" => {
      Ok(String::new())
    }
    _ => interp.client_send(0, &arg_li[at..]),
  }
}

fn cmd_s(interp: &mut Interp, arg_li: &[String]) -> Result<String, Control> {
  let mut at = 0;
  if arg_li
    .first()
    .is_some_and(|text| text.trim().parse::<i64>().is_ok())
  {
    at = 1;
  }
  let Some(property) = arg_li.get(at) else {
    return Err(Control::Error(String::from("wrong # args: s")));
  };
  let info = interp.client_send(0, &[String::from("INFO")])?;
  Ok(info_property(&info, property))
}

fn cmd_status(interp: &mut Interp, arg_li: &[String]) -> Result<String, Control> {
  let property = arg_li.last().cloned().unwrap_or_default();
  let info = interp.client_send(0, &[String::from("INFO")])?;
  Ok(info_property(&info, &property))
}

fn cmd_get_info_property(arg_li: &[String]) -> Result<String, Control> {
  let info = arg_li.first().cloned().unwrap_or_default();
  let property = arg_li.get(1).cloned().unwrap_or_default();
  Ok(info_property(&info, &property))
}

fn cmd_format_command(arg_li: &[String]) -> Result<String, Control> {
  let mut out = format!("*{}\r\n", arg_li.len());
  for arg in arg_li {
    out.push_str(&format!(
      "${}\r\n{arg}\r\n",
      crate::value::text_to_bytes(arg).len()
    ));
  }
  Ok(out)
}

fn assert_equal(arg_li: &[String]) -> Result<String, Control> {
  let value = arg_li.first().cloned().unwrap_or_default();
  let expected = arg_li.get(1).cloned().unwrap_or_default();
  if value == expected {
    Ok(String::new())
  } else {
    Err(Control::Error(format!(
      "assertion:Expected {value:?} to be equal to {expected:?}"
    )))
  }
}

fn assert_match(arg_li: &[String], negate: bool) -> Result<String, Control> {
  let pattern = arg_li.first().cloned().unwrap_or_default();
  let value = arg_li.get(1).cloned().unwrap_or_default();
  let hit = glob_match(&pattern, &value);
  if hit != negate {
    Ok(String::new())
  } else {
    Err(Control::Error(format!(
      "assertion:Expected {value:?} to match {pattern:?}"
    )))
  }
}

fn assert_compare(
  arg_li: &[String],
  pred: impl Fn(f64, f64) -> bool,
  label: &str,
) -> Result<String, Control> {
  let value = num_arg(arg_li.first().map(String::as_str).unwrap_or("0"))?;
  let expected = num_arg(arg_li.get(1).map(String::as_str).unwrap_or("0"))?;
  if pred(value, expected) {
    Ok(String::new())
  } else {
    Err(Control::Error(format!(
      "assertion:Expected {value} {label} {expected}"
    )))
  }
}

fn cmd_assert_error(
  interp: &mut Interp,
  word_li: &[Word],
  arg_li: &[String],
) -> Result<String, Control> {
  let pattern = arg_li.first().cloned().unwrap_or_default();
  let Some(code_word) = word_li.get(1) else {
    return Err(Control::Error(String::from("wrong # args: assert_error")));
  };
  let script = interp.word_script(code_word)?;
  match interp.eval_script(&script) {
    Err(Control::Error(message)) => {
      if glob_match(&pattern, &message) {
        Ok(String::new())
      } else {
        Err(Control::Error(format!(
          "assertion:Expected error matching {pattern:?} but got {message:?}"
        )))
      }
    }
    Err(other) => Err(other),
    Ok(value) => Err(Control::Error(format!(
      "assertion:Expected an error matching {pattern:?} but got {value:?}"
    ))),
  }
}

fn cmd_wait_for_condition(
  interp: &mut Interp,
  word_li: &[Word],
  arg_li: &[String],
) -> Result<String, Control> {
  let tries = int_arg(arg_li.first().map(String::as_str).unwrap_or("50"))?;
  let delay = int_arg(arg_li.get(1).map(String::as_str).unwrap_or("100"))?;
  let Some(cond_word) = word_li.get(2) else {
    return Err(Control::Error(String::from(
      "wrong # args: wait_for_condition",
    )));
  };
  let cond_text = interp.eval_word(cond_word)?;
  for _ in 0..tries.max(1) {
    if eval_expr(interp, &cond_text)?.truthy()? {
      return Ok(String::new());
    }
    thread::sleep(Duration::from_millis(
      u64::try_from(delay.max(0)).unwrap_or(0),
    ));
  }
  // The upstream `else` branch follows the literal `else` word.
  let mut else_pos = None;
  for (idx, word) in word_li.iter().enumerate() {
    if interp.eval_word(word)? == "else" {
      else_pos = Some(idx);
      break;
    }
  }
  if let Some(pos) = else_pos
    && let Some(body_word) = word_li.get(pos + 1)
  {
    let body = interp.word_script(body_word)?;
    return interp.eval_script(&body);
  }
  Err(Control::Error(String::from("wait_for_condition exhausted")))
}

fn cmd_populate(interp: &mut Interp, arg_li: &[String]) -> Result<String, Control> {
  let num = int_arg(arg_li.first().map(String::as_str).unwrap_or("0"))?;
  let prefix = arg_li
    .get(1)
    .cloned()
    .unwrap_or_else(|| String::from("key:"));
  let size = int_arg(arg_li.get(2).map(String::as_str).unwrap_or("3"))?;
  let idx = int_arg(arg_li.get(3).map(String::as_str).unwrap_or("0"))?;
  let expires = int_arg(arg_li.get(5).map(String::as_str).unwrap_or("0"))?;
  let value = "A".repeat(usize::try_from(size.max(0)).unwrap_or(0));
  let mut mset_li = vec![String::from("MSET")];
  let mut expire_li = Vec::new();
  for offset in 0..num.max(0) {
    let key = format!("{prefix}{}", idx + offset);
    mset_li.push(key.clone());
    mset_li.push(value.clone());
    if expires > 0 {
      expire_li.push(key);
    }
    if mset_li.len() >= 201 {
      interp.client_send(0, &mset_li)?;
      mset_li = vec![String::from("MSET")];
    }
  }
  if mset_li.len() > 1 {
    interp.client_send(0, &mset_li)?;
  }
  for key in expire_li {
    interp.client_send(0, &[String::from("EXPIRE"), key, expires.to_string()])?;
  }
  Ok(String::new())
}

fn cmd_randstring(arg_li: &[String]) -> Result<String, Control> {
  let min = int_arg(arg_li.first().map(String::as_str).unwrap_or("0"))?;
  let max = int_arg(arg_li.get(1).map(String::as_str).unwrap_or("0"))?;
  let kind = arg_li.get(2).map(String::as_str).unwrap_or("binary");
  let len = rand_range(
    u64::try_from(min.max(0)).unwrap_or(0),
    u64::try_from(max.max(0)).unwrap_or(0),
  );
  let mut out = String::new();
  for _ in 0..len {
    let byte = match kind {
      "alpha" => b'a' + (rand_u64() % 26) as u8,
      "compr" => b'a' + (rand_u64() % 4) as u8,
      _ => (rand_u64() % 256) as u8,
    };
    out.push(char::from(byte));
  }
  Ok(out)
}

/// Dispatches one harness command.
#[must_use]
pub fn dispatch(
  interp: &mut Interp,
  name: &str,
  arg_li: &[String],
  word_li: &[Word],
) -> Option<Result<String, Control>> {
  let result = match name {
    "r" => cmd_r(interp, arg_li),
    "s" => cmd_s(interp, arg_li),
    "status" => cmd_status(interp, arg_li),
    "getInfoProperty" => cmd_get_info_property(arg_li),
    "format_command" => cmd_format_command(arg_li),
    "assert" => match arg_li.first() {
      Some(cond) => match eval_expr(interp, cond).and_then(|value| value.truthy()) {
        Ok(true) => Ok(String::new()),
        Ok(false) => Err(Control::Error(format!("assertion:Expected {cond}"))),
        Err(error) => Err(error),
      },
      None => Err(Control::Error(String::from("wrong # args: assert"))),
    },
    "assert_equal" => assert_equal(arg_li),
    "assert_match" => assert_match(arg_li, false),
    "assert_no_match" => assert_match(arg_li, true),
    "assert_not_equal" => {
      if arg_li.first() == arg_li.get(1) {
        Err(Control::Error(String::from("assertion:values are equal")))
      } else {
        Ok(String::new())
      }
    }
    "assert_error" => cmd_assert_error(interp, word_li, arg_li),
    "assert_failed" => Err(Control::Error(format!(
      "assertion:{}",
      arg_li.first().cloned().unwrap_or_default()
    ))),
    "assert_lessthan" => assert_compare(arg_li, |left, right| left < right, "<"),
    "assert_lessthan_equal" => assert_compare(arg_li, |left, right| left <= right, "<="),
    "assert_morethan" => assert_compare(arg_li, |left, right| left > right, ">"),
    "assert_morethan_equal" => assert_compare(arg_li, |left, right| left >= right, ">="),
    "assert_range" => {
      let value = match num_arg(arg_li.first().map(String::as_str).unwrap_or("0")) {
        Ok(value) => value,
        Err(error) => return Some(Err(error)),
      };
      let min = match num_arg(arg_li.get(1).map(String::as_str).unwrap_or("0")) {
        Ok(value) => value,
        Err(error) => return Some(Err(error)),
      };
      let max = match num_arg(arg_li.get(2).map(String::as_str).unwrap_or("0")) {
        Ok(value) => value,
        Err(error) => return Some(Err(error)),
      };
      if value >= min && value <= max {
        Ok(String::new())
      } else {
        Err(Control::Error(format!(
          "assertion:Expected {value} to be between {min} and {max}"
        )))
      }
    }
    "assert_type" => {
      let kind = arg_li.first().cloned().unwrap_or_default();
      let key = arg_li.get(1).cloned().unwrap_or_default();
      match interp.client_send(0, &[String::from("TYPE"), key]) {
        Ok(actual) if actual == kind => Ok(String::new()),
        Ok(actual) => Err(Control::Error(format!(
          "assertion:Expected type {kind:?} but got {actual:?}"
        ))),
        Err(error) => Err(error),
      }
    }
    "fail" => Err(Control::Error(format!(
      "assertion:{}",
      arg_li.first().cloned().unwrap_or_default()
    ))),
    "skip" => Ok(String::new()),
    "wait_for_condition" => cmd_wait_for_condition(interp, word_li, arg_li),
    "populate" => cmd_populate(interp, arg_li),
    "valkey_deferring_client" => match interp.client_open() {
      Ok(idx) => Ok(format!("client{idx}")),
      Err(error) => Err(error),
    },
    "wait_for_sync"
    | "wait_for_ofs_sync"
    | "wait_replica_online"
    | "wait_done_loading"
    | "wait_for_blocked_client"
    | "wait_for_blocked_clients" => Ok(String::new()),
    "valkey_client" => match interp.client_open() {
      Ok(idx) => Ok(format!("client{idx}")),
      Err(error) => Err(error),
    },
    "reconnect" => {
      interp.client_close(0);
      match interp.primary_ensure() {
        Ok(()) => Ok(String::new()),
        Err(error) => Err(error),
      }
    }
    "randomInt" => {
      let max = match int_arg(arg_li.first().map(String::as_str).unwrap_or("0")) {
        Ok(max) => max.max(0) as u64,
        Err(error) => return Some(Err(error)),
      };
      Ok(rand_range(0, max.saturating_sub(1)).to_string())
    }
    "randomRange" => {
      let min = match int_arg(arg_li.first().map(String::as_str).unwrap_or("0")) {
        Ok(min) => min,
        Err(error) => return Some(Err(error)),
      };
      let max = match int_arg(arg_li.get(1).map(String::as_str).unwrap_or("0")) {
        Ok(max) => max,
        Err(error) => return Some(Err(error)),
      };
      Ok(rand_range(min.max(0) as u64, max.max(0) as u64).to_string())
    }
    "randomValue" => {
      cmd_randstring(&[String::from("0"), String::from("20"), String::from("alpha")])
    }
    "randomKey" => cmd_randstring(&[String::from("1"), String::from("20"), String::from("alpha")]),
    "randstring" => cmd_randstring(arg_li),
    "roundFloat" => {
      let value = arg_li.first().cloned().unwrap_or_default();
      match format_text("%.10g", &[value]) {
        Ok(text) => Ok(text),
        Err(error) => Err(Control::Error(error)),
      }
    }
    "list_item_format" => Ok(list_item_format(
      arg_li.first().map(String::as_str).unwrap_or(""),
    )),
    "parse_list" => match list_parse(arg_li.first().map(String::as_str).unwrap_or("")) {
      Ok(item_li) => Ok(list_format(&item_li)),
      Err(error) => Err(Control::Error(error)),
    },
    _ => return None,
  };
  Some(result)
}
