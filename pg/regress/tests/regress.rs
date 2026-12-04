//! Tier-1 PostgreSQL regression gate.
//!
//! Every statement of every Tier-1 suite is parsed from the official
//! `src/test/regress/sql` corpus. Cases whose expected output is an error are
//! intentional negative tests and are skipped after the fixture confirms that
//! classification; every other statement must parse.

use std::{env, fs, path::PathBuf};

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
}

#[derive(Deserialize)]
struct Expected {
  kind: String,
}

fn crate_root() -> PathBuf {
  PathBuf::from(env!("CARGO_MANIFEST_DIR"))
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
        let ch = statement[i..].chars().next().unwrap_or('\0');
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
        let ch = statement[i..].chars().next().unwrap_or('\0');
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

fn read_json<T: for<'de> Deserialize<'de>>(path: &PathBuf) -> T {
  let text = fs::read_to_string(path)
    .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
  from_str(&text).unwrap_or_else(|error| panic!("cannot parse {}: {error}", path.display()))
}

#[test]
fn tier1_regression_corpus_parses() {
  let root = crate_root();
  let pg_root = root.join("..");
  let pg = env::var_os("PG_SOURCE")
    .map(PathBuf::from)
    .unwrap_or_else(|| {
      let vendor = pg_root.join("../../ref/protocol/postgres");
      if vendor.exists() {
        vendor
      } else {
        pg_root.join("../../../db/pg")
      }
    });
  let manifest: Manifest = read_json(&pg_root.join("tool/pg_manifest.json"));
  assert!(manifest.tier1_li.len() >= 188, "Tier-1 suite list shrank");

  let mut parsed = 0usize;
  let mut skipped = 0usize;
  let mut psql_artifact = 0usize;
  let mut failed = 0usize;
  let mut fail_li = Vec::new();
  let mut sample_li = Vec::new();

  for suite in &manifest.tier1_li {
    let sql_path = pg.join(format!("src/test/regress/sql/{}.sql", suite.name));
    let sql_raw = fs::read(&sql_path)
      .unwrap_or_else(|error| panic!("cannot read {}: {error}", sql_path.display()));
    if sql_raw.is_empty() {
      panic!("empty regression suite {}", suite.name);
    }
    let fixture_path = pg_root.join(format!("tool/pg_fixture/regress/{}.json", suite.name));
    let fixture: Fixture = read_json(&fixture_path);

    for case in &fixture.case_li {
      // `errors.sql` ends a statement with psql's `\g`; the fixture records the
      // truncated fragment as an empty case while `expected/errors.out` shows
      // `ERROR: syntax error at end of input`, so it stays an intentional
      // negative and is skipped.
      let empty_fragment = suite.name == "errors"
        && case
          .expected
          .as_ref()
          .is_some_and(|expected| expected.kind == "empty")
        && !case.statement_li.is_empty()
        && case.statement_li.iter().all(|statement| {
          statement.split_whitespace().count() <= 2 && !statement.trim_end().ends_with(';')
        });
      if case
        .expected
        .as_ref()
        .is_some_and(|expected| expected.kind == "error")
        || empty_fragment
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

  assert!(
    parsed > 10_000,
    "corpus shrank unexpectedly: {parsed} statements"
  );
  let report = root.join("target/anydb-regress-fail.txt");
  let _ = fs::write(&report, fail_li.join("\n"));
  assert!(
    failed == 0,
    "{failed} statements failed ({skipped} negative statements, {psql_artifact} psql artifacts skipped):\n{}",
    sample_li.join("\n")
  );
}

