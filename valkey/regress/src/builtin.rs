//! Tcl built-in commands used by the Valkey unit suite.
//!
//! Control flow lives in `interp.rs`; this module owns value-oriented
//! commands: lists, strings, arrays, dictionaries, introspection and the
//! `expr`/`format` family.

use crate::{
  ast::Word,
  expr::subst_text_quoted,
  interp::{Control, Interp, expr_arg, int_arg},
  value::{format_text, glob_match, list_format, list_parse, num_parse},
};

pub(crate) fn index_parse(text: &str, len: usize) -> Result<i64, Control> {
  let text = text.trim();
  if text == "end" {
    return Ok(len as i64 - 1);
  }
  if let Some(rest) = text.strip_prefix("end-") {
    return Ok(len as i64 - 1 - int_arg(rest)?);
  }
  if let Some(rest) = text.strip_prefix("end+") {
    return Ok(len as i64 - 1 + int_arg(rest)?);
  }
  int_arg(text)
}

pub(crate) fn index_slice(text: &str, len: usize) -> Result<usize, Control> {
  let idx = index_parse(text, len)?;
  if idx < 0 {
    return Ok(0);
  }
  Ok(usize::try_from(idx).unwrap_or(usize::MAX).min(len))
}

pub(crate) fn list_of(text: &str) -> Result<Vec<String>, Control> {
  list_parse(text).map_err(Control::Error)
}

fn cmd_lsearch(arg_li: &[String]) -> Result<String, Control> {
  let mut at = 0;
  let mut exact = false;
  let mut nocase = false;
  let mut all = false;
  let mut negate = false;
  let mut inline = false;
  while at < arg_li.len() && arg_li[at].starts_with('-') {
    match arg_li[at].as_str() {
      "-exact" => exact = true,
      "-glob" => exact = false,
      "-nocase" => nocase = true,
      "-all" => all = true,
      "-not" => negate = true,
      "-inline" => inline = true,
      "--" => {
        at += 1;
        break;
      }
      _ => {
        return Err(Control::Error(format!(
          "unsupported lsearch option {}",
          arg_li[at]
        )));
      }
    }
    at += 1;
  }
  let item_li = list_of(arg_li.get(at).map(String::as_str).unwrap_or(""))?;
  let pattern = arg_li.get(at + 1).cloned().unwrap_or_default();
  let mut hit_li = Vec::new();
  for (idx, item) in item_li.iter().enumerate() {
    let (left, right) = if nocase {
      (item.to_lowercase(), pattern.to_lowercase())
    } else {
      (item.clone(), pattern.clone())
    };
    let hit = if exact {
      left == right
    } else {
      glob_match(&right, &left)
    };
    if hit != negate {
      hit_li.push((idx, item.clone()));
    }
  }
  if all {
    if inline {
      return Ok(list_format(
        &hit_li.into_iter().map(|(_, item)| item).collect::<Vec<_>>(),
      ));
    }
    return Ok(list_format(
      &hit_li
        .into_iter()
        .map(|(idx, _)| idx.to_string())
        .collect::<Vec<_>>(),
    ));
  }
  if let Some((idx, item)) = hit_li.first() {
    return Ok(if inline {
      item.clone()
    } else {
      idx.to_string()
    });
  }
  Ok(String::from("-1"))
}

fn cmd_lsort(arg_li: &[String]) -> Result<String, Control> {
  let mut at = 0;
  let mut integer = false;
  let mut real = false;
  let mut nocase = false;
  let mut decreasing = false;
  let mut unique = false;
  let mut index = None;
  while at < arg_li.len() && arg_li[at].starts_with('-') {
    match arg_li[at].as_str() {
      "-integer" => integer = true,
      "-real" => real = true,
      "-nocase" => nocase = true,
      "-decreasing" => decreasing = true,
      "-unique" => unique = true,
      "-index" => {
        at += 1;
        index = arg_li.get(at).cloned();
      }
      "-dictionary" | "-ascii" => {}
      "--" => {
        at += 1;
        break;
      }
      _ => {
        return Err(Control::Error(format!(
          "unsupported lsort option {}",
          arg_li[at]
        )));
      }
    }
    at += 1;
  }
  let mut item_li = list_of(arg_li.get(at).map(String::as_str).unwrap_or(""))?;
  let key_of = |item: &str| -> String {
    match &index {
      Some(idx) => list_parse(item)
        .ok()
        .and_then(|list| {
          let pos = index_parse(idx, list.len()).ok()?;
          list.get(usize::try_from(pos).ok()?).cloned()
        })
        .unwrap_or_default(),
      None => item.to_string(),
    }
  };
  item_li.sort_by(|left, right| {
    let left_key = key_of(left);
    let right_key = key_of(right);
    if integer {
      let left_num = left_key.trim().parse::<i64>().unwrap_or(0);
      let right_num = right_key.trim().parse::<i64>().unwrap_or(0);
      left_num.cmp(&right_num)
    } else if real {
      let left_num = num_parse(&left_key).map_or(0.0, |num| num.as_f64());
      let right_num = num_parse(&right_key).map_or(0.0, |num| num.as_f64());
      left_num
        .partial_cmp(&right_num)
        .unwrap_or(std::cmp::Ordering::Equal)
    } else if nocase {
      left_key.to_lowercase().cmp(&right_key.to_lowercase())
    } else {
      left_key.cmp(&right_key)
    }
  });
  if decreasing {
    item_li.reverse();
  }
  if unique {
    let mut dedup_li: Vec<String> = Vec::new();
    for item in item_li {
      if dedup_li
        .last()
        .is_none_or(|last| key_of(last) != key_of(&item))
      {
        dedup_li.push(item);
      }
    }
    item_li = dedup_li;
  }
  Ok(list_format(&item_li))
}

fn cmd_info(interp: &mut Interp, arg_li: &[String]) -> Result<String, Control> {
  let Some(sub) = arg_li.first().map(String::as_str) else {
    return Err(Control::Error(String::from("wrong # args: info")));
  };
  match sub {
    "exists" => {
      let name = arg_li.get(1).cloned().unwrap_or_default();
      let (bare, index) = split_name(&name);
      Ok(if interp.var_exists(&bare, index.as_deref()) {
        String::from("1")
      } else {
        String::from("0")
      })
    }
    "commands" | "procs" => {
      let mut name_li: Vec<String> = interp.proc_map.keys().cloned().collect();
      name_li.sort();
      Ok(list_format(&name_li))
    }
    "args" => {
      let name = arg_li.get(1).cloned().unwrap_or_default();
      let Some(proc) = interp.proc_map.get(&name) else {
        return Ok(String::new());
      };
      let name_li: Vec<String> = proc.arg_li.iter().map(|arg| arg.name.clone()).collect();
      Ok(list_format(&name_li))
    }
    "body" => {
      let name = arg_li.get(1).cloned().unwrap_or_default();
      Ok(if interp.proc_map.contains_key(&name) {
        String::from("<generated>")
      } else {
        String::new()
      })
    }
    "level" => Ok(String::from("0")),
    "script" => Ok(interp.file.clone()),
    "patchlevel" => Ok(String::from("8.6.16")),
    "hostname" => Ok(String::from("localhost")),
    _ => Err(Control::Error(format!("unknown info subcommand {sub}"))),
  }
}

fn split_name(name: &str) -> (String, Option<String>) {
  let Some(open) = name.find('(') else {
    return (name.to_string(), None);
  };
  if !name.ends_with(')') {
    return (name.to_string(), None);
  }
  (
    name[..open].to_string(),
    Some(name[open + 1..name.len() - 1].to_string()),
  )
}

/// Dispatches one non-control built-in command.
#[must_use]
pub fn dispatch(
  interp: &mut Interp,
  name: &str,
  arg_li: &[String],
  _word_li: &[Word],
) -> Option<Result<String, Control>> {
  let result = match name {
    "lindex" => {
      let Some(first) = arg_li.first() else {
        return Some(Err(Control::Error(String::from("wrong # args: lindex"))));
      };
      let mut item_li = match list_of(first) {
        Ok(item_li) => item_li,
        Err(error) => return Some(Err(error)),
      };
      if arg_li.len() == 1 {
        return Some(Ok(list_format(&item_li)));
      }
      for (pos, idx_text) in arg_li[1..].iter().enumerate() {
        let idx = match index_parse(idx_text, item_li.len()) {
          Ok(idx) => idx,
          Err(error) => return Some(Err(error)),
        };
        let value = if idx < 0 {
          String::new()
        } else {
          item_li
            .get(usize::try_from(idx).unwrap_or(usize::MAX))
            .cloned()
            .unwrap_or_default()
        };
        if pos + 2 == arg_li.len() {
          return Some(Ok(value));
        }
        item_li = match list_of(&value) {
          Ok(item_li) => item_li,
          Err(error) => return Some(Err(error)),
        };
      }
      Ok(String::new())
    }
    "llength" => {
      let item_li = match list_of(arg_li.first().map(String::as_str).unwrap_or("")) {
        Ok(item_li) => item_li,
        Err(error) => return Some(Err(error)),
      };
      Ok(item_li.len().to_string())
    }
    "lrange" => {
      let item_li = match list_of(arg_li.first().map(String::as_str).unwrap_or("")) {
        Ok(item_li) => item_li,
        Err(error) => return Some(Err(error)),
      };
      let first = match index_slice(
        arg_li.get(1).map(String::as_str).unwrap_or("0"),
        item_li.len(),
      ) {
        Ok(first) => first,
        Err(error) => return Some(Err(error)),
      };
      let last = match index_slice(
        arg_li.get(2).map(String::as_str).unwrap_or("-1"),
        item_li.len(),
      ) {
        Ok(last) => last,
        Err(error) => return Some(Err(error)),
      };
      Ok(list_format(&item_li[first..(last + 1).min(item_li.len())]))
    }
    "linsert" => {
      let item_li = match list_of(arg_li.first().map(String::as_str).unwrap_or("")) {
        Ok(item_li) => item_li,
        Err(error) => return Some(Err(error)),
      };
      let pos = match index_slice(
        arg_li.get(1).map(String::as_str).unwrap_or("0"),
        item_li.len(),
      ) {
        Ok(pos) => pos,
        Err(error) => return Some(Err(error)),
      };
      let mut out = item_li[..pos].to_vec();
      out.extend(arg_li[2..].iter().cloned());
      out.extend(item_li[pos..].iter().cloned());
      Ok(list_format(&out))
    }
    "lreplace" => {
      let mut item_li = match list_of(arg_li.first().map(String::as_str).unwrap_or("")) {
        Ok(item_li) => item_li,
        Err(error) => return Some(Err(error)),
      };
      let first = match index_slice(
        arg_li.get(1).map(String::as_str).unwrap_or("0"),
        item_li.len(),
      ) {
        Ok(first) => first,
        Err(error) => return Some(Err(error)),
      };
      let last = match index_slice(
        arg_li.get(2).map(String::as_str).unwrap_or("-1"),
        item_li.len(),
      ) {
        Ok(last) => last,
        Err(error) => return Some(Err(error)),
      };
      item_li.splice(
        first..(last + 1).min(item_li.len()),
        arg_li[3..].iter().cloned(),
      );
      Ok(list_format(&item_li))
    }
    "lset" => {
      let name = arg_li.first().cloned().unwrap_or_default();
      let (bare, index) = split_name(&name);
      if arg_li.len() < 2 {
        return Some(Err(Control::Error(String::from("wrong # args: lset"))));
      }
      let mut item_li = match list_of(&interp.var_get(&bare, index.as_deref()).unwrap_or_default())
      {
        Ok(item_li) => item_li,
        Err(error) => return Some(Err(error)),
      };
      let pos = match index_slice(&arg_li[1], item_li.len()) {
        Ok(pos) => pos,
        Err(error) => return Some(Err(error)),
      };
      if pos < item_li.len() {
        item_li[pos] = arg_li.get(2).cloned().unwrap_or_default();
      }
      let value = list_format(&item_li);
      interp.var_set(&bare, index.as_deref(), value)
    }
    "lsearch" => cmd_lsearch(arg_li),
    "lsort" => cmd_lsort(arg_li),
    "lassign" => {
      let item_li = match list_of(arg_li.first().map(String::as_str).unwrap_or("")) {
        Ok(item_li) => item_li,
        Err(error) => return Some(Err(error)),
      };
      for (idx, name) in arg_li[1..].iter().enumerate() {
        let value = item_li.get(idx).cloned().unwrap_or_default();
        if let Err(error) = interp.var_set(name, None, value) {
          return Some(Err(error));
        }
      }
      let rest = if arg_li.len() > 1 && item_li.len() > arg_li.len() - 1 {
        item_li[arg_li.len() - 1..].to_vec()
      } else {
        Vec::new()
      };
      Ok(list_format(&rest))
    }
    "list" => Ok(list_format(arg_li)),
    "lrepeat" => {
      let cnt = match int_arg(arg_li.first().map(String::as_str).unwrap_or("0")) {
        Ok(cnt) => usize::try_from(cnt).unwrap_or(0),
        Err(error) => return Some(Err(error)),
      };
      let mut item_li = Vec::new();
      for _ in 0..cnt {
        item_li.extend(arg_li[1..].iter().cloned());
      }
      Ok(list_format(&item_li))
    }
    "concat" => {
      let mut item_li = Vec::new();
      for item in arg_li {
        match list_of(item) {
          Ok(list) => item_li.extend(list),
          Err(error) => return Some(Err(error)),
        }
      }
      Ok(list_format(&item_li))
    }
    "split" => {
      let text = arg_li.first().cloned().unwrap_or_default();
      let split_chars = arg_li.get(1).cloned();
      let item_li: Vec<String> = match split_chars {
        Some(chars) if chars.is_empty() => text.chars().map(String::from).collect(),
        Some(chars) => text
          .split(|ch| chars.contains(ch))
          .map(String::from)
          .collect(),
        None => text.chars().map(String::from).collect(),
      };
      Ok(list_format(&item_li))
    }
    "join" => {
      let item_li = match list_of(arg_li.first().map(String::as_str).unwrap_or("")) {
        Ok(item_li) => item_li,
        Err(error) => return Some(Err(error)),
      };
      Ok(item_li.join(arg_li.get(1).map(String::as_str).unwrap_or(" ")))
    }
    "string" => crate::string::cmd_string(arg_li),
    "format" => {
      let fmt = arg_li.first().cloned().unwrap_or_default();
      match format_text(&fmt, &arg_li[1..]) {
        Ok(text) => Ok(text),
        Err(error) => Err(Control::Error(error)),
      }
    }
    "array" => crate::dict::cmd_array(interp, arg_li),
    "dict" => crate::dict::cmd_dict(interp, arg_li),
    "info" => cmd_info(interp, arg_li),
    "expr" => {
      let text = arg_li.join(" ");
      match expr_arg(interp, &text) {
        Ok(value) => Ok(value.text()),
        Err(error) => Err(error),
      }
    }
    "subst" => {
      let text = arg_li.last().cloned().unwrap_or_default();
      subst_text_quoted(interp, &text, false)
    }
    "scan" => crate::string::cmd_scan(arg_li),
    "regexp" => crate::string::cmd_regexp(arg_li),
    "regsub" => crate::string::cmd_regsub(arg_li),
    "clock" => match arg_li.first().map(String::as_str).unwrap_or("seconds") {
      "milliseconds" => Ok(
        std::time::SystemTime::now()
          .duration_since(std::time::UNIX_EPOCH)
          .map(|dur| dur.as_millis().to_string())
          .unwrap_or_else(|_| String::from("0")),
      ),
      "seconds" => Ok(
        std::time::SystemTime::now()
          .duration_since(std::time::UNIX_EPOCH)
          .map(|dur| dur.as_secs().to_string())
          .unwrap_or_else(|_| String::from("0")),
      ),
      "microseconds" => Ok(
        std::time::SystemTime::now()
          .duration_since(std::time::UNIX_EPOCH)
          .map(|dur| dur.as_micros().to_string())
          .unwrap_or_else(|_| String::from("0")),
      ),
      _ => Ok(String::new()),
    },
    "after" => {
      if let Some(ms) = arg_li.first().and_then(|text| text.parse::<u64>().ok()) {
        std::thread::sleep(std::time::Duration::from_millis(ms));
      }
      Ok(String::new())
    }
    "puts" => Ok(String::new()),
    "pid" => Ok(String::from("1")),
    "file" => match arg_li.first().map(String::as_str).unwrap_or("") {
      "join" => Ok(arg_li[1..].join("/")),
      "dirname" => Ok(
        arg_li
          .get(1)
          .map(|text| {
            text
              .rsplit_once('/')
              .map_or(String::new(), |(head, _)| head.to_string())
          })
          .unwrap_or_default(),
      ),
      "tail" => Ok(
        arg_li
          .get(1)
          .map(|text| {
            text
              .rsplit_once('/')
              .map_or(text.clone(), |(_, tail)| tail.to_string())
          })
          .unwrap_or_default(),
      ),
      "extension" => Ok(
        arg_li
          .get(1)
          .map(|text| {
            text
              .rsplit_once('.')
              .map_or(String::new(), |(_, ext)| format!(".{ext}"))
          })
          .unwrap_or_default(),
      ),
      "rootname" => Ok(
        arg_li
          .get(1)
          .map(|text| {
            text
              .rsplit_once('.')
              .map_or(text.clone(), |(root, _)| root.to_string())
          })
          .unwrap_or_default(),
      ),
      "exists" | "isdirectory" => Ok(String::from("0")),
      "mkdir" | "delete" => Ok(String::new()),
      "attributes" => Ok(String::new()),
      other => Err(Control::Error(format!("unsupported file {other}"))),
    },
    _ => return None,
  };
  Some(result)
}
