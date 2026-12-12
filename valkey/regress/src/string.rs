//! Tcl string, scan and regular-expression commands.

use regex::Regex;

use crate::{
  builtin::{index_parse, index_slice, list_of},
  interp::{Control, int_arg},
  value::{glob_match, list_format, num_parse},
};

pub(crate) fn cmd_string(arg_li: &[String]) -> Result<String, Control> {
  let Some(sub) = arg_li.first().map(String::as_str) else {
    return Err(Control::Error(String::from("wrong # args: string")));
  };
  let value = arg_li.get(1).cloned().unwrap_or_default();
  match sub {
    "length" => Ok(value.chars().count().to_string()),
    "range" => {
      let len = value.chars().count();
      let first = index_slice(arg_li.get(2).map(String::as_str).unwrap_or("0"), len)?;
      let last = index_slice(arg_li.get(3).map(String::as_str).unwrap_or("-1"), len)?;
      Ok(
        value
          .chars()
          .skip(first)
          .take(last.saturating_sub(first) + 1)
          .collect(),
      )
    }
    "index" => {
      let len = value.chars().count();
      let idx = index_parse(arg_li.get(2).map(String::as_str).unwrap_or("0"), len)?;
      if idx < 0 {
        Ok(String::new())
      } else {
        Ok(
          value
            .chars()
            .nth(idx as usize)
            .map(String::from)
            .unwrap_or_default(),
        )
      }
    }
    "tolower" => Ok(value.to_lowercase()),
    "toupper" => Ok(value.to_uppercase()),
    "repeat" => {
      let cnt = int_arg(arg_li.get(2).map(String::as_str).unwrap_or("0"))?;
      Ok(value.repeat(usize::try_from(cnt).unwrap_or(0)))
    }
    "reverse" => Ok(value.chars().rev().collect()),
    "trim" => Ok(value.trim().to_string()),
    "trimleft" => Ok(value.trim_start().to_string()),
    "trimright" => Ok(value.trim_end().to_string()),
    "compare" => {
      let nocase = arg_li.iter().any(|item| item == "-nocase");
      let left = arg_li
        .get(arg_li.len().saturating_sub(2))
        .cloned()
        .unwrap_or_default();
      let right = arg_li.last().cloned().unwrap_or_default();
      let (left, right) = if nocase {
        (left.to_lowercase(), right.to_lowercase())
      } else {
        (left, right)
      };
      Ok(match left.cmp(&right) {
        std::cmp::Ordering::Less => String::from("-1"),
        std::cmp::Ordering::Equal => String::from("0"),
        std::cmp::Ordering::Greater => String::from("1"),
      })
    }
    "equal" => {
      let nocase = arg_li.iter().any(|item| item == "-nocase");
      let left = arg_li
        .get(arg_li.len().saturating_sub(2))
        .cloned()
        .unwrap_or_default();
      let right = arg_li.last().cloned().unwrap_or_default();
      let hit = if nocase {
        left.to_lowercase() == right.to_lowercase()
      } else {
        left == right
      };
      Ok(if hit {
        String::from("1")
      } else {
        String::from("0")
      })
    }
    "match" => {
      let nocase = arg_li.iter().any(|item| item == "-nocase");
      let pattern = arg_li
        .get(arg_li.len().saturating_sub(2))
        .cloned()
        .unwrap_or_default();
      let target = arg_li.last().cloned().unwrap_or_default();
      let hit = if nocase {
        glob_match(&pattern.to_lowercase(), &target.to_lowercase())
      } else {
        glob_match(&pattern, &target)
      };
      Ok(if hit {
        String::from("1")
      } else {
        String::from("0")
      })
    }
    "first" => {
      let needle = arg_li.get(1).cloned().unwrap_or_default();
      let hay = arg_li.get(2).cloned().unwrap_or_default();
      Ok(
        hay
          .find(&needle)
          .map_or(-1_i64, |idx| idx as i64)
          .to_string(),
      )
    }
    "last" => {
      let needle = arg_li.get(1).cloned().unwrap_or_default();
      let hay = arg_li.get(2).cloned().unwrap_or_default();
      Ok(
        hay
          .rfind(&needle)
          .map_or(-1_i64, |idx| idx as i64)
          .to_string(),
      )
    }
    "map" => {
      let mapping = list_of(arg_li.get(1).map(String::as_str).unwrap_or(""))?;
      let mut out = arg_li.get(2).cloned().unwrap_or_default();
      let mut idx = 0;
      while idx + 1 < mapping.len() {
        out = out.replace(&mapping[idx], &mapping[idx + 1]);
        idx += 2;
      }
      Ok(out)
    }
    "is" => {
      let kind = arg_li.get(1).map(String::as_str).unwrap_or("");
      let target = arg_li.get(2).cloned().unwrap_or_default();
      let hit = match kind {
        "integer" => target.trim().parse::<i64>().is_ok(),
        "double" => num_parse(&target).is_some(),
        "alpha" => !target.is_empty() && target.chars().all(|ch| ch.is_alphabetic()),
        "digit" => !target.is_empty() && target.chars().all(|ch| ch.is_ascii_digit()),
        "boolean" => matches!(target.as_str(), "0" | "1" | "true" | "false" | "yes" | "no"),
        _ => false,
      };
      Ok(if hit {
        String::from("1")
      } else {
        String::from("0")
      })
    }
    "replace" => {
      let len = value.chars().count();
      let first = index_slice(arg_li.get(2).map(String::as_str).unwrap_or("0"), len)?;
      let last = index_slice(arg_li.get(3).map(String::as_str).unwrap_or("-1"), len)?;
      let replacement = arg_li.get(4).cloned().unwrap_or_default();
      let prefix: String = value.chars().take(first).collect();
      let suffix: String = value.chars().skip(last + 1).collect();
      Ok(prefix + &replacement + &suffix)
    }
    "cat" => {
      let mut out = String::new();
      for item in &arg_li[1..] {
        out.push_str(item);
      }
      Ok(out)
    }
    _ => Err(Control::Error(format!("unknown string subcommand {sub}"))),
  }
}

pub(crate) fn cmd_scan(arg_li: &[String]) -> Result<String, Control> {
  let format = arg_li.first().cloned().unwrap_or_default();
  let input = arg_li.get(1).cloned().unwrap_or_default();
  let mut var_li = Vec::new();
  let mut fmt_at = 0;
  let mut in_at = 0;
  let ch_li: Vec<char> = format.chars().collect();
  let input_li: Vec<char> = input.chars().collect();
  while fmt_at < ch_li.len() {
    if ch_li[fmt_at] == '%' {
      fmt_at += 1;
      if ch_li.get(fmt_at) == Some(&'%') {
        fmt_at += 1;
        if input_li.get(in_at) == Some(&'%') {
          in_at += 1;
        }
        continue;
      }
      let mut suppress = false;
      if ch_li.get(fmt_at) == Some(&'*') {
        suppress = true;
        fmt_at += 1;
      }
      while ch_li.get(fmt_at).is_some_and(|ch| ch.is_ascii_digit()) {
        fmt_at += 1;
      }
      let Some(kind) = ch_li.get(fmt_at).copied() else {
        return Err(Control::Error(String::from("bad scan format")));
      };
      fmt_at += 1;
      while input_li.get(in_at).is_some_and(|ch| ch.is_whitespace()) {
        in_at += 1;
      }
      let begin = in_at;
      match kind {
        'd' | 'i' | 'x' | 'o' => {
          while input_li.get(in_at).is_some_and(|ch| {
            ch.is_ascii_digit() || matches!(ch, '-' | '+' | 'X' | 'x') || ch.is_ascii_hexdigit()
          }) {
            in_at += 1;
          }
        }
        'e'..='g' => {
          while input_li
            .get(in_at)
            .is_some_and(|ch| ch.is_ascii_digit() || matches!(ch, '-' | '+' | '.' | 'e' | 'E'))
          {
            in_at += 1;
          }
        }
        'c' => {
          if in_at < input_li.len() {
            in_at += 1;
          }
        }
        's' => {
          while input_li.get(in_at).is_some_and(|ch| !ch.is_whitespace()) {
            in_at += 1;
          }
        }
        _ => {
          return Err(Control::Error(format!(
            "unsupported scan conversion %{kind}"
          )));
        }
      }
      let field: String = input_li[begin..in_at].iter().collect();
      if !suppress {
        var_li.push(field);
      }
    } else {
      if input_li.get(in_at) == Some(&ch_li[fmt_at]) {
        in_at += 1;
      }
      fmt_at += 1;
    }
  }
  Ok(list_format(&var_li))
}

pub(crate) fn cmd_regexp(arg_li: &[String]) -> Result<String, Control> {
  let mut at = 0;
  let mut nocase = false;
  let mut inline = false;
  while at < arg_li.len() && arg_li[at].starts_with('-') {
    match arg_li[at].as_str() {
      "-nocase" => nocase = true,
      "-inline" => inline = true,
      "-all" => {}
      "--" => {
        at += 1;
        break;
      }
      _ => {
        return Err(Control::Error(format!(
          "unsupported regexp option {}",
          arg_li[at]
        )));
      }
    }
    at += 1;
  }
  let pattern = arg_li.get(at).cloned().unwrap_or_default();
  let value = arg_li.get(at + 1).cloned().unwrap_or_default();
  let re = Regex::new(&if nocase {
    format!("(?i){pattern}")
  } else {
    pattern
  })
  .map_err(|err| Control::Error(format!("invalid regexp: {err}")))?;
  if inline {
    let mut item_li = Vec::new();
    for capture in re.captures(&value).into_iter() {
      for idx in 0..capture.len() {
        item_li.push(
          capture
            .get(idx)
            .map_or(String::new(), |item| item.as_str().to_string()),
        );
      }
    }
    return Ok(list_format(&item_li));
  }
  Ok(if re.is_match(&value) {
    String::from("1")
  } else {
    String::from("0")
  })
}

pub(crate) fn cmd_regsub(arg_li: &[String]) -> Result<String, Control> {
  let mut at = 0;
  let mut nocase = false;
  let mut all = false;
  while at < arg_li.len() && arg_li[at].starts_with('-') {
    match arg_li[at].as_str() {
      "-nocase" => nocase = true,
      "-all" => all = true,
      "--" => {
        at += 1;
        break;
      }
      _ => {
        return Err(Control::Error(format!(
          "unsupported regsub option {}",
          arg_li[at]
        )));
      }
    }
    at += 1;
  }
  let pattern = arg_li.get(at).cloned().unwrap_or_default();
  let value = arg_li.get(at + 1).cloned().unwrap_or_default();
  let replacement = arg_li.get(at + 2).cloned().unwrap_or_default();
  let re = Regex::new(&if nocase {
    format!("(?i){pattern}")
  } else {
    pattern
  })
  .map_err(|err| Control::Error(format!("invalid regexp: {err}")))?;
  let count = if all { 0 } else { 1 };
  Ok(
    re.replacen(&value, count, replacement.as_str())
      .into_owned(),
  )
}
