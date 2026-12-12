//! Tcl value, list, glob and format helpers.
//!
//! Values are one-byte-per-character strings: each byte of a RESP bulk string
//! becomes one `char` in `0..=255`, which keeps `\0` and `\xFF` binary safe
//! while list and string operations stay simple.

/// Decodes raw wire bytes into a Tcl value.
#[must_use]
pub fn bytes_to_text(raw: &[u8]) -> String {
  raw.iter().map(|byte| char::from(*byte)).collect()
}

/// Encodes a Tcl value into raw wire bytes.
#[must_use]
pub fn text_to_bytes(text: &str) -> Vec<u8> {
  let mut out = Vec::with_capacity(text.len());
  for ch in text.chars() {
    let code = ch as u32;
    if code <= 0xFF {
      out.push(code as u8);
    } else {
      let mut buf = [0_u8; 4];
      out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
    }
  }
  out
}

/// Parsed numeric value.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Num {
  /// Integer operand.
  Int(i64),
  /// Floating-point operand.
  Float(f64),
}

impl Num {
  /// Floating-point view of the value.
  #[must_use]
  pub fn as_f64(self) -> f64 {
    match self {
      Self::Int(value) => value as f64,
      Self::Float(value) => value,
    }
  }
}

/// Parses a Tcl numeric literal.
#[must_use]
pub fn num_parse(text: &str) -> Option<Num> {
  let value = text.trim();
  if value.is_empty() {
    return None;
  }
  if let Ok(int) = value.parse::<i64>() {
    return Some(Num::Int(int));
  }
  if let Some(hex) = value
    .strip_prefix("0x")
    .or_else(|| value.strip_prefix("0X"))
    && let Ok(int) = i64::from_str_radix(hex, 16)
  {
    return Some(Num::Int(int));
  }
  if let Ok(float) = value.parse::<f64>()
    && (float.is_finite() || float.is_nan())
  {
    return Some(Num::Float(float));
  }
  None
}

/// Formats a floating-point value the way Tcl does for an expression result.
#[must_use]
pub fn float_text(value: f64) -> String {
  if value.is_nan() {
    return String::from("NaN");
  }
  if value.is_infinite() {
    return if value.is_sign_negative() {
      String::from("-Inf")
    } else {
      String::from("Inf")
    };
  }
  if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
    return format!("{value:.1}");
  }
  format!("{value}")
}

/// Formats a RESP3 double reply; a whole double keeps one decimal digit.
#[must_use]
pub fn double_text(value: f64) -> String {
  if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
    format!("{value:.1}")
  } else {
    format!("{value}")
  }
}

/// Interprets a Tcl boolean.
///
/// # Errors
///
/// Returns an error when the value is neither numeric nor a boolean word.
pub fn truthy(text: &str) -> Result<bool, String> {
  if let Some(num) = num_parse(text) {
    return Ok(num.as_f64() != 0.0);
  }
  match text {
    "true" => Ok(true),
    "false" => Ok(false),
    _ => Err(format!("expected boolean value, got {text:?}")),
  }
}

fn is_space(ch: char) -> bool {
  matches!(ch, ' ' | '\t' | '\n' | '\r')
}

pub fn escape_read(text: &[char], at: usize) -> (String, usize) {
  let Some(ch) = text.get(at + 1).copied() else {
    return (String::from("\\"), at + 1);
  };
  match ch {
    '\n' => {
      let mut next = at + 2;
      while text
        .get(next)
        .is_some_and(|item| matches!(item, ' ' | '\t'))
      {
        next += 1;
      }
      (String::from(" "), next)
    }
    'n' => (String::from("\n"), at + 2),
    'r' => (String::from("\r"), at + 2),
    't' => (String::from("\t"), at + 2),
    'a' => (String::from("\x07"), at + 2),
    'b' => (String::from("\x08"), at + 2),
    'f' => (String::from("\x0c"), at + 2),
    'v' => (String::from("\x0b"), at + 2),
    'x' | 'u' | 'U' => {
      let width = match ch {
        'x' => 2,
        'u' => 4,
        _ => 8,
      };
      let mut digits = String::new();
      let mut idx = at + 2;
      while digits.len() < width {
        let Some(next) = text.get(idx).copied() else {
          break;
        };
        if !next.is_ascii_hexdigit() {
          break;
        }
        digits.push(next);
        idx += 1;
      }
      if digits.is_empty() {
        return (String::from("x"), at + 2);
      }
      let code = u32::from_str_radix(&digits, 16).unwrap_or(0);
      (char::from_u32(code).unwrap_or('\u{fffd}').to_string(), idx)
    }
    '0'..='7' => {
      let mut digits = String::new();
      let mut idx = at + 1;
      while digits.len() < 3 {
        let Some(next) = text.get(idx).copied() else {
          break;
        };
        if !matches!(next, '0'..='7') {
          break;
        }
        digits.push(next);
        idx += 1;
      }
      let code = u32::from_str_radix(&digits, 8).unwrap_or(0) & 0xFF;
      (char::from(code as u8).to_string(), idx)
    }
    _ => (ch.to_string(), at + 2),
  }
}

/// Parses one Tcl list into its element strings.
///
/// # Errors
///
/// Returns an error on unbalanced braces or quotes.
pub fn list_parse(text: &str) -> Result<Vec<String>, String> {
  let ch_li: Vec<char> = text.chars().collect();
  let mut item_li = Vec::new();
  let mut at = 0;
  loop {
    while ch_li.get(at).is_some_and(|ch| is_space(*ch)) {
      at += 1;
    }
    if at >= ch_li.len() {
      return Ok(item_li);
    }
    let mut item = String::new();
    if ch_li.get(at) == Some(&'{') {
      let mut depth = 1;
      at += 1;
      while at < ch_li.len() && depth > 0 {
        let ch = ch_li[at];
        if ch == '\\' && ch_li.get(at + 1) == Some(&'\n') {
          let (value, next) = escape_read(&ch_li, at);
          item.push_str(&value);
          at = next;
          continue;
        }
        if ch == '{' {
          depth += 1;
        } else if ch == '}' {
          depth -= 1;
          if depth == 0 {
            at += 1;
            break;
          }
        }
        item.push(ch);
        at += 1;
      }
      if depth > 0 {
        return Err(format!("unbalanced braces in list {text:?}"));
      }
    } else if ch_li.get(at) == Some(&'"') {
      at += 1;
      while at < ch_li.len() && ch_li[at] != '"' {
        if ch_li[at] == '\\' {
          let (value, next) = escape_read(&ch_li, at);
          item.push_str(&value);
          at = next;
        } else {
          item.push(ch_li[at]);
          at += 1;
        }
      }
      if at >= ch_li.len() {
        return Err(format!("unbalanced quote in list {text:?}"));
      }
      at += 1;
    } else {
      while at < ch_li.len() && !is_space(ch_li[at]) {
        if ch_li[at] == '\\' {
          let (value, next) = escape_read(&ch_li, at);
          item.push_str(&value);
          at = next;
        } else {
          item.push(ch_li[at]);
          at += 1;
        }
      }
    }
    item_li.push(item);
  }
}

fn brace_balanced(text: &str) -> bool {
  let mut depth = 0_i32;
  let mut escaped = false;
  for ch in text.chars() {
    if escaped {
      escaped = false;
      continue;
    }
    if ch == '\\' {
      escaped = true;
      continue;
    }
    if ch == '{' {
      depth += 1;
    } else if ch == '}' {
      depth -= 1;
      if depth < 0 {
        return false;
      }
    }
  }
  depth == 0
}

fn bare_ok(item: &str) -> bool {
  !item.is_empty()
    && !item.starts_with('#')
    && !item.chars().any(|ch| {
      matches!(
        ch,
        ' ' | '\t' | '\n' | '\r' | '{' | '}' | '"' | '\\' | ';' | '[' | ']' | '$'
      )
    })
}

/// Formats one list element the way Tcl's `list` command does.
#[must_use]
pub fn list_item_format(item: &str) -> String {
  if item.is_empty() {
    return String::from("{}");
  }
  if bare_ok(item) {
    return item.to_string();
  }
  if brace_balanced(item) && !item.ends_with('\\') && !item.contains('\n') && !item.contains('\r') {
    return format!("{{{item}}}");
  }
  let mut out = String::new();
  for ch in item.chars() {
    if matches!(
      ch,
      ' ' | '\t' | '\n' | '\r' | '{' | '}' | '"' | '\\' | ';' | '[' | ']' | '$'
    ) {
      out.push('\\');
    }
    out.push(ch);
  }
  out
}

/// Formats a Tcl list.
#[must_use]
pub fn list_format(item_li: &[String]) -> String {
  item_li
    .iter()
    .map(|item| list_item_format(item))
    .collect::<Vec<_>>()
    .join(" ")
}

fn glob_match_at(pattern: &[char], value: &[char], pat_at: usize, val_at: usize) -> bool {
  if pat_at >= pattern.len() {
    return val_at >= value.len();
  }
  match pattern[pat_at] {
    '*' => {
      let mut next = val_at;
      loop {
        if glob_match_at(pattern, value, pat_at + 1, next) {
          return true;
        }
        if next >= value.len() {
          return false;
        }
        next += 1;
      }
    }
    '?' => val_at < value.len() && glob_match_at(pattern, value, pat_at + 1, val_at + 1),
    '\\' => {
      let Some(literal) = pattern.get(pat_at + 1).copied() else {
        return val_at < value.len() && value[val_at] == '\\';
      };
      val_at < value.len()
        && value[val_at] == literal
        && glob_match_at(pattern, value, pat_at + 2, val_at + 1)
    }
    '[' => {
      if val_at >= value.len() {
        return false;
      }
      let mut idx = pat_at + 1;
      let negate = pattern.get(idx) == Some(&'^');
      if negate {
        idx += 1;
      }
      let mut hit = false;
      let mut closed = false;
      while idx < pattern.len() {
        if pattern[idx] == ']' {
          closed = true;
          idx += 1;
          break;
        }
        let low = pattern[idx];
        if pattern.get(idx + 1) == Some(&'-') && pattern.get(idx + 2).is_some() {
          let high = pattern[idx + 2];
          if value[val_at] >= low && value[val_at] <= high {
            hit = true;
          }
          idx += 3;
        } else {
          if value[val_at] == low {
            hit = true;
          }
          idx += 1;
        }
      }
      if !closed {
        return false;
      }
      hit != negate && glob_match_at(pattern, value, idx, val_at + 1)
    }
    literal => {
      val_at < value.len()
        && value[val_at] == literal
        && glob_match_at(pattern, value, pat_at + 1, val_at + 1)
    }
  }
}

/// Tcl glob match used by `string match` and assertion patterns.
#[must_use]
pub fn glob_match(pattern: &str, value: &str) -> bool {
  let pat_li: Vec<char> = pattern.chars().collect();
  let val_li: Vec<char> = value.chars().collect();
  glob_match_at(&pat_li, &val_li, 0, 0)
}

/// Formats one value with a Tcl `format` specification subset.
///
/// # Errors
///
/// Returns an error for an unsupported conversion or a non-numeric argument.
pub fn format_text(fmt: &str, arg_li: &[String]) -> Result<String, String> {
  let ch_li: Vec<char> = fmt.chars().collect();
  let mut out = String::new();
  let mut at = 0;
  let mut arg_at = 0;
  while at < ch_li.len() {
    let ch = ch_li[at];
    if ch != '%' {
      out.push(ch);
      at += 1;
      continue;
    }
    if ch_li.get(at + 1) == Some(&'%') {
      out.push('%');
      at += 2;
      continue;
    }
    let begin = at;
    at += 1;
    let mut flag = String::new();
    while ch_li
      .get(at)
      .is_some_and(|item| matches!(item, '-' | '+' | ' ' | '0' | '#'))
    {
      flag.push(ch_li[at]);
      at += 1;
    }
    let mut width_text = String::new();
    while ch_li.get(at).is_some_and(char::is_ascii_digit) {
      width_text.push(ch_li[at]);
      at += 1;
    }
    let mut precision = None;
    if ch_li.get(at) == Some(&'.') {
      at += 1;
      let mut text = String::new();
      while ch_li.get(at).is_some_and(char::is_ascii_digit) {
        text.push(ch_li[at]);
        at += 1;
      }
      precision = Some(
        text
          .parse::<usize>()
          .map_err(|_| String::from("bad precision"))?,
      );
    }
    let Some(kind) = ch_li.get(at).copied() else {
      return Err(format!("unfinished format at {begin}"));
    };
    at += 1;
    let arg = arg_li
      .get(arg_at)
      .ok_or_else(|| String::from("format needs more arguments"))?;
    arg_at += 1;
    let mut text = match kind {
      'd' | 'i' => arg
        .trim()
        .parse::<i64>()
        .map_err(|_| format!("expected integer, got {arg:?}"))?
        .to_string(),
      'u' => arg
        .trim()
        .parse::<i64>()
        .map_err(|_| format!("expected integer, got {arg:?}"))?
        .to_string(),
      'o' => format!(
        "{:o}",
        arg
          .trim()
          .parse::<i64>()
          .map_err(|_| format!("expected integer, got {arg:?}"))?
      ),
      'x' => format!(
        "{:x}",
        arg
          .trim()
          .parse::<i64>()
          .map_err(|_| format!("expected integer, got {arg:?}"))?
      ),
      'X' => format!(
        "{:X}",
        arg
          .trim()
          .parse::<i64>()
          .map_err(|_| format!("expected integer, got {arg:?}"))?
      ),
      'c' => {
        let code = arg
          .trim()
          .parse::<u32>()
          .map_err(|_| format!("expected integer, got {arg:?}"))?;
        char::from_u32(code).unwrap_or('\u{fffd}').to_string()
      }
      's' => arg.clone(),
      'q' => list_item_format(arg),
      'f' | 'F' => {
        let value = arg
          .trim()
          .parse::<f64>()
          .map_err(|_| format!("expected number, got {arg:?}"))?;
        format!("{:.*}", precision.unwrap_or(6), value)
      }
      'e' | 'E' => {
        let value = arg
          .trim()
          .parse::<f64>()
          .map_err(|_| format!("expected number, got {arg:?}"))?;
        let text = format!("{:.*e}", precision.unwrap_or(6), value);
        if kind == 'E' {
          text.to_uppercase()
        } else {
          text
        }
      }
      'g' | 'G' => {
        let value = arg
          .trim()
          .parse::<f64>()
          .map_err(|_| format!("expected number, got {arg:?}"))?;
        let text = format!("{value}");
        if kind == 'G' {
          text.to_uppercase()
        } else {
          text
        }
      }
      _ => return Err(format!("unsupported format conversion %{kind}")),
    };
    let width = width_text.parse::<usize>().unwrap_or(0);
    if width > text.len() {
      let fill = if flag.contains('0') { '0' } else { ' ' };
      let pad: String = std::iter::repeat_n(fill, width - text.len()).collect();
      if flag.contains('-') {
        text.push_str(&pad);
      } else {
        text = pad + &text;
      }
    }
    out.push_str(&text);
  }
  Ok(out)
}
