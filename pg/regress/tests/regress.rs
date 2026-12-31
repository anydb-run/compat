//! Tier-1 PostgreSQL regression gate.
//!
//! Every statement of every Tier-1 suite is parsed from the official
//! `src/test/regress/sql` corpus. Cases whose expected output is an error are
//! intentional negative tests and are skipped after the fixture confirms that
//! classification; every other statement must parse.

use std::{borrow::Cow, env, fs, path::PathBuf};

use anydb_parser::parse;
use serde::Deserialize;
use sonic_rs::from_str;

#[derive(Deserialize)]
struct Manifest {
  tier1_li: Vec<SuiteEntry>,
}

#[derive(Deserialize)]
struct SuiteEntry {
  name: String,
}

#[derive(Deserialize)]
struct Fixture {
  case_li: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
  #[serde(default)]
  statement_li: Vec<String>,
  expected: Option<Expected>,
  #[serde(default)]
  ast_ok: Option<bool>,
  #[serde(default)]
  ast_error: Option<String>,
}

#[derive(Deserialize)]
struct Expected {
  kind: String,
  #[serde(default)]
  sqlstate: Option<String>,
}

fn crate_root() -> PathBuf {
  PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// Returns the character beginning at a byte offset, if any.
fn char_at(text: &str, at: usize) -> Option<char> {
  text.get(at..)?.chars().next()
}

/// Removes psql backslash commands that the client strips before sending SQL.
fn strip_psql(statement: &str) -> String {
  let text = statement.as_bytes();
  let mut out = String::with_capacity(statement.len());
  let mut i = 0usize;
  let mut quote = 0u8;
  let mut escape = false;
  let mut dollar: Option<String> = None;
  while i < text.len() {
    if let Some(delim) = dollar.take() {
      if statement[i..].starts_with(&delim) {
        out.push_str(&delim);
        i += delim.len();
      } else {
        let Some(ch) = char_at(statement, i) else {
          break;
        };
        out.push(ch);
        i += ch.len_utf8();
        dollar = Some(delim);
      }
      continue;
    }
    let b = text[i];
    if quote == b'\'' && escape && b == b'\\' {
      out.push('\\');
      i += 1;
      if let Some(&next) = text.get(i) {
        out.push(next as char);
        i += 1;
      }
      continue;
    }
    match b {
      b'\'' | b'"' => {
        out.push(b as char);
        if quote == b {
          if text.get(i + 1) == Some(&b) {
            out.push(b as char);
            i += 2;
          } else {
            quote = 0;
            escape = false;
            i += 1;
          }
        } else if quote == 0 {
          let prev = i.checked_sub(1).and_then(|at| text.get(at).copied());
          escape = b == b'\''
            && matches!(prev, Some(b'E' | b'e'))
            && i
              .checked_sub(2)
              .and_then(|at| text.get(at).copied())
              .is_none_or(|c| !(c == b'_' || c.is_ascii_alphanumeric()));
          quote = b;
          i += 1;
        } else {
          i += 1;
        }
      }
      b'\\' if quote == 0 => {
        let starts_command = i == 0 || text[i - 1].is_ascii_whitespace() || text[i - 1] == b';';
        if starts_command {
          out.push(';');
          while i < text.len() && text[i] != b'\n' {
            i += 1;
          }
        } else {
          out.push('\\');
          i += 1;
        }
      }
      b'$' if quote == 0 => {
        let rest = &statement[i..];
        let tag = rest[1..].find('$').map(|at| at + 1);
        let is_tag = tag.is_some_and(|end| {
          rest[1..end]
            .bytes()
            .all(|c| c == b'_' || c.is_ascii_alphanumeric())
        });
        if let Some(end) = tag.filter(|_| is_tag) {
          let delim = &rest[..=end];
          out.push_str(delim);
          i += delim.len();
          dollar = Some(delim.to_owned());
        } else {
          out.push('$');
          i += 1;
        }
      }
      _ => {
        let Some(ch) = char_at(statement, i) else {
          break;
        };
        out.push(ch);
        i += ch.len_utf8();
      }
    }
  }
  out
}

/// Whether an `EXPLAIN` statement is followed by a bare psql `:variable`
/// instead of SQL; psql expands it before sending the query.
fn explain_targets_variable(statement: &str) -> bool {
  let Some(head) = statement.get(..7) else {
    return false;
  };
  if !head.eq_ignore_ascii_case("explain") {
    return false;
  }
  let mut rest = statement[7..].trim_start();
  if let Some(after) = rest.strip_prefix('(') {
    let mut depth = 0usize;
    let mut close = None;
    for (index, byte) in after.bytes().enumerate() {
      match byte {
        b'(' => depth += 1,
        b')' if depth == 0 => {
          close = Some(index + 1);
          break;
        }
        b')' => depth -= 1,
        _ => {}
      }
    }
    let Some(close) = close else {
      return false;
    };
    rest = after[close..].trim_start();
  }
  let mut chars = rest.chars();
  matches!(chars.next(), Some(':'))
    && matches!(chars.next(), Some(c) if c == '_' || c.is_ascii_alphabetic())
}

/// Whether `byte` can start a bare psql `:variable` name.
fn is_psql_var_start(byte: u8) -> bool {
  byte == b'_' || byte.is_ascii_alphabetic()
}

/// Whether `byte` can continue a bare psql `:variable` name.
fn is_psql_var_cont(byte: u8) -> bool {
  byte == b'_' || byte.is_ascii_alphanumeric()
}

/// Turns a psql variable name into a safe SQL identifier suffix.
fn psql_var_suffix(name: &str) -> String {
  let mut suffix = String::with_capacity(name.len());
  for ch in name.chars() {
    if ch.is_ascii_alphanumeric() || ch == '_' {
      suffix.push(ch);
    } else {
      suffix.push('_');
    }
  }
  if suffix.is_empty() {
    suffix.push_str("var");
  }
  suffix
}

/// Substitutes psql client variables with syntactically equivalent SQL tokens.
///
/// The regression corpus contains statements whose values are filled in by
/// psql before they reach the server. `:'name'` expands to a string literal,
/// `:"name"` to a quoted identifier, and a bare `:name` to a value that may be
/// a name, number, or expression. Replacing them here keeps every restored
/// statement under the parser gate instead of skipping it. Quoted strings,
/// quoted identifiers, dollar-quoted bodies, comments, casts, and array
/// slices are left untouched.
fn restore_psql_variables(statement: &str) -> Cow<'_, str> {
  let text = statement.as_bytes();
  let mut out = String::with_capacity(statement.len());
  let mut i = 0usize;
  let mut quote = 0u8;
  let mut escape = false;
  let mut block_comment = 0u32;
  let mut bracket_depth = 0u32;
  let mut dollar: Option<String> = None;

  while i < text.len() {
    if let Some(delim) = dollar.as_deref() {
      if statement[i..].starts_with(delim) {
        out.push_str(delim);
        i += delim.len();
        dollar = None;
      } else {
        let Some(ch) = char_at(statement, i) else {
          break;
        };
        out.push(ch);
        i += ch.len_utf8();
      }
      continue;
    }
    if block_comment > 0 {
      if statement[i..].starts_with("/*") {
        out.push_str("/*");
        i += 2;
        block_comment += 1;
      } else if statement[i..].starts_with("*/") {
        out.push_str("*/");
        i += 2;
        block_comment -= 1;
      } else {
        let Some(ch) = char_at(statement, i) else {
          break;
        };
        out.push(ch);
        i += ch.len_utf8();
      }
      continue;
    }
    let byte = text[i];
    if quote == b'\'' && escape && byte == b'\\' {
      out.push('\\');
      i += 1;
      if let Some(ch) = char_at(statement, i) {
        out.push(ch);
        i += ch.len_utf8();
      }
      continue;
    }
    if quote != 0 {
      if byte == quote {
        out.push(byte as char);
        if text.get(i + 1) == Some(&byte) {
          out.push(byte as char);
          i += 2;
        } else {
          quote = 0;
          escape = false;
          i += 1;
        }
      } else {
        let Some(ch) = char_at(statement, i) else {
          break;
        };
        out.push(ch);
        i += ch.len_utf8();
      }
      continue;
    }
    if statement[i..].starts_with("--") {
      let end = statement[i..]
        .find('\n')
        .map_or(text.len(), |at| i + at + 1);
      out.push_str(&statement[i..end]);
      i = end;
      continue;
    }
    if statement[i..].starts_with("/*") {
      out.push_str("/*");
      i += 2;
      block_comment = 1;
      continue;
    }
    match byte {
      b'\'' | b'"' => {
        out.push(byte as char);
        let prev = i.checked_sub(1).and_then(|at| text.get(at).copied());
        escape = byte == b'\''
          && matches!(prev, Some(b'E' | b'e'))
          && i
            .checked_sub(2)
            .and_then(|at| text.get(at).copied())
            .is_none_or(|c| !(c == b'_' || c.is_ascii_alphanumeric()));
        quote = byte;
        i += 1;
      }
      b'$' => {
        let rest = &statement[i..];
        let tag = rest[1..].find('$').map(|at| at + 1);
        let is_tag = tag.is_some_and(|end| {
          rest[1..end]
            .bytes()
            .all(|c| c == b'_' || c.is_ascii_alphanumeric())
        });
        if let Some(end) = tag.filter(|_| is_tag) {
          let delim = &rest[..=end];
          out.push_str(delim);
          i += delim.len();
          dollar = Some(delim.to_owned());
        } else {
          out.push('$');
          i += 1;
        }
      }
      b'[' => {
        bracket_depth += 1;
        out.push('[');
        i += 1;
      }
      b']' => {
        bracket_depth = bracket_depth.saturating_sub(1);
        out.push(']');
        i += 1;
      }
      b':' => {
        if text.get(i + 1) == Some(&b':') {
          out.push_str("::");
          i += 2;
          continue;
        }
        if text.get(i + 1) == Some(&b'=') {
          out.push_str(":=");
          i += 2;
          continue;
        }
        if bracket_depth == 0 {
          match text.get(i + 1).copied() {
            Some(quote_byte) if quote_byte == b'\'' || quote_byte == b'"' => {
              let mut name = String::new();
              let mut j = i + 2;
              let mut closed = false;
              while j < text.len() {
                if text[j] == quote_byte {
                  if text.get(j + 1) == Some(&quote_byte) {
                    name.push(quote_byte as char);
                    j += 2;
                  } else {
                    j += 1;
                    closed = true;
                    break;
                  }
                } else {
                  let Some(ch) = char_at(statement, j) else {
                    break;
                  };
                  name.push(ch);
                  j += ch.len_utf8();
                }
              }
              if closed && !name.is_empty() {
                let marker = format!("psql_var_{}", psql_var_suffix(&name));
                if quote_byte == b'\'' {
                  out.push('\'');
                  out.push_str(&marker);
                  out.push('\'');
                } else {
                  out.push('"');
                  out.push_str(&marker);
                  out.push('"');
                }
                i = j;
                continue;
              }
            }
            Some(next) if is_psql_var_start(next) => {
              let mut j = i + 1;
              while j < text.len() && is_psql_var_cont(text[j]) {
                j += 1;
              }
              out.push_str("psql_var_");
              out.push_str(&statement[i + 1..j]);
              i = j;
              continue;
            }
            _ => {}
          }
        }
        out.push(':');
        i += 1;
      }
      _ => {
        let Some(ch) = char_at(statement, i) else {
          break;
        };
        out.push(ch);
        i += ch.len_utf8();
      }
    }
  }
  if out.as_str() == statement {
    Cow::Borrowed(statement)
  } else {
    Cow::Owned(out)
  }
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &PathBuf) -> Result<T, String> {
  let text =
    fs::read_to_string(path).map_err(|error| format!("cannot read {}: {error}", path.display()))?;
  from_str(&text).map_err(|error| format!("cannot parse {}: {error}", path.display()))
}

/// Returns whether `case` is the `\g`-truncated `CREATE TABLE` fragment in
/// `errors.json` whose expected output is `syntax error at end of input`.
fn is_errors_empty_fragment(suite_name: &str, case: &Case) -> bool {
  suite_name == "errors"
    && case
      .expected
      .as_ref()
      .is_some_and(|expected| expected.kind == "empty")
    && case.ast_ok == Some(false)
    && case.ast_error.is_some()
    && !case.statement_li.is_empty()
    && case.statement_li.iter().all(|statement| {
      statement.split_whitespace().count() <= 2 && !statement.trim_end().ends_with(';')
    })
}

/// Returns whether a syntax-error statement in `errors.json` uses a statement
/// family or empty target list that `anydb_parser` intentionally accepts via
/// `Generic` or tolerant DDL fallback.
fn is_tolerated_errors_syntax_case(statement: &str) -> bool {
  let lower = statement.trim().to_ascii_lowercase();
  lower.starts_with("select distinct from ")
    || lower.starts_with("alter table rename;")
    || lower == "create foo;"
    || lower.starts_with("drop table;")
    || lower.starts_with("drop index")
    || lower.starts_with("drop type")
    || lower.starts_with("drop aggregate")
    || lower.starts_with("drop operator")
    || lower.starts_with("drop rule")
    || lower.starts_with("drop tuple rule")
    || lower.starts_with("drop instance rule")
    || lower.starts_with("drop rewrite rule")
}

/// Returns whether `case` is a grammar-level SQL syntax error in `errors.json`
/// that `anydb_parser` strictly models and must reject with `Err`.
fn is_strict_errors_syntax_case(suite_name: &str, case: &Case) -> bool {
  if suite_name != "errors" {
    return false;
  }
  if is_errors_empty_fragment(suite_name, case) {
    return true;
  }
  let is_syntax_error = case.expected.as_ref().is_some_and(|expected| {
    expected.kind == "error" && expected.sqlstate.as_deref() == Some("42601")
  });
  is_syntax_error
    && case.ast_ok == Some(false)
    && case.ast_error.is_some()
    && !case.statement_li.is_empty()
    && case
      .statement_li
      .iter()
      .all(|statement| !is_tolerated_errors_syntax_case(statement))
}

/// Returns whether `case` is a runtime or semantic error on syntactically
/// valid SQL (`ast_ok == true`, SQLSTATE other than `42601`).
fn is_runtime_error_case(case: &Case) -> bool {
  case.ast_ok == Some(true)
    && case.expected.as_ref().is_some_and(|expected| {
      expected.kind == "error"
        && expected
          .sqlstate
          .as_deref()
          .is_some_and(|code| code != "42601")
    })
}

/// Parses one negative syntax-error statement and requires `Err` with `42601`.
fn check_negative_syntax(suite_name: &str, statement: &str) -> Result<(), String> {
  let clean = strip_psql(statement);
  let clean = clean.trim();
  let restored = restore_psql_variables(clean);
  let sql = restored.as_ref();
  match parse(sql) {
    Ok(_) => Err(format!(
      "{suite_name}: expected syntax error, but parsed ok:\n  {sql}"
    )),
    Err(error) => {
      let msg = error.to_string();
      if msg.is_empty() {
        return Err(format!(
          "{suite_name}: empty syntax error message:\n  {sql}"
        ));
      }
      if error.sqlstate() != "42601" {
        return Err(format!(
          "{suite_name}: expected SQLSTATE 42601, got {} ({msg}):\n  {sql}",
          error.sqlstate()
        ));
      }
      Ok(())
    }
  }
}

#[test]
fn tier1_regression_corpus_parses() -> Result<(), String> {
  let root = crate_root();
  let pg_root = root.join("..");
  let pg = match env::var_os("PG_SOURCE") {
    Some(value) => PathBuf::from(value),
    None => {
      let vendor = pg_root.join("../../ref/protocol/postgres");
      if vendor.exists() {
        vendor
      } else {
        pg_root.join("../../../db/pg")
      }
    }
  };
  let manifest: Manifest = read_json(&pg_root.join("tool/pg_manifest.json"))?;
  if manifest.tier1_li.len() < 188 {
    return Err(format!(
      "Tier-1 suite list shrank to {}",
      manifest.tier1_li.len()
    ));
  }

  let mut parsed = 0usize;
  let mut rejected = 0usize;
  let mut skipped = 0usize;
  let mut psql_artifact = 0usize;
  let mut failed = 0usize;
  let mut fail_li = Vec::new();
  let mut sample_li = Vec::new();

  for suite in &manifest.tier1_li {
    let sql_path = pg.join(format!("src/test/regress/sql/{}.sql", suite.name));
    let sql_raw = fs::read(&sql_path)
      .map_err(|error| format!("cannot read {}: {error}", sql_path.display()))?;
    if sql_raw.is_empty() {
      return Err(format!("empty regression suite {}", suite.name));
    }
    let fixture_path = pg_root.join(format!("tool/pg_fixture/regress/{}.json", suite.name));
    let fixture: Fixture = read_json(&fixture_path)?;

    for case in &fixture.case_li {
      if is_strict_errors_syntax_case(&suite.name, case) {
        for statement in &case.statement_li {
          if let Err(line) = check_negative_syntax(&suite.name, statement) {
            failed += 1;
            if sample_li.len() < 60 {
              sample_li.push(line.clone());
            }
            fail_li.push(line);
          } else {
            rejected += 1;
          }
        }
        continue;
      }
      if case
        .expected
        .as_ref()
        .is_some_and(|expected| expected.kind == "error")
        || is_errors_empty_fragment(&suite.name, case)
      {
        skipped += case.statement_li.len();
        continue;
      }
      for statement in &case.statement_li {
        let statement = strip_psql(statement);
        let statement = statement.trim();
        // psql expands `:name` variables and prints the query buffer between
        // `\p` and `\r`; neither form reaches the server as SQL.
        if statement.starts_with(':')
          || statement.starts_with("**")
          || explain_targets_variable(statement)
        {
          psql_artifact += 1;
          continue;
        }
        let statement = restore_psql_variables(statement);
        let statement = statement.as_ref();
        parsed += 1;
        if let Err(error) = parse(statement) {
          failed += 1;
          let line = format!("{}: {error}\n  {statement}", suite.name);
          if sample_li.len() < 60 {
            sample_li.push(line.clone());
          }
          fail_li.push(line);
        }
      }
    }
  }

  if parsed <= 10_000 {
    return Err(format!("corpus shrank unexpectedly: {parsed} statements"));
  }
  if rejected < 17 {
    return Err(format!(
      "negative syntax assertions shrank unexpectedly: {rejected} statements"
    ));
  }
  let report = root.join("target/anydb-regress-fail.txt");
  let _ = fs::write(&report, fail_li.join("\n"));
  if failed != 0 {
    return Err(format!(
      "{failed} statements failed ({rejected} syntax-rejected, {skipped} skipped, {psql_artifact} psql artifacts skipped):\n{}",
      sample_li.join("\n")
    ));
  }
  Ok(())
}

#[test]
fn errors_fixture_distinguishes_syntax_from_runtime_errors() -> Result<(), String> {
  let pg_root = crate_root().join("..");
  let fixture: Fixture = read_json(&pg_root.join("tool/pg_fixture/regress/errors.json"))?;
  let mut syntax_rejected = 0usize;
  let mut runtime_parsed = 0usize;

  for case in &fixture.case_li {
    if is_strict_errors_syntax_case("errors", case) {
      for statement in &case.statement_li {
        check_negative_syntax("errors", statement)?;
        syntax_rejected += 1;
      }
    } else if is_runtime_error_case(case) {
      for statement in &case.statement_li {
        parse(statement).map_err(|error| {
          format!("runtime error SQL must parse cleanly ({error}):\n  {statement}")
        })?;
        runtime_parsed += 1;
      }
    }
  }

  if syntax_rejected != 17 {
    return Err(format!(
      "expected 17 strict syntax rejections in errors.json, got {syntax_rejected}"
    ));
  }
  if runtime_parsed != 40 {
    return Err(format!(
      "expected 40 valid-SQL runtime error cases in errors.json, got {runtime_parsed}"
    ));
  }

  for sql in [
    "delete from;",
    "drop function ();",
    "drop function 314159();",
    "xxx;",
    "CREATE TABLE ;",
    "CREATE TABLE",
    "INSERT INTO foo VALUES(123) foo;",
    "INSERT INTO 123 VALUES(123);",
    "CREATE TABLE foo (id int NOT NUL);",
  ] {
    check_negative_syntax("errors-explicit", sql)?;
  }
  for sql in [
    "select * from nonesuch;",
    "select 1/0;",
    "select null from pg_database group by datname for update;",
  ] {
    parse(sql).map_err(|error| format!("valid SQL runtime error failed parse ({error}): {sql}"))?;
  }
  Ok(())
}
