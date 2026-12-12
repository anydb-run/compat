//! Small Tcl parser for expression command substitutions.
//!
//! The converter parses whole files; expressions passed as brace-quoted words
//! still contain `$var` and `[command]` text that `expr` must substitute at
//! runtime. This parser rebuilds just those fragments into the same AST the
//! converter emits.

use crate::ast::{Command, PART_CMD, PART_TEXT, PART_VAR, Part, Script, Word};

struct Scanner {
  ch_li: Vec<char>,
  at: usize,
  line: usize,
}

impl Scanner {
  fn new(src: &str) -> Self {
    Self {
      ch_li: src.chars().collect(),
      at: 0,
      line: 1,
    }
  }

  fn peek(&self) -> Option<char> {
    self.ch_li.get(self.at).copied()
  }

  fn step(&mut self, cnt: usize) {
    for _ in 0..cnt {
      if self.ch_li.get(self.at) == Some(&'\n') {
        self.line += 1;
      }
      self.at += 1;
    }
  }

  fn escape_read(&mut self) -> String {
    let Some(ch) = self.ch_li.get(self.at + 1).copied() else {
      return String::from("\\");
    };
    if ch == '\n' {
      self.step(2);
      while matches!(self.peek(), Some(' ' | '\t')) {
        self.step(1);
      }
      return String::from(" ");
    }
    self.step(2);
    match ch {
      'n' => String::from("\n"),
      'r' => String::from("\r"),
      't' => String::from("\t"),
      'a' => String::from("\x07"),
      'b' => String::from("\x08"),
      'f' => String::from("\x0c"),
      'v' => String::from("\x0b"),
      other => other.to_string(),
    }
  }

  fn var_name_read(&mut self) -> String {
    if self.peek() == Some('{') {
      self.step(1);
      let begin = self.at;
      while self.peek().is_some_and(|ch| ch != '}') {
        self.step(1);
      }
      let name: String = self.ch_li[begin..self.at].iter().collect();
      if self.peek() == Some('}') {
        self.step(1);
      }
      return name;
    }
    let begin = self.at;
    loop {
      if self
        .peek()
        .is_some_and(|ch| ch == '_' || ch.is_ascii_alphanumeric())
      {
        self.step(1);
        continue;
      }
      if self.peek() == Some(':') && self.ch_li.get(self.at + 1) == Some(&':') {
        self.step(2);
        continue;
      }
      break;
    }
    self.ch_li[begin..self.at].iter().collect()
  }

  fn part_read(&mut self, stop: Option<char>, bare: bool, close: Option<char>) -> Vec<Part> {
    let mut part_li = Vec::new();
    let mut text = String::new();
    while let Some(ch) = self.peek() {
      if stop == Some(ch) {
        break;
      }
      if bare && (matches!(ch, ' ' | '\t' | '\n' | ';') || close == Some(ch)) {
        break;
      }
      if ch == '\\' {
        text.push_str(&self.escape_read());
        continue;
      }
      if ch == '$' {
        self.step(1);
        let name = self.var_name_read();
        if name.is_empty() {
          text.push('$');
          continue;
        }
        if !text.is_empty() {
          part_li.push(Part {
            kind: PART_TEXT,
            text: Some(std::mem::take(&mut text)),
            name: None,
            index: None,
            script: None,
          });
        }
        let index = if self.peek() == Some('(') {
          self.step(1);
          let index = self.part_read(Some(')'), true, None);
          if self.peek() == Some(')') {
            self.step(1);
          }
          Some(index)
        } else {
          None
        };
        part_li.push(Part {
          kind: PART_VAR,
          text: None,
          name: Some(name),
          index,
          script: None,
        });
        continue;
      }
      if ch == '[' {
        self.step(1);
        if !text.is_empty() {
          part_li.push(Part {
            kind: PART_TEXT,
            text: Some(std::mem::take(&mut text)),
            name: None,
            index: None,
            script: None,
          });
        }
        let script = self.script_read(Some(']'));
        if self.peek() == Some(']') {
          self.step(1);
        }
        part_li.push(Part {
          kind: PART_CMD,
          text: None,
          name: None,
          index: None,
          script: Some(script),
        });
        continue;
      }
      text.push(ch);
      self.step(1);
    }
    if !text.is_empty() || part_li.is_empty() {
      part_li.push(Part {
        kind: PART_TEXT,
        text: Some(text),
        name: None,
        index: None,
        script: None,
      });
    }
    part_li
  }

  fn braced_read(&mut self) -> Result<Word, String> {
    self.step(1);
    let mut depth = 1;
    let mut text = String::new();
    while let Some(ch) = self.peek() {
      if ch == '\\' && self.ch_li.get(self.at + 1) == Some(&'\n') {
        self.step(2);
        while matches!(self.peek(), Some(' ' | '\t')) {
          self.step(1);
        }
        text.push(' ');
        continue;
      }
      if ch == '\\' {
        text.push(ch);
        self.step(1);
        continue;
      }
      if ch == '{' {
        depth += 1;
      } else if ch == '}' {
        depth -= 1;
        if depth == 0 {
          self.step(1);
          return Ok(Word {
            braced: true,
            part_li: vec![Part {
              kind: PART_TEXT,
              text: Some(text),
              name: None,
              index: None,
              script: None,
            }],
          });
        }
      }
      text.push(ch);
      self.step(1);
    }
    Err(format!("line {}: unterminated braced word", self.line))
  }

  fn quoted_read(&mut self) -> Result<Word, String> {
    self.step(1);
    let part_li = self.part_read(Some('"'), false, None);
    if self.peek() != Some('"') {
      return Err(format!("line {}: unterminated quoted word", self.line));
    }
    self.step(1);
    Ok(Word {
      braced: false,
      part_li,
    })
  }

  fn word_read(&mut self, close: Option<char>) -> Result<Word, String> {
    match self.peek() {
      Some('{') => self.braced_read(),
      Some('"') => self.quoted_read(),
      _ => Ok(Word {
        braced: false,
        part_li: self.part_read(None, true, close),
      }),
    }
  }

  fn command_read(&mut self, close: Option<char>) -> Result<Command, String> {
    let line = self.line;
    let mut word_li = Vec::new();
    loop {
      while matches!(self.peek(), Some(' ' | '\t')) {
        self.step(1);
      }
      let Some(ch) = self.peek() else {
        break;
      };
      if matches!(ch, '\n' | ';') || close == Some(ch) {
        break;
      }
      word_li.push(self.word_read(close)?);
    }
    Ok(Command { line, word_li })
  }

  fn separator_skip(&mut self) {
    loop {
      match self.peek() {
        Some(' ' | '\t' | '\n' | ';') => self.step(1),
        Some('#') => {
          while self.peek().is_some_and(|ch| ch != '\n') {
            self.step(1);
          }
        }
        _ => return,
      }
    }
  }

  fn script_read(&mut self, close: Option<char>) -> Script {
    let mut command_li = Vec::new();
    loop {
      self.separator_skip();
      let Some(ch) = self.peek() else {
        break;
      };
      if close == Some(ch) {
        break;
      }
      let Ok(command) = self.command_read(close) else {
        break;
      };
      if !command.word_li.is_empty() {
        command_li.push(command);
      }
    }
    command_li
  }
}

/// Parses one Tcl script into the converter AST.
///
/// # Errors
///
/// Returns an error on an unterminated braced or quoted word.
pub fn parse_script(src: &str) -> Result<Script, String> {
  let mut scanner = Scanner::new(src);
  Ok(scanner.script_read(None))
}
