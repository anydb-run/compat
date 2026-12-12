//! Tcl command and control-flow implementations.
//!
//! These methods live in a sibling module so `interp.rs` stays within the
//! repository line budget; they operate on the same single-threaded
//! [`Interp`](crate::interp::Interp).

use ihash::{HashMap, HashMapExt, HashSet, HashSetExt};

use crate::{
  ast::Word,
  expr::eval_expr,
  interp::{Control, Interp, Proc, ProcArg, Var, control_text, split_array_name},
  tcl::parse_script,
  value::{list_format, list_parse},
};

impl Interp {
  pub(crate) fn cmd_test(
    &mut self,
    word_li: &[Word],
    arg_li: &[String],
  ) -> Result<String, Control> {
    let Some(name_word) = word_li.first() else {
      return Err(Control::Error(String::from("test without name")));
    };
    let name = self.eval_word(name_word)?;
    self.test_seq += 1;
    if self.skip_test {
      return Ok(String::new());
    }
    if self.file.ends_with("scripting.tcl") {
      let is_eval = self.var_get("is_eval", None).unwrap_or_default();
      let api = self
        .var_get("script_compatibility_api", None)
        .unwrap_or_default();
      if is_eval != "1" || api != "redis" {
        return Ok(String::new());
      }
    }
    let Some(pos) = self
      .run_case_li
      .iter()
      .position(|case| !case.used && case.name == name)
    else {
      return Ok(String::new());
    };
    for case in &mut self.run_case_li {
      if case.name == name {
        case.used = true;
      }
    }
    self.run_case_li[pos].used = true;
    let Some(body_word) = word_li.get(1) else {
      self.fail_li.push(format!("{name}: test without body"));
      return Ok(String::new());
    };
    if std::env::var("VALKEY_REGRESS_TRACE").is_ok() {
      eprintln!("run test {name}");
    }
    let body = match self.word_script(body_word) {
      Ok(body) => body,
      Err(error) => {
        self
          .fail_li
          .push(format!("{name}: {}", control_text(&error)));
        return Ok(String::new());
      }
    };
    match self.eval_script(&body) {
      Ok(value) => {
        if let Some(pattern) = arg_li.get(2)
          && pattern != "undefined"
          && value != *pattern
          && !crate::value::glob_match(pattern, &value)
        {
          self
            .fail_li
            .push(format!("{name} expected {pattern:?} but got {value:?}"));
        }
      }
      Err(error) => self
        .fail_li
        .push(format!("{name}: {}", control_text(&error))),
    }
    Ok(String::new())
  }

  pub(crate) fn cmd_start_server(&mut self, word_li: &[Word]) -> Result<String, Control> {
    let Some(body_word) = word_li.last() else {
      return Ok(String::new());
    };
    if !self.password.is_empty() {
      let _ = self.client_send(
        0,
        &[
          String::from("AUTH"),
          String::from("default"),
          self.password.clone(),
        ],
      );
    }
    self.client_send(0, &[String::from("FLUSHALL")])?;
    self.client_send(0, &[String::from("SELECT"), String::from("9")])?;
    if std::env::var("VALKEY_REGRESS_TRACE").is_ok() {
      eprintln!("start_server line {}", self.line);
    }
    let body = self.word_script(body_word)?;
    self.eval_script(&body)
  }

  pub(crate) fn cmd_tags(&mut self, word_li: &[Word]) -> Result<String, Control> {
    let Some(body_word) = word_li.last() else {
      return Ok(String::new());
    };
    let body = self.word_script(body_word)?;
    self.eval_script(&body)
  }

  pub(crate) fn cmd_config_get_set(&mut self, arg_li: &[String]) -> Result<String, Control> {
    let key = arg_li.first().cloned().unwrap_or_default();
    let reply = self.client_send(0, &[String::from("CONFIG"), String::from("GET"), key])?;
    let item_li = list_parse(&reply).map_err(Control::Error)?;
    Ok(item_li.get(1).cloned().unwrap_or_default())
  }

  pub(crate) fn cmd_srv(&self, arg_li: &[String]) -> String {
    match arg_li.last().map(String::as_str) {
      Some("host") => self.host.clone(),
      Some("port") => self.port.to_string(),
      Some("client") => String::from("client0"),
      _ => String::new(),
    }
  }

  pub(crate) fn cmd_set(&mut self, arg_li: &[String]) -> Result<String, Control> {
    if arg_li.len() == 1 {
      let (name, index) = split_array_name(&arg_li[0]);
      return self.var_get(&name, index.as_deref());
    }
    if arg_li.len() != 2 {
      return Err(Control::Error(String::from("wrong # args: set")));
    }
    let (name, index) = split_array_name(&arg_li[0]);
    self.var_set(&name, index.as_deref(), arg_li[1].clone())
  }

  pub(crate) fn cmd_unset(&mut self, arg_li: &[String]) -> Result<String, Control> {
    for name in arg_li {
      if name == "-nocomplain" {
        continue;
      }
      let (bare, index) = split_array_name(name);
      self.var_unset(&bare, index.as_deref());
    }
    Ok(String::new())
  }

  pub(crate) fn cmd_incr(&mut self, arg_li: &[String]) -> Result<String, Control> {
    let step = match arg_li.get(1) {
      Some(text) => text
        .trim()
        .parse::<i64>()
        .map_err(|_| Control::Error(format!("expected integer, got {text:?}")))?,
      None => 1,
    };
    let (name, index) = split_array_name(&arg_li[0]);
    let current = self.var_get(&name, index.as_deref())?;
    let value = current
      .trim()
      .parse::<i64>()
      .map_err(|_| Control::Error(format!("expected integer, got {current:?}")))?
      .wrapping_add(step);
    let text = value.to_string();
    self.var_set(&name, index.as_deref(), text.clone())?;
    Ok(text)
  }

  pub(crate) fn cmd_append(&mut self, arg_li: &[String]) -> Result<String, Control> {
    let (name, index) = split_array_name(&arg_li[0]);
    let mut value = self.var_get(&name, index.as_deref()).unwrap_or_default();
    for part in &arg_li[1..] {
      value.push_str(part);
    }
    self.var_set(&name, index.as_deref(), value)
  }

  pub(crate) fn cmd_lappend(&mut self, arg_li: &[String]) -> Result<String, Control> {
    let (name, index) = split_array_name(&arg_li[0]);
    let current = self.var_get(&name, index.as_deref()).unwrap_or_default();
    let mut item_li = list_parse(&current).map_err(Control::Error)?;
    item_li.extend(arg_li[1..].iter().cloned());
    let value = list_format(&item_li);
    self.var_set(&name, index.as_deref(), value)
  }

  pub(crate) fn cmd_if(&mut self, word_li: &[Word]) -> Result<String, Control> {
    let mut at = 0;
    while at < word_li.len() {
      let cond_text = self.eval_word(&word_li[at])?;
      let Some(body_word) = word_li.get(at + 1) else {
        return Err(Control::Error(String::from("wrong # args: if")));
      };
      let cond = eval_expr(self, &cond_text)?.truthy()?;
      if cond {
        let body = self.word_script(body_word)?;
        return self.eval_script(&body);
      }
      at += 2;
      if at >= word_li.len() {
        return Ok(String::new());
      }
      let marker = self.eval_word(&word_li[at])?;
      match marker.as_str() {
        "then" => {
          at += 1;
        }
        "elseif" => {
          at += 1;
          continue;
        }
        "else" => {
          let Some(body_word) = word_li.get(at + 1) else {
            return Err(Control::Error(String::from("wrong # args: if")));
          };
          let body = self.word_script(body_word)?;
          return self.eval_script(&body);
        }
        _ => return Ok(String::new()),
      }
    }
    Ok(String::new())
  }

  pub(crate) fn cmd_while(&mut self, word_li: &[Word]) -> Result<String, Control> {
    let Some(cond_word) = word_li.first() else {
      return Err(Control::Error(String::from("wrong # args: while")));
    };
    let Some(body_word) = word_li.get(1) else {
      return Err(Control::Error(String::from("wrong # args: while")));
    };
    let body = self.word_script(body_word)?;
    let cond_text = self.eval_word(cond_word)?;
    let mut result = String::new();
    for _ in 0..1_000_000 {
      if !eval_expr(self, &cond_text)?.truthy()? {
        return Ok(result);
      }
      match self.eval_script(&body) {
        Ok(value) => result = value,
        Err(Control::Break) => return Ok(result),
        Err(Control::Continue) => {}
        Err(other) => return Err(other),
      }
    }
    Err(Control::Error(String::from(
      "while loop exceeded iteration limit",
    )))
  }

  pub(crate) fn cmd_for(&mut self, word_li: &[Word]) -> Result<String, Control> {
    if word_li.len() != 4 {
      return Err(Control::Error(String::from("wrong # args: for")));
    }
    let init = self.word_script(&word_li[0])?;
    let next = self.word_script(&word_li[2])?;
    let body = self.word_script(&word_li[3])?;
    let cond_text = self.eval_word(&word_li[1])?;
    self.eval_script(&init)?;
    let mut result = String::new();
    for _ in 0..1_000_000 {
      if !eval_expr(self, &cond_text)?.truthy()? {
        return Ok(result);
      }
      match self.eval_script(&body) {
        Ok(value) => result = value,
        Err(Control::Break) => return Ok(result),
        Err(Control::Continue) => {}
        Err(other) => return Err(other),
      }
      self.eval_script(&next)?;
    }
    Err(Control::Error(String::from(
      "for loop exceeded iteration limit",
    )))
  }

  pub(crate) fn cmd_foreach(&mut self, word_li: &[Word]) -> Result<String, Control> {
    if word_li.len() < 3 || word_li.len() % 2 == 0 {
      return Err(Control::Error(String::from("wrong # args: foreach")));
    }
    let body = self.word_script(&word_li[word_li.len() - 1])?;
    let mut result = String::new();
    let pair_cnt = (word_li.len() - 1) / 2;
    for pair_at in 0..pair_cnt {
      let name_text = self.eval_word(&word_li[pair_at * 2])?;
      let value_text = self.eval_word(&word_li[pair_at * 2 + 1])?;
      let name_li = list_parse(&name_text).map_err(Control::Error)?;
      let value_li = list_parse(&value_text).map_err(Control::Error)?;
      let width = name_li.len().max(1);
      let mut at = 0;
      while at < value_li.len() {
        for (idx, name) in name_li.iter().enumerate() {
          let value = value_li.get(at + idx).cloned().unwrap_or_default();
          self.var_set(name, None, value)?;
        }
        match self.eval_script(&body) {
          Ok(value) => result = value,
          Err(Control::Break) => return Ok(result),
          Err(Control::Continue) => {}
          Err(other) => return Err(other),
        }
        at += width;
      }
    }
    Ok(result)
  }

  pub(crate) fn cmd_switch(&mut self, word_li: &[Word]) -> Result<String, Control> {
    let mut at = 0;
    let mut mode = "exact";
    while at < word_li.len() {
      let text = self.eval_word(&word_li[at])?;
      if !text.starts_with('-') {
        break;
      }
      match text.as_str() {
        "-exact" => mode = "exact",
        "-glob" => mode = "glob",
        "-regexp" => mode = "regexp",
        "--" => {
          at += 1;
          break;
        }
        _ => {}
      }
      at += 1;
    }
    let Some(value_word) = word_li.get(at) else {
      return Err(Control::Error(String::from("wrong # args: switch")));
    };
    let Some(list_word) = word_li.get(at + 1) else {
      return Err(Control::Error(String::from("wrong # args: switch")));
    };
    let value = self.eval_word(value_word)?;
    let list_text = self.eval_word(list_word)?;
    let item_li = list_parse(&list_text).map_err(Control::Error)?;
    let mut idx = 0;
    while idx + 1 < item_li.len() {
      let pattern = &item_li[idx];
      let body_text = &item_li[idx + 1];
      let hit = if pattern == "default" {
        true
      } else if mode == "regexp" {
        regex::Regex::new(pattern)
          .map(|re| re.is_match(&value))
          .unwrap_or(false)
      } else if mode == "glob" {
        crate::value::glob_match(pattern, &value)
      } else {
        pattern == &value
      };
      if hit {
        let body = parse_script(body_text).map_err(Control::Error)?;
        return self.eval_script(&body);
      }
      idx += 2;
    }
    Ok(String::new())
  }

  pub(crate) fn cmd_catch(
    &mut self,
    word_li: &[Word],
    arg_li: &[String],
  ) -> Result<String, Control> {
    let Some(body_word) = word_li.first() else {
      return Err(Control::Error(String::from("wrong # args: catch")));
    };
    let body = self.word_script(body_word)?;
    match self.eval_script(&body) {
      Ok(_) => {
        if let Some(name) = arg_li.get(1) {
          let (bare, index) = split_array_name(name);
          self.var_set(&bare, index.as_deref(), String::new())?;
        }
        Ok(String::from("0"))
      }
      Err(Control::Error(message)) => {
        if let Some(name) = arg_li.get(1) {
          let (bare, index) = split_array_name(name);
          self.var_set(&bare, index.as_deref(), message)?;
        }
        Ok(String::from("1"))
      }
      Err(other) => Err(other),
    }
  }

  pub(crate) fn cmd_return(&mut self, arg_li: &[String]) -> Result<String, Control> {
    let mut at = 0;
    while at < arg_li.len() && arg_li[at].starts_with('-') {
      at += 2;
    }
    Err(Control::Return(arg_li.get(at).cloned().unwrap_or_default()))
  }

  pub(crate) fn cmd_uplevel(&mut self, arg_li: &[String]) -> Result<String, Control> {
    let mut at = 0;
    if arg_li
      .first()
      .is_some_and(|text| text.parse::<u32>().is_ok())
    {
      at = 1;
    }
    let script = parse_script(&arg_li[at..].join(" ")).map_err(Control::Error)?;
    if self.scope_li.len() > 1 {
      let saved = self.scope_li.pop();
      let result = self.eval_script(&script);
      if let Some(scope) = saved {
        self.scope_li.push(scope);
      }
      return result;
    }
    self.eval_script(&script)
  }

  pub(crate) fn cmd_global(&mut self, arg_li: &[String]) -> Result<String, Control> {
    for name in arg_li {
      self
        .global_set
        .insert(name.strip_prefix("::").unwrap_or(name).to_string());
    }
    Ok(String::new())
  }

  pub(crate) fn cmd_variable(&mut self, arg_li: &[String]) -> Result<String, Control> {
    let mut idx = 0;
    while idx < arg_li.len() {
      let name = arg_li[idx].clone();
      self
        .global_set
        .insert(name.strip_prefix("::").unwrap_or(&name).to_string());
      if let Some(value) = arg_li.get(idx + 1) {
        self.var_set(&name, None, value.clone())?;
      }
      idx += 2;
    }
    Ok(String::new())
  }

  pub(crate) fn cmd_proc(
    &mut self,
    word_li: &[Word],
    arg_li: &[String],
  ) -> Result<String, Control> {
    let Some(arg_word) = word_li.get(1) else {
      return Err(Control::Error(String::from("wrong # args: proc")));
    };
    let Some(body_word) = word_li.get(2) else {
      return Err(Control::Error(String::from("wrong # args: proc")));
    };
    let arg_text = self.eval_word(arg_word)?;
    let body = self.word_script(body_word)?;
    let item_li = list_parse(&arg_text).map_err(Control::Error)?;
    let mut proc_arg_li = Vec::new();
    for item in &item_li {
      let part_li = list_parse(item).map_err(Control::Error)?;
      proc_arg_li.push(ProcArg {
        name: part_li.first().cloned().unwrap_or_default(),
        def: if part_li.len() > 1 {
          Some(part_li[1..].join(" "))
        } else {
          None
        },
      });
    }
    let name = arg_li.first().cloned().unwrap_or_default();
    self.proc_map.insert(
      name.clone(),
      Proc {
        name,
        arg_li: proc_arg_li,
        body,
      },
    );
    Ok(String::new())
  }

  pub(crate) fn proc_call(&mut self, proc: &Proc, arg_li: &[String]) -> Result<String, Control> {
    let mut local = HashMap::new();
    let mut at = 0;
    for formal in &proc.arg_li {
      if formal.name == "args" {
        local.insert(
          String::from("args"),
          Var {
            scalar: Some(list_format(&arg_li[at.min(arg_li.len())..])),
            array: None,
          },
        );
        at = arg_li.len();
        continue;
      }
      let value = match arg_li.get(at) {
        Some(value) => value.clone(),
        None => formal.def.clone().ok_or_else(|| {
          Control::Error(format!(
            "missing required argument {} of {}",
            formal.name, proc.name
          ))
        })?,
      };
      local.insert(
        formal.name.clone(),
        Var {
          scalar: Some(value),
          array: None,
        },
      );
      at += 1;
    }
    let saved_scope = std::mem::take(&mut self.scope_li);
    let mut saved_global = std::mem::replace(&mut self.global_set, HashSet::new());
    let global = saved_scope.first().cloned().unwrap_or_default();
    self.scope_li = vec![global, local];
    let result = self.eval_script(&proc.body);
    let global = self.scope_li.first().cloned().unwrap_or_default();
    self.scope_li = vec![global];
    self.scope_li.extend(saved_scope.into_iter().skip(1));
    self.global_set = std::mem::take(&mut saved_global);
    match result {
      Ok(value) | Err(Control::Return(value)) => Ok(value),
      Err(other) => Err(other),
    }
  }
}
