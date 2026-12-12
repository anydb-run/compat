//! Tcl expression evaluation for the replay runtime.
//!
//! `expr` substitutes variables and command substitutions, then parses the
//! resulting text with the standard Tcl precedence table. The implementation
//! covers the numeric, string, comparison, membership and ternary operators
//! used by the upstream unit tests.

use crate::{
  interp::{Control, Interp},
  tcl::parse_script,
  value::{float_text, list_parse, num_parse, truthy},
};

/// One expression operand.
#[derive(Debug, Clone, PartialEq)]
pub enum ExprValue {
  /// Integer operand.
  Int(i64),
  /// Floating-point operand.
  Float(f64),
  /// Boolean operand.
  Bool(bool),
  /// String operand.
  Str(String),
}

impl ExprValue {
  /// Renders the operand as a Tcl string.
  #[must_use]
  pub fn text(&self) -> String {
    match self {
      Self::Int(value) => value.to_string(),
      Self::Float(value) => float_text(*value),
      Self::Bool(value) => {
        if *value {
          String::from("1")
        } else {
          String::from("0")
        }
      }
      Self::Str(text) => text.clone(),
    }
  }

  fn numeric(&self) -> Result<f64, Control> {
    match self {
      Self::Int(value) => Ok(*value as f64),
      Self::Float(value) => Ok(*value),
      Self::Bool(value) => Ok(if *value { 1.0 } else { 0.0 }),
      Self::Str(text) => num_parse(text)
        .map(|num| num.as_f64())
        .ok_or_else(|| Control::Error(format!("expected numeric operand, got {text:?}"))),
    }
  }

  fn is_int_like(&self) -> bool {
    match self {
      Self::Int(_) | Self::Bool(_) => true,
      Self::Str(text) => text.trim().parse::<i64>().is_ok(),
      Self::Float(_) => false,
    }
  }

  fn integer(&self) -> Result<i64, Control> {
    match self {
      Self::Int(value) => Ok(*value),
      Self::Bool(value) => Ok(i64::from(*value)),
      Self::Float(value) if value.fract() == 0.0 => Ok(*value as i64),
      Self::Str(text) => text
        .trim()
        .parse::<i64>()
        .map_err(|_| Control::Error(format!("expected integer, got {text:?}"))),
      Self::Float(_) => Err(Control::Error(String::from("expected integer"))),
    }
  }

  pub(crate) fn truthy(&self) -> Result<bool, Control> {
    match self {
      Self::Bool(value) => Ok(*value),
      Self::Int(value) => Ok(*value != 0),
      Self::Float(value) => Ok(*value != 0.0),
      Self::Str(text) => truthy(text).map_err(Control::Error),
    }
  }
}

#[derive(Debug, Clone, PartialEq)]
enum Tok {
  Num(ExprValue),
  Str(String),
  Ident(String),
  Op(String),
  End,
}

fn tokenize(text: &str) -> Result<Vec<Tok>, Control> {
  let ch_li: Vec<char> = text.chars().collect();
  let mut token_li = Vec::new();
  let mut at = 0;
  while at < ch_li.len() {
    let ch = ch_li[at];
    if ch.is_whitespace() {
      at += 1;
      continue;
    }
    if ch == '"' {
      let mut value = String::new();
      at += 1;
      while at < ch_li.len() && ch_li[at] != '"' {
        if ch_li[at] == '\\' && at + 1 < ch_li.len() {
          value.push(ch_li[at + 1]);
          at += 2;
        } else {
          value.push(ch_li[at]);
          at += 1;
        }
      }
      if at >= ch_li.len() {
        return Err(Control::Error(String::from(
          "unterminated expression string",
        )));
      }
      at += 1;
      token_li.push(Tok::Str(value));
      continue;
    }
    if ch == '{' {
      let mut depth = 1;
      let mut value = String::new();
      at += 1;
      while at < ch_li.len() && depth > 0 {
        if ch_li[at] == '{' {
          depth += 1;
        } else if ch_li[at] == '}' {
          depth -= 1;
          if depth == 0 {
            at += 1;
            break;
          }
        }
        value.push(ch_li[at]);
        at += 1;
      }
      token_li.push(Tok::Str(value));
      continue;
    }
    if ch.is_ascii_digit() || (ch == '.' && ch_li.get(at + 1).is_some_and(char::is_ascii_digit)) {
      let begin = at;
      while at < ch_li.len()
        && (ch_li[at].is_ascii_alphanumeric() || matches!(ch_li[at], '.' | '+' | '-' | 'x' | 'X'))
      {
        if matches!(ch_li[at], '+' | '-') && at > begin && !matches!(ch_li[at - 1], 'e' | 'E') {
          break;
        }
        at += 1;
      }
      let raw: String = ch_li[begin..at].iter().collect();
      if let Some(num) = num_parse(&raw) {
        token_li.push(Tok::Num(match num {
          crate::value::Num::Int(value) => ExprValue::Int(value),
          crate::value::Num::Float(value) => ExprValue::Float(value),
        }));
      } else {
        return Err(Control::Error(format!("invalid number {raw:?}")));
      }
      continue;
    }
    if ch.is_ascii_alphabetic() || ch == '_' {
      let begin = at;
      while at < ch_li.len() && (ch_li[at].is_ascii_alphanumeric() || ch_li[at] == '_') {
        at += 1;
      }
      let ident: String = ch_li[begin..at].iter().collect();
      token_li.push(Tok::Ident(ident));
      continue;
    }
    let two: String = ch_li[at..(at + 2).min(ch_li.len())].iter().collect();
    if matches!(
      two.as_str(),
      "**" | "<<" | ">>" | "<=" | ">=" | "==" | "!=" | "&&" | "||"
    ) {
      token_li.push(Tok::Op(two));
      at += 2;
      continue;
    }
    if "+-*/%<>!~&|^?:()".contains(ch) {
      token_li.push(Tok::Op(ch.to_string()));
      at += 1;
      continue;
    }
    return Err(Control::Error(format!(
      "unexpected expression character {ch:?}"
    )));
  }
  token_li.push(Tok::End);
  Ok(token_li)
}

struct Parser {
  token_li: Vec<Tok>,
  at: usize,
}

impl Parser {
  fn peek(&self) -> &Tok {
    self.token_li.get(self.at).unwrap_or(&Tok::End)
  }

  fn next(&mut self) -> Tok {
    let token = self.token_li.get(self.at).cloned().unwrap_or(Tok::End);
    self.at += 1;
    token
  }

  fn expect(&mut self, value: &str) -> Result<(), Control> {
    if self.peek() == &Tok::Op(value.to_string()) {
      self.at += 1;
      Ok(())
    } else {
      Err(Control::Error(format!("expected {value}")))
    }
  }

  fn parse(&mut self) -> Result<ExprValue, Control> {
    let value = self.parse_ternary()?;
    if self.peek() != &Tok::End {
      return Err(Control::Error(format!(
        "trailing expression token {:?}",
        self.peek()
      )));
    }
    Ok(value)
  }

  fn parse_primary(&mut self) -> Result<ExprValue, Control> {
    match self.next() {
      Tok::Num(value) => Ok(value),
      Tok::Str(text) => Ok(ExprValue::Str(text)),
      Tok::Op(op) if op == "(" => {
        let value = self.parse_ternary()?;
        self.expect(")")?;
        Ok(value)
      }
      Tok::Op(op) if op == "-" => {
        let value = self.parse_primary()?;
        if value.is_int_like() {
          Ok(ExprValue::Int(value.integer()?.wrapping_neg()))
        } else {
          Ok(ExprValue::Float(-value.numeric()?))
        }
      }
      Tok::Op(op) if op == "+" => self.parse_primary(),
      Tok::Op(op) if op == "!" => Ok(ExprValue::Bool(!self.parse_primary()?.truthy()?)),
      Tok::Op(op) if op == "~" => Ok(ExprValue::Int(!self.parse_primary()?.integer()?)),
      Tok::Ident(name) => {
        if self.peek() == &Tok::Op(String::from("(")) {
          self.at += 1;
          let mut arg_li = Vec::new();
          if self.peek() != &Tok::Op(String::from(")")) {
            arg_li.push(self.parse_ternary()?);
            while self.peek() == &Tok::Op(String::from(",")) {
              self.at += 1;
              arg_li.push(self.parse_ternary()?);
            }
          }
          self.expect(")")?;
          return self.call_function(&name, &arg_li);
        }
        match name.as_str() {
          "true" => Ok(ExprValue::Bool(true)),
          "false" => Ok(ExprValue::Bool(false)),
          "Inf" => Ok(ExprValue::Float(f64::INFINITY)),
          "NaN" => Ok(ExprValue::Float(f64::NAN)),
          _ => Ok(ExprValue::Str(name)),
        }
      }
      other => Err(Control::Error(format!(
        "unexpected expression token {other:?}"
      ))),
    }
  }

  fn call_function(&mut self, name: &str, arg_li: &[ExprValue]) -> Result<ExprValue, Control> {
    let num = |idx: usize| -> Result<f64, Control> {
      arg_li
        .get(idx)
        .ok_or_else(|| Control::Error(format!("{name} needs more arguments")))?
        .numeric()
    };
    match name {
      "int" => Ok(ExprValue::Int(num(0)? as i64)),
      "double" => Ok(ExprValue::Float(num(0)?)),
      "abs" => Ok(ExprValue::Float(num(0)?.abs())),
      "round" => Ok(ExprValue::Int(num(0)?.round() as i64)),
      "rand" => Ok(ExprValue::Float(0.5)),
      "srand" => Ok(ExprValue::Float(num(0)?)),
      "min" => {
        let mut value = num(0)?;
        for idx in 1..arg_li.len() {
          value = value.min(num(idx)?);
        }
        Ok(ExprValue::Float(value))
      }
      "max" => {
        let mut value = num(0)?;
        for idx in 1..arg_li.len() {
          value = value.max(num(idx)?);
        }
        Ok(ExprValue::Float(value))
      }
      "pow" => Ok(ExprValue::Float(num(0)?.powf(num(1)?))),
      "sqrt" => Ok(ExprValue::Float(num(0)?.sqrt())),
      "floor" => Ok(ExprValue::Float(num(0)?.floor())),
      "ceil" => Ok(ExprValue::Float(num(0)?.ceil())),
      "log" => Ok(ExprValue::Float(num(0)?.ln())),
      "exp" => Ok(ExprValue::Float(num(0)?.exp())),
      "sin" => Ok(ExprValue::Float(num(0)?.sin())),
      "cos" => Ok(ExprValue::Float(num(0)?.cos())),
      "tan" => Ok(ExprValue::Float(num(0)?.tan())),
      "atan" => Ok(ExprValue::Float(num(0)?.atan())),
      "atan2" => Ok(ExprValue::Float(num(0)?.atan2(num(1)?))),
      "hypot" => Ok(ExprValue::Float(num(0)?.hypot(num(1)?))),
      "fmod" => Ok(ExprValue::Float(num(0)? % num(1)?)),
      _ => Err(Control::Error(format!(
        "unknown expression function {name}"
      ))),
    }
  }

  fn parse_power(&mut self) -> Result<ExprValue, Control> {
    let mut left = self.parse_primary()?;
    while self.peek() == &Tok::Op(String::from("**")) {
      self.at += 1;
      left = apply_binary("**", left, self.parse_primary()?)?;
    }
    Ok(left)
  }

  fn parse_mul(&mut self) -> Result<ExprValue, Control> {
    let mut left = self.parse_power()?;
    loop {
      let op = match self.peek() {
        Tok::Op(op) if matches!(op.as_str(), "*" | "/" | "%") => op.clone(),
        _ => return Ok(left),
      };
      self.at += 1;
      left = apply_binary(&op, left, self.parse_power()?)?;
    }
  }

  fn parse_add(&mut self) -> Result<ExprValue, Control> {
    let mut left = self.parse_mul()?;
    loop {
      let op = match self.peek() {
        Tok::Op(op) if matches!(op.as_str(), "+" | "-") => op.clone(),
        _ => return Ok(left),
      };
      self.at += 1;
      left = apply_binary(&op, left, self.parse_mul()?)?;
    }
  }

  fn parse_shift(&mut self) -> Result<ExprValue, Control> {
    let mut left = self.parse_add()?;
    loop {
      let op = match self.peek() {
        Tok::Op(op) if matches!(op.as_str(), "<<" | ">>") => op.clone(),
        _ => return Ok(left),
      };
      self.at += 1;
      left = apply_binary(&op, left, self.parse_add()?)?;
    }
  }

  fn parse_rel(&mut self) -> Result<ExprValue, Control> {
    let mut left = self.parse_shift()?;
    loop {
      let op = match self.peek() {
        Tok::Op(op) if matches!(op.as_str(), "<" | "<=" | ">" | ">=") => op.clone(),
        _ => return Ok(left),
      };
      self.at += 1;
      left = apply_binary(&op, left, self.parse_shift()?)?;
    }
  }

  fn parse_eq(&mut self) -> Result<ExprValue, Control> {
    let mut left = self.parse_rel()?;
    loop {
      let op = match self.peek() {
        Tok::Op(op) if matches!(op.as_str(), "==" | "!=") => op.clone(),
        _ => return Ok(left),
      };
      self.at += 1;
      left = apply_binary(&op, left, self.parse_rel()?)?;
    }
  }

  fn parse_string_eq(&mut self) -> Result<ExprValue, Control> {
    let mut left = self.parse_eq()?;
    loop {
      let op = match self.peek() {
        Tok::Ident(op) if matches!(op.as_str(), "eq" | "ne") => op.clone(),
        _ => return Ok(left),
      };
      self.at += 1;
      left = apply_binary(&op, left, self.parse_eq()?)?;
    }
  }

  fn parse_membership(&mut self) -> Result<ExprValue, Control> {
    let mut left = self.parse_string_eq()?;
    loop {
      let op = match self.peek() {
        Tok::Ident(op) if matches!(op.as_str(), "in" | "ni") => op.clone(),
        _ => return Ok(left),
      };
      self.at += 1;
      left = apply_binary(&op, left, self.parse_string_eq()?)?;
    }
  }

  fn parse_bit_and(&mut self) -> Result<ExprValue, Control> {
    let mut left = self.parse_membership()?;
    while self.peek() == &Tok::Op(String::from("&")) {
      self.at += 1;
      left = apply_binary("&", left, self.parse_membership()?)?;
    }
    Ok(left)
  }

  fn parse_bit_xor(&mut self) -> Result<ExprValue, Control> {
    let mut left = self.parse_bit_and()?;
    while self.peek() == &Tok::Op(String::from("^")) {
      self.at += 1;
      left = apply_binary("^", left, self.parse_bit_and()?)?;
    }
    Ok(left)
  }

  fn parse_bit_or(&mut self) -> Result<ExprValue, Control> {
    let mut left = self.parse_bit_xor()?;
    while self.peek() == &Tok::Op(String::from("|")) {
      self.at += 1;
      left = apply_binary("|", left, self.parse_bit_xor()?)?;
    }
    Ok(left)
  }

  fn parse_and(&mut self) -> Result<ExprValue, Control> {
    let mut left = self.parse_bit_or()?;
    while self.peek() == &Tok::Op(String::from("&&")) {
      self.at += 1;
      let right = self.parse_bit_or()?;
      left = ExprValue::Bool(left.truthy()? && right.truthy()?);
    }
    Ok(left)
  }

  fn parse_or(&mut self) -> Result<ExprValue, Control> {
    let mut left = self.parse_and()?;
    while self.peek() == &Tok::Op(String::from("||")) {
      self.at += 1;
      let right = self.parse_and()?;
      left = ExprValue::Bool(left.truthy()? || right.truthy()?);
    }
    Ok(left)
  }

  fn parse_ternary(&mut self) -> Result<ExprValue, Control> {
    let cond = self.parse_or()?;
    if self.peek() != &Tok::Op(String::from("?")) {
      return Ok(cond);
    }
    self.at += 1;
    let yes = self.parse_ternary()?;
    self.expect(":")?;
    let no = self.parse_ternary()?;
    if cond.truthy()? { Ok(yes) } else { Ok(no) }
  }
}

fn compare(left: &ExprValue, right: &ExprValue) -> std::cmp::Ordering {
  let left_num = num_parse(&left.text());
  let right_num = num_parse(&right.text());
  if let (Some(left_num), Some(right_num)) = (left_num, right_num) {
    return left_num
      .as_f64()
      .partial_cmp(&right_num.as_f64())
      .unwrap_or(std::cmp::Ordering::Equal);
  }
  left.text().cmp(&right.text())
}

fn apply_binary(op: &str, left: ExprValue, right: ExprValue) -> Result<ExprValue, Control> {
  match op {
    "&&" => Ok(ExprValue::Bool(left.truthy()? && right.truthy()?)),
    "||" => Ok(ExprValue::Bool(left.truthy()? || right.truthy()?)),
    "eq" => Ok(ExprValue::Bool(left.text() == right.text())),
    "ne" => Ok(ExprValue::Bool(left.text() != right.text())),
    "in" => Ok(ExprValue::Bool(
      list_parse(&right.text())
        .map_err(Control::Error)?
        .contains(&left.text()),
    )),
    "ni" => Ok(ExprValue::Bool(
      !list_parse(&right.text())
        .map_err(Control::Error)?
        .contains(&left.text()),
    )),
    "==" => Ok(ExprValue::Bool(
      compare(&left, &right) == std::cmp::Ordering::Equal,
    )),
    "!=" => Ok(ExprValue::Bool(
      compare(&left, &right) != std::cmp::Ordering::Equal,
    )),
    "<" => Ok(ExprValue::Bool(
      compare(&left, &right) == std::cmp::Ordering::Less,
    )),
    "<=" => Ok(ExprValue::Bool(
      compare(&left, &right) != std::cmp::Ordering::Greater,
    )),
    ">" => Ok(ExprValue::Bool(
      compare(&left, &right) == std::cmp::Ordering::Greater,
    )),
    ">=" => Ok(ExprValue::Bool(
      compare(&left, &right) != std::cmp::Ordering::Less,
    )),
    "+" | "-" | "*" | "/" | "%" | "**" | "<<" | ">>" | "&" | "|" | "^" => {
      let both_int = left.is_int_like() && right.is_int_like();
      if both_int {
        let left_int = left.integer()?;
        let right_int = right.integer()?;
        let value = match op {
          "+" => left_int.wrapping_add(right_int),
          "-" => left_int.wrapping_sub(right_int),
          "*" => left_int.wrapping_mul(right_int),
          "/" => {
            if right_int == 0 {
              return Err(Control::Error(String::from("divide by zero")));
            }
            left_int / right_int
          }
          "%" => {
            if right_int == 0 {
              return Err(Control::Error(String::from("divide by zero")));
            }
            left_int % right_int
          }
          "**" => left_int.wrapping_pow(u32::try_from(right_int).unwrap_or(0)),
          "<<" => left_int.wrapping_shl(u32::try_from(right_int).unwrap_or(0)),
          ">>" => left_int.wrapping_shr(u32::try_from(right_int).unwrap_or(0)),
          "&" => left_int & right_int,
          "|" => left_int | right_int,
          "^" => left_int ^ right_int,
          _ => return Err(Control::Error(String::from("unknown operator"))),
        };
        return Ok(ExprValue::Int(value));
      }
      let left_num = left.numeric()?;
      let right_num = right.numeric()?;
      let value = match op {
        "+" => left_num + right_num,
        "-" => left_num - right_num,
        "*" => left_num * right_num,
        "/" => left_num / right_num,
        "%" => left_num % right_num,
        "**" => left_num.powf(right_num),
        "<<" => ((left_num as i64) << (right_num as u32)) as f64,
        ">>" => ((left_num as i64) >> (right_num as u32)) as f64,
        "&" => ((left_num as i64) & (right_num as i64)) as f64,
        "|" => ((left_num as i64) | (right_num as i64)) as f64,
        "^" => ((left_num as i64) ^ (right_num as i64)) as f64,
        _ => return Err(Control::Error(String::from("unknown operator"))),
      };
      Ok(ExprValue::Float(value))
    }
    _ => Err(Control::Error(format!("unknown operator {op}"))),
  }
}

fn bracket_end(ch_li: &[char], begin: usize) -> Option<usize> {
  let mut depth = 1;
  let mut brace = 0_i32;
  let mut quote = false;
  let mut escaped = false;
  let mut at = begin + 1;
  while at < ch_li.len() {
    let ch = ch_li[at];
    if escaped {
      escaped = false;
      at += 1;
      continue;
    }
    if ch == '\\' {
      escaped = true;
      at += 1;
      continue;
    }
    if ch == '"' && brace == 0 {
      quote = !quote;
      at += 1;
      continue;
    }
    if !quote {
      if ch == '{' {
        brace += 1;
      } else if ch == '}' {
        brace -= 1;
      } else if brace == 0 {
        if ch == '[' {
          depth += 1;
        } else if ch == ']' {
          depth -= 1;
          if depth == 0 {
            return Some(at);
          }
        }
      }
    }
    at += 1;
  }
  None
}

/// Substitutes `$var` and `[command]` inside one expression string.
///
/// # Errors
///
/// Returns a Tcl error when a variable is missing, a bracket is unterminated
/// or a substituted command fails.
fn quote_value(value: &str) -> String {
  let mut out = String::from("\"");
  for ch in value.chars() {
    if ch == '\\' || ch == '"' {
      out.push('\\');
    }
    out.push(ch);
  }
  out.push('"');
  out
}

pub fn subst_text_quoted(interp: &mut Interp, text: &str, quote: bool) -> Result<String, Control> {
  let ch_li: Vec<char> = text.chars().collect();
  let mut out = String::new();
  let mut at = 0;
  while at < ch_li.len() {
    let ch = ch_li[at];
    if ch == '\\' {
      let (value, next) = crate::value::escape_read(&ch_li, at);
      out.push_str(&value);
      at = next;
      continue;
    }
    if ch == '$' {
      at += 1;
      let mut name = String::new();
      if ch_li.get(at) == Some(&'{') {
        at += 1;
        while at < ch_li.len() && ch_li[at] != '}' {
          name.push(ch_li[at]);
          at += 1;
        }
        if at < ch_li.len() {
          at += 1;
        }
      } else {
        loop {
          if at < ch_li.len() && (ch_li[at] == '_' || ch_li[at].is_ascii_alphanumeric()) {
            name.push(ch_li[at]);
            at += 1;
            continue;
          }
          if ch_li.get(at) == Some(&':') && ch_li.get(at + 1) == Some(&':') {
            name.push_str("::");
            at += 2;
            continue;
          }
          break;
        }
      }
      if name.is_empty() {
        out.push('$');
        continue;
      }
      if ch_li.get(at) == Some(&'(') {
        let end = ch_li[at..]
          .iter()
          .position(|ch| *ch == ')')
          .map(|pos| at + pos);
        let Some(end) = end else {
          return Err(Control::Error(String::from("unterminated array index")));
        };
        let index_text: String = ch_li[at + 1..end].iter().collect();
        let index = subst_text_quoted(interp, &index_text, false)?;
        let value = interp.var_get(&name, Some(&index))?;
        if quote {
          out.push_str(&quote_value(&value));
        } else {
          out.push_str(&value);
        }
        at = end + 1;
      } else {
        let value = interp.var_get(&name, None)?;
        if quote {
          out.push_str(&quote_value(&value));
        } else {
          out.push_str(&value);
        }
      }
      continue;
    }
    if ch == '[' {
      let Some(end) = bracket_end(&ch_li, at) else {
        return Err(Control::Error(String::from("unterminated bracket")));
      };
      let inner: String = ch_li[at + 1..end].iter().collect();
      let script = parse_script(&inner).map_err(Control::Error)?;
      let value = interp.eval_script(&script)?;
      if quote {
        out.push_str(&quote_value(&value));
      } else {
        out.push_str(&value);
      }
      at = end + 1;
      continue;
    }
    out.push(ch);
    at += 1;
  }
  Ok(out)
}

/// Evaluates one Tcl expression.
///
/// # Errors
///
/// Returns a Tcl error for substitution, token or operand failures.
pub fn eval_expr(interp: &mut Interp, text: &str) -> Result<ExprValue, Control> {
  let expanded = subst_text_quoted(interp, text, true)?;
  let token_li = tokenize(&expanded)?;
  let mut parser = Parser { token_li, at: 0 };
  parser.parse()
}
