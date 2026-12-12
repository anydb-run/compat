//! Serialized Tcl tree consumed by the Rust replay runtime.
//!
//! `valkeyConvert.js` emits one JSON file per upstream suite: the full
//! file-scope script plus the metadata of every runnable `test` case. The
//! runtime re-evaluates the script for one case at a time and executes only the
//! matching test body, which reproduces upstream file-scope setup exactly.

use serde::Deserialize;

/// Literal text part.
pub const PART_TEXT: u8 = 1;
/// Variable reference part.
pub const PART_VAR: u8 = 2;
/// Command substitution part.
pub const PART_CMD: u8 = 3;

/// One parsed Tcl source file.
#[derive(Debug, Clone, Deserialize)]
pub struct CaseFile {
  /// Upstream relative path, used in failure messages.
  pub file: String,
  /// Full file-scope script, including every `test` command.
  pub script: Script,
  /// Runnable cases in registration order.
  #[serde(default)]
  pub case_li: Vec<CaseMeta>,
}

/// One runnable `test` registration.
#[derive(Debug, Clone, Deserialize)]
pub struct CaseMeta {
  /// Upstream test name.
  pub name: String,
  /// Static skip reason written by the converter.
  #[serde(default)]
  pub skip: Option<String>,
}

/// A command list.
pub type Script = Vec<Command>;

/// One Tcl command.
#[derive(Debug, Clone, Deserialize)]
pub struct Command {
  /// Source line for diagnostics.
  #[serde(default)]
  pub line: usize,
  /// Command words.
  pub word_li: Vec<Word>,
}

/// One Tcl word.
#[derive(Debug, Clone, Deserialize)]
pub struct Word {
  /// Whether the word was brace-quoted.
  #[serde(default)]
  pub braced: bool,
  /// Substitution parts.
  pub part_li: Vec<Part>,
}

/// One substitution part of a word.
#[derive(Debug, Clone, Deserialize)]
pub struct Part {
  /// Part kind.
  pub kind: u8,
  /// Literal text for [`PART_TEXT`].
  #[serde(default)]
  pub text: Option<String>,
  /// Variable name for [`PART_VAR`].
  #[serde(default)]
  pub name: Option<String>,
  /// Array index parts for a variable reference.
  #[serde(default)]
  pub index: Option<Vec<Part>>,
  /// Nested script for [`PART_CMD`].
  #[serde(default)]
  pub script: Option<Script>,
}
