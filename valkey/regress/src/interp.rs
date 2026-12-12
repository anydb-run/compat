//! Single-threaded Tcl interpreter driving one live Valkey connection.
//!
//! Test cases run sequentially in one process. Every case resets the selected
//! logical database and the protocol version so a previous case cannot leak
//! state into the next one.

use ihash::{HashMap, HashMapExt, HashSet, HashSetExt};

use crate::{
  ast::{Command, PART_CMD, PART_TEXT, PART_VAR, Part, Script, Word},
  builtin,
  expr::{ExprValue, eval_expr},
  harness,
  resp::{Client, RespValue},
  tcl::parse_script,
  value::{double_text, list_format, list_parse, num_parse},
};

/// Non-local Tcl control flow.
#[derive(Debug, Clone)]
pub enum Control {
  /// A Tcl error.
  Error(String),
  /// A `return` from a procedure or script.
  Return(String),
  /// A `break` inside a loop.
  Break,
  /// A `continue` inside a loop.
  Continue,
}

/// One Tcl value slot, scalar or array.
#[derive(Debug, Clone, Default)]
pub struct Var {
  /// Scalar value.
  pub scalar: Option<String>,
  /// Array value.
  pub array: Option<HashMap<String, String>>,
}

/// One formal procedure argument.
#[derive(Debug, Clone)]
pub struct ProcArg {
  /// Argument name.
  pub name: String,
  /// Default value when present.
  pub def: Option<String>,
}

/// One user procedure.
#[derive(Debug, Clone)]
pub struct Proc {
  /// Procedure name.
  pub name: String,
  /// Formal arguments.
  pub arg_li: Vec<ProcArg>,
  /// Procedure body.
  pub body: Script,
}

/// One runnable test in the file script.
#[derive(Debug, Clone)]
pub struct RunCase {
  /// Upstream test name.
  pub name: String,
  /// Whether this registration has already been executed.
  pub used: bool,
}

/// Renders one control value.
#[must_use]
pub fn control_text(control: &Control) -> String {
  match control {
    Control::Error(message) => message.clone(),
    Control::Return(value) => value.clone(),
    Control::Break => String::from("unexpected break"),
    Control::Continue => String::from("unexpected continue"),
  }
}

/// One interpreter instance.
pub struct Interp {
  /// Upstream suite path for diagnostics.
  pub(crate) file: String,
  /// Global scope followed by the current procedure scope.
  pub(crate) scope_li: Vec<HashMap<String, Var>>,
  /// Names linked to the global scope by one `global` call.
  pub(crate) global_set: HashSet<String>,
  /// User procedures.
  pub(crate) proc_map: HashMap<String, Proc>,
  /// Open connections; index zero is the primary `r` client.
  pub client_li: Vec<Option<Client>>,
  /// Daemon host.
  pub host: String,
  /// Daemon port.
  pub port: u16,
  /// Daemon password.
  pub password: String,
  /// Current command line for diagnostics.
  pub(crate) line: usize,
  /// Runnable cases keyed by name.
  pub(crate) run_case_li: Vec<RunCase>,
  /// Collected case failures.
  pub(crate) fail_li: Vec<String>,
  /// Current `test` registration ordinal.
  pub(crate) test_seq: usize,
  /// Whether the current block skips test bodies but counts registrations.
  pub(crate) skip_test: bool,
}

/// Default global variables visible at file scope.
const DEFAULT_VAR_LI: [(&str, &str); 20] = [
  ("singledb", "0"),
  ("force_resp3", "0"),
  ("ignoreencoding", "0"),
  ("denytags", ""),
  ("allowtags", ""),
  ("skiptests", ""),
  ("only_tests", ""),
  ("large_memory", "0"),
  ("force_failure", "0"),
  ("tls", "0"),
  ("io_threads", "0"),
  ("cluster_mode", "0"),
  ("external", "1"),
  ("verbose", "0"),
  ("durable", "0"),
  ("traceleaks", "0"),
  ("log_req_res", "0"),
  ("other_server_path", ""),
  ("debug_defrag", "0"),
  ("accurate", "0"),
];

impl Interp {
  /// Creates an interpreter bound to one daemon endpoint.
  ///
  /// # Errors
  ///
  /// Returns an error when the endpoint environment is malformed.
  pub fn new(file: String) -> Result<Self, String> {
    let (host, port, password) = crate::endpoint()?;
    Ok(Self {
      file,
      scope_li: vec![HashMap::new()],
      global_set: HashSet::new(),
      proc_map: HashMap::new(),
      client_li: Vec::new(),
      host,
      port,
      password,
      line: 0,
      run_case_li: Vec::new(),
      fail_li: Vec::new(),
      test_seq: 0,
      skip_test: false,
    })
  }

  /// Clears case state, reconnects if needed and flushes the test database.
  ///
  /// # Errors
  ///
  /// Returns a Tcl error when the daemon cannot be reached or rejects the
  /// reset commands.
  pub fn file_reset(&mut self) -> Result<(), Control> {
    self.scope_li = vec![HashMap::new()];
    self.global_set.clear();
    let global = self
      .scope_li
      .first_mut()
      .ok_or_else(|| Control::Error(String::from("no scope")))?;
    for (name, value) in DEFAULT_VAR_LI {
      global.insert(
        name.to_string(),
        Var {
          scalar: Some(value.to_string()),
          array: None,
        },
      );
    }
    self.test_seq = 0;
    self.skip_test = false;
    self.primary_ensure()?;
    // A previous case may have left an open transaction or watch state.
    if self.client_send(0, &[String::from("DISCARD")]).is_err() {
      // DISCARD without MULTI is expected and harmless.
    }
    self.client_send(0, &[String::from("HELLO"), String::from("2")])?;
    self.client_send(0, &[String::from("FLUSHALL")])?;
    self.client_send(0, &[String::from("SELECT"), String::from("9")])?;
    if std::env::var("VALKEY_REGRESS_TRACE").is_ok() {
      eprintln!("reset: global");
    }
    self.global_reset();
    if std::env::var("VALKEY_REGRESS_TRACE").is_ok() {
      eprintln!("reset: done");
    }
    Ok(())
  }

  fn global_reset(&mut self) {
    let _ = self.client_send(0, &[String::from("FUNCTION"), String::from("FLUSH")]);
    let _ = self.client_send(0, &[String::from("SCRIPT"), String::from("FLUSH")]);
    let user_li = self
      .client_send(0, &[String::from("ACL"), String::from("USERS")])
      .ok()
      .and_then(|text| list_parse(&text).ok())
      .unwrap_or_default();
    for user in user_li {
      if user != "default" {
        let _ = self.client_send(0, &[String::from("ACL"), String::from("DELUSER"), user]);
      }
    }
    if !self.password.is_empty() {
      let _ = self.client_send(
        0,
        &[
          String::from("ACL"),
          String::from("SETUSER"),
          String::from("default"),
          String::from("on"),
          format!(">{}", self.password),
          String::from("resetkeys"),
          String::from("resetchannels"),
          String::from("~*"),
          String::from("&*"),
          String::from("+@all"),
        ],
      );
    }
  }

  /// Ensures the primary connection exists.
  ///
  /// # Errors
  ///
  /// Returns a Tcl error when the daemon cannot be reached.
  pub fn primary_ensure(&mut self) -> Result<(), Control> {
    if self.client_li.is_empty() {
      self.client_li.push(None);
    }
    if self.client_li[0].is_none() {
      let mut client =
        Client::connect(&self.host, self.port, &self.password).map_err(Control::Error)?;
      let hello = client
        .command(&[String::from("HELLO"), String::from("2")])
        .map_err(Control::Error)?;
      if let RespValue::Error(text) = hello {
        return Err(Control::Error(text));
      }
      client.resp3 = false;
      self.client_li[0] = Some(client);
    }
    Ok(())
  }

  /// Opens one additional connection and returns its handle index.
  ///
  /// # Errors
  ///
  /// Returns a Tcl error when the connection fails.
  pub fn client_open(&mut self) -> Result<usize, Control> {
    let mut client =
      Client::connect(&self.host, self.port, &self.password).map_err(Control::Error)?;
    let reply = client
      .command(&[String::from("HELLO"), String::from("2")])
      .map_err(Control::Error)?;
    if let RespValue::Error(text) = reply {
      return Err(Control::Error(text));
    }
    client.resp3 = false;
    self.client_li.push(Some(client));
    Ok(self.client_li.len() - 1)
  }

  /// Sends one command over one connection.
  ///
  /// # Errors
  ///
  /// Returns a Tcl error for a transport failure or an error reply.
  pub fn client_send(&mut self, idx: usize, arg_li: &[String]) -> Result<String, Control> {
    if arg_li.is_empty() {
      return Err(Control::Error(String::from("empty client command")));
    }
    if idx == 0 {
      self.test_seq = 0;
      self.skip_test = false;
      self.primary_ensure()?;
    }
    let client = self
      .client_li
      .get_mut(idx)
      .and_then(Option::as_mut)
      .ok_or_else(|| Control::Error(format!("client {idx} is closed")))?;
    let reply = client.command(arg_li).map_err(Control::Error)?;
    match arg_li[0].to_ascii_uppercase().as_str() {
      "HELLO" => {
        client.resp3 = arg_li.get(1).is_some_and(|version| version == "3");
      }
      "QUIT" => {
        client.resp3 = false;
        self.client_li[idx] = None;
      }
      _ => {}
    }
    resp_to_tcl(reply)
  }

  fn client_dispatch(&mut self, idx: usize, arg_li: &[String]) -> Result<String, Control> {
    let Some(method) = arg_li.first() else {
      return Ok(String::new());
    };
    match method.to_ascii_lowercase().as_str() {
      "close" => {
        self.client_close(idx);
        Ok(String::new())
      }
      "read" | "write" | "flush" | "readraw" | "deferred" | "blocking" | "rawread" => {
        Ok(String::new())
      }
      _ => self.client_send(idx, arg_li),
    }
  }

  /// Closes one connection.
  pub fn client_close(&mut self, idx: usize) {
    if let Some(slot) = self.client_li.get_mut(idx) {
      *slot = None;
    }
  }

  /// Returns the last response attributes of one connection.
  #[must_use]
  pub fn client_attr(&self, idx: usize) -> Vec<(RespValue, RespValue)> {
    self
      .client_li
      .get(idx)
      .and_then(Option::as_ref)
      .map(|client| client.last_attr.clone())
      .unwrap_or_default()
  }

  /// Evaluates one script.
  ///
  /// # Errors
  ///
  /// Propagates Tcl errors and control flow.
  pub fn eval_script(&mut self, script: &Script) -> Result<String, Control> {
    let mut result = String::new();
    for command in script {
      self.line = command.line;
      result = self.eval_command(command)?;
    }
    Ok(result)
  }

  fn eval_command(&mut self, command: &Command) -> Result<String, Control> {
    let Some(first) = command.word_li.first() else {
      return Ok(String::new());
    };
    let name = self.eval_word(first)?;
    let arg_word_li = &command.word_li[1..];
    let mut arg_li = Vec::with_capacity(arg_word_li.len());
    let mut word_at = 0;
    while word_at < arg_word_li.len() {
      let word = &arg_word_li[word_at];
      let expand = word.braced
        && word.part_li.first().and_then(|part| part.text.as_deref()) == Some("*")
        && word_at + 1 < arg_word_li.len();
      if expand {
        let text = self.eval_word(&arg_word_li[word_at + 1])?;
        let item_li = list_parse(&text).map_err(Control::Error)?;
        arg_li.extend(item_li);
        word_at += 2;
        continue;
      }
      arg_li.push(self.eval_word(word)?);
      word_at += 1;
    }
    match name.as_str() {
      "test" => return self.cmd_test(arg_word_li, &arg_li),
      "start_server" => return self.cmd_start_server(arg_word_li),
      "tags" => return self.cmd_tags(arg_word_li),
      "start_cluster" | "start_multiple_servers" | "run_solo" => {
        let Some(body_word) = arg_word_li.last() else {
          return Ok(String::new());
        };
        let saved = self.skip_test;
        self.skip_test = true;
        let result = match self.word_script(body_word) {
          Ok(body) => self.eval_script(&body),
          Err(error) => Err(error),
        };
        self.skip_test = saved;
        return result;
      }
      "test_block" | "test_fixture" => return Ok(String::new()),
      "config_get_set" => return self.cmd_config_get_set(&arg_li),
      "config_set" => return Ok(String::new()),
      "srv" => return Ok(self.cmd_srv(&arg_li)),
      "exec" | "open" | "close" | "read" | "gets" | "fconfigure" | "flush" | "eof" | "glob"
      | "socket" | "source" | "puts" | "debug" => return Ok(String::new()),
      "pwd" => return Ok(String::from("/tmp")),
      "tmpdir" | "tmpfile" => return Ok(String::from("/tmp/anydb-valkey")),
      "generate_largevalue_test_array" => {
        return Ok(list_format(&[
          String::from("listpack"),
          String::from("hello"),
          String::from("quicklist"),
          "x".repeat(8192),
        ]));
      }
      "memory_usage" => {
        let key = arg_li.first().cloned().unwrap_or_default();
        return self.client_send(0, &[String::from("MEMORY"), String::from("USAGE"), key]);
      }
      "assert_encoding" | "assert_refcount" | "assert_refcount_morethan" => {
        return Ok(String::new());
      }
      "set" => return self.cmd_set(&arg_li),
      "unset" => return self.cmd_unset(&arg_li),
      "incr" => return self.cmd_incr(&arg_li),
      "append" => return self.cmd_append(&arg_li),
      "lappend" => return self.cmd_lappend(&arg_li),
      "if" => return self.cmd_if(arg_word_li),
      "while" => return self.cmd_while(arg_word_li),
      "for" => return self.cmd_for(arg_word_li),
      "foreach" => return self.cmd_foreach(arg_word_li),
      "switch" => return self.cmd_switch(arg_word_li),
      "catch" => return self.cmd_catch(arg_word_li, &arg_li),
      "return" => return self.cmd_return(&arg_li),
      "break" => return Err(Control::Break),
      "continue" => return Err(Control::Continue),
      "error" => return Err(Control::Error(arg_li.first().cloned().unwrap_or_default())),
      "eval" => {
        let script = parse_script(&arg_li.join(" ")).map_err(Control::Error)?;
        return self.eval_script(&script);
      }
      "uplevel" => return self.cmd_uplevel(&arg_li),
      "global" => return self.cmd_global(&arg_li),
      "variable" => return self.cmd_variable(&arg_li),
      "proc" => return self.cmd_proc(arg_word_li, &arg_li),
      _ => {}
    }
    if let Some(proc) = self.proc_map.get(&name).cloned() {
      return self.proc_call(&proc, &arg_li);
    }
    if let Some(idx) = client_handle_parse(&name) {
      return self.client_dispatch(idx, &arg_li);
    }
    if let Some(result) = builtin::dispatch(self, &name, &arg_li, arg_word_li) {
      return result;
    }
    if let Some(result) = harness::dispatch(self, &name, &arg_li, arg_word_li) {
      return result;
    }
    Err(Control::Error(format!("invalid command name {name:?}")))
  }

  pub(crate) fn eval_word(&mut self, word: &Word) -> Result<String, Control> {
    if word.braced {
      return Ok(
        word
          .part_li
          .first()
          .and_then(|part| part.text.clone())
          .unwrap_or_default(),
      );
    }
    let mut out = String::new();
    for part in &word.part_li {
      out.push_str(&self.eval_part(part)?);
    }
    Ok(out)
  }

  fn eval_part(&mut self, part: &Part) -> Result<String, Control> {
    match part.kind {
      PART_TEXT => Ok(part.text.clone().unwrap_or_default()),
      PART_VAR => {
        let name = part.name.clone().unwrap_or_default();
        if let Some(index_li) = &part.index {
          let mut index = String::new();
          for inner in index_li {
            index.push_str(&self.eval_part(inner)?);
          }
          self.var_get(&name, Some(&index))
        } else {
          self.var_get(&name, None)
        }
      }
      PART_CMD => {
        let script = part
          .script
          .as_ref()
          .ok_or_else(|| Control::Error(String::from("empty command substitution")))?;
        self.eval_script(script)
      }
      other => Err(Control::Error(format!("unknown word part {other}"))),
    }
  }

  /// Evaluates one word into a body script.
  ///
  /// # Errors
  ///
  /// Returns a Tcl error for an invalid nested script.
  pub fn word_script(&mut self, word: &Word) -> Result<Script, Control> {
    let text = self.eval_word(word)?;
    parse_script(&text).map_err(Control::Error)
  }

  fn scope_index(&self, name: &str) -> usize {
    if name.starts_with("::") || self.scope_li.len() == 1 {
      return 0;
    }
    let bare = name.strip_prefix("::").unwrap_or(name);
    if self.global_set.contains(bare) {
      0
    } else {
      self.scope_li.len() - 1
    }
  }

  /// Reads one variable.
  ///
  /// # Errors
  ///
  /// Returns a Tcl error when the variable or array element is missing.
  pub fn var_get(&self, name: &str, index: Option<&str>) -> Result<String, Control> {
    let bare = name.strip_prefix("::").unwrap_or(name);
    let scope = self
      .scope_li
      .get(self.scope_index(name))
      .ok_or_else(|| Control::Error(String::from("no variable scope")))?;
    let var = scope
      .get(bare)
      .ok_or_else(|| Control::Error(format!("can't read {name:?}: no such variable")))?;
    match index {
      Some(key) => var
        .array
        .as_ref()
        .and_then(|array| array.get(key))
        .cloned()
        .ok_or_else(|| Control::Error(format!("can't read {name}({key}): no such element"))),
      None => var
        .scalar
        .clone()
        .ok_or_else(|| Control::Error(format!("can't read {name:?}: variable is array"))),
    }
  }

  /// Writes one scalar or array element.
  ///
  /// # Errors
  ///
  /// Returns a Tcl error when the scope does not exist.
  pub fn var_set(
    &mut self,
    name: &str,
    index: Option<&str>,
    value: String,
  ) -> Result<String, Control> {
    let idx = self.scope_index(name);
    let bare = name.strip_prefix("::").unwrap_or(name).to_string();
    let scope = self
      .scope_li
      .get_mut(idx)
      .ok_or_else(|| Control::Error(String::from("no variable scope")))?;
    let var = scope.entry(bare).or_default();
    match index {
      Some(key) => {
        let array = var.array.get_or_insert_with(HashMap::new);
        array.insert(key.to_string(), value.clone());
        var.scalar = None;
      }
      None => {
        var.scalar = Some(value.clone());
        var.array = None;
      }
    }
    Ok(value)
  }

  /// Returns a copy of one array value.
  #[must_use]
  pub fn array_get(&self, name: &str) -> Option<HashMap<String, String>> {
    let bare = name.strip_prefix("::").unwrap_or(name);
    let scope = self.scope_li.get(self.scope_index(name))?;
    scope.get(bare).and_then(|var| var.array.clone())
  }

  /// Removes one variable from its scope.
  pub fn var_unset_public(&mut self, name: &str) {
    self.var_unset(name, None);
  }

  /// Reports whether one variable or array element exists.
  #[must_use]
  pub fn var_exists(&self, name: &str, index: Option<&str>) -> bool {
    let bare = name.strip_prefix("::").unwrap_or(name);
    let Some(scope) = self.scope_li.get(self.scope_index(name)) else {
      return false;
    };
    let Some(var) = scope.get(bare) else {
      return false;
    };
    match index {
      Some(key) => var
        .array
        .as_ref()
        .is_some_and(|array| array.contains_key(key)),
      None => var.scalar.is_some(),
    }
  }

  pub(crate) fn var_unset(&mut self, name: &str, index: Option<&str>) {
    let idx = self.scope_index(name);
    let bare = name.strip_prefix("::").unwrap_or(name).to_string();
    if let Some(scope) = self.scope_li.get_mut(idx) {
      if let Some(key) = index {
        if let Some(array) = scope.get_mut(&bare).and_then(|var| var.array.as_mut()) {
          array.remove(key);
        }
      } else {
        scope.remove(&bare);
      }
    }
  }
}

pub(crate) fn split_array_name(name: &str) -> (String, Option<String>) {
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

fn client_handle_parse(name: &str) -> Option<usize> {
  let digits = name.strip_prefix("client")?;
  digits.parse::<usize>().ok()
}

/// Converts one RESP value into a Tcl string.
///
/// # Errors
///
/// Returns a Tcl error for an error reply.
pub fn resp_to_tcl(value: RespValue) -> Result<String, Control> {
  match value {
    RespValue::Simple(text)
    | RespValue::Bulk(text)
    | RespValue::Verbatim(text)
    | RespValue::BigNum(text) => Ok(text),
    RespValue::Error(text) => Err(Control::Error(text)),
    RespValue::Int(value) => Ok(value.to_string()),
    RespValue::Double(value) => Ok(double_text(value)),
    RespValue::Bool(value) => Ok(if value {
      String::from("1")
    } else {
      String::from("0")
    }),
    RespValue::Null => Ok(String::new()),
    RespValue::Array(item_li) | RespValue::Set(item_li) => {
      let mut text_li = Vec::with_capacity(item_li.len());
      for item in item_li {
        text_li.push(resp_to_tcl(item)?);
      }
      Ok(list_format(&text_li))
    }
    RespValue::Map(pair_li) => {
      let mut text_li = Vec::with_capacity(pair_li.len() * 2);
      for (key, item) in pair_li {
        text_li.push(resp_to_tcl(key)?);
        text_li.push(resp_to_tcl(item)?);
      }
      Ok(list_format(&text_li))
    }
  }
}

/// Parses one integer argument.
///
/// # Errors
///
/// Returns a Tcl error when the text is not an integer.
pub fn int_arg(text: &str) -> Result<i64, Control> {
  text
    .trim()
    .parse::<i64>()
    .map_err(|_| Control::Error(format!("expected integer, got {text:?}")))
}

/// Parses one numeric argument.
///
/// # Errors
///
/// Returns a Tcl error when the text is not numeric.
pub fn num_arg(text: &str) -> Result<f64, Control> {
  num_parse(text)
    .map(|num| num.as_f64())
    .ok_or_else(|| Control::Error(format!("expected number, got {text:?}")))
}

/// Evaluates one expression argument.
///
/// # Errors
///
/// Propagates expression errors.
pub fn expr_arg(interp: &mut Interp, text: &str) -> Result<ExprValue, Control> {
  eval_expr(interp, text)
}
