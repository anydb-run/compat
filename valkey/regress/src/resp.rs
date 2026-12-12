//! Minimal blocking RESP2/RESP3 client used by the Valkey regression suite.
//!
//! A decoded error reply stays a value so the Tcl layer can raise it; only a
//! transport or protocol failure becomes an `Err`. Attributes are retained on
//! the client because the upstream `r attributes` method exposes them.

use std::{
  io::{Read, Write},
  net::TcpStream,
  time::Duration,
};

use crate::value::bytes_to_text;

/// One decoded RESP value.
#[derive(Debug, Clone)]
pub enum RespValue {
  /// Simple string.
  Simple(String),
  /// Error string.
  Error(String),
  /// Integer.
  Int(i64),
  /// Bulk string decoded as a Tcl value.
  Bulk(String),
  /// Array or push list.
  Array(Vec<RespValue>),
  /// Map or attribute.
  Map(Vec<(RespValue, RespValue)>),
  /// Set reply.
  Set(Vec<RespValue>),
  /// Double reply.
  Double(f64),
  /// Boolean reply.
  Bool(bool),
  /// Null reply.
  Null,
  /// Verbatim string with the four-byte format prefix removed.
  Verbatim(String),
  /// Big number text.
  BigNum(String),
}

/// One authenticated RESP connection.
pub struct Client {
  stream: TcpStream,
  buf: Vec<u8>,
  at: usize,
  /// Whether `HELLO 3` selected RESP3 on this connection.
  pub resp3: bool,
  /// Attributes attached to the last reply.
  pub last_attr: Vec<(RespValue, RespValue)>,
}

impl Client {
  /// Opens and authenticates one connection.
  ///
  /// # Errors
  ///
  /// Returns an error when the TCP connection fails or `AUTH` is rejected.
  pub fn connect(host: &str, port: u16, password: &str) -> Result<Self, String> {
    let stream =
      TcpStream::connect((host, port)).map_err(|err| format!("connect {host}:{port}: {err}"))?;
    stream
      .set_read_timeout(Some(Duration::from_secs(5)))
      .map_err(|err| format!("set read timeout: {err}"))?;
    stream
      .set_nodelay(true)
      .map_err(|err| format!("set nodelay: {err}"))?;
    let mut client = Self {
      stream,
      buf: Vec::new(),
      at: 0,
      resp3: false,
      last_attr: Vec::new(),
    };
    if !password.is_empty() {
      let reply = client.command(&[String::from("AUTH"), password.to_string()])?;
      match reply {
        RespValue::Simple(text) if text == "OK" => {}
        RespValue::Error(text) => return Err(format!("AUTH rejected: {text}")),
        other => return Err(format!("AUTH returned {other:?}")),
      }
    }
    Ok(client)
  }

  /// Sends one command and returns its reply.
  ///
  /// # Errors
  ///
  /// Returns an error on a write, read or protocol failure.
  pub fn command(&mut self, arg_li: &[String]) -> Result<RespValue, String> {
    let raw_li: Vec<Vec<u8>> = arg_li
      .iter()
      .map(|arg| crate::value::text_to_bytes(arg))
      .collect();
    self.command_raw(&raw_li)
  }

  /// Sends one raw byte command and returns its reply.
  ///
  /// # Errors
  ///
  /// Returns an error on a write, read or protocol failure.
  pub fn command_raw(&mut self, arg_li: &[Vec<u8>]) -> Result<RespValue, String> {
    let mut out = Vec::new();
    out.extend_from_slice(format!("*{}\r\n", arg_li.len()).as_bytes());
    for arg in arg_li {
      out.extend_from_slice(format!("${}\r\n", arg.len()).as_bytes());
      out.extend_from_slice(arg);
      out.extend_from_slice(b"\r\n");
    }
    self
      .stream
      .write_all(&out)
      .map_err(|err| format!("write command: {err}"))?;
    self.read_reply()
  }

  /// Reads one reply, consuming any preceding attribute frame.
  ///
  /// # Errors
  ///
  /// Returns an error on a read or protocol failure.
  pub fn read_reply(&mut self) -> Result<RespValue, String> {
    self.read_value()
  }

  fn fill(&mut self) -> Result<(), String> {
    if self.at > 0 && self.at == self.buf.len() {
      self.buf.clear();
      self.at = 0;
    }
    let mut chunk = [0_u8; 8192];
    loop {
      match self.stream.read(&mut chunk) {
        Ok(0) => return Err(String::from("connection closed by the daemon")),
        Ok(cnt) => {
          self.buf.extend_from_slice(&chunk[..cnt]);
          return Ok(());
        }
        Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
        Err(err) => return Err(format!("read reply: {err}")),
      }
    }
  }

  fn line_read(&mut self) -> Result<String, String> {
    loop {
      if let Some(pos) = self.buf[self.at..]
        .windows(2)
        .position(|pair| pair == b"\r\n")
      {
        let end = self.at + pos;
        let text = bytes_to_text(&self.buf[self.at..end]);
        self.at = end + 2;
        return Ok(text);
      }
      self.fill()?;
    }
  }

  fn exact_read(&mut self, len: usize) -> Result<Vec<u8>, String> {
    while self.buf.len() - self.at < len + 2 {
      self.fill()?;
    }
    let end = self.at + len;
    let raw = self.buf[self.at..end].to_vec();
    self.at = end + 2;
    Ok(raw)
  }

  fn read_value(&mut self) -> Result<RespValue, String> {
    let mut prefix = [0_u8; 1];
    while self.buf.len() <= self.at {
      self.fill()?;
    }
    prefix[0] = self.buf[self.at];
    self.at += 1;
    match prefix[0] {
      b'+' => Ok(RespValue::Simple(self.line_read()?)),
      b'-' => Ok(RespValue::Error(self.line_read()?)),
      b':' => {
        let text = self.line_read()?;
        text
          .parse::<i64>()
          .map(RespValue::Int)
          .map_err(|_| format!("invalid integer reply {text:?}"))
      }
      b'$' => {
        let text = self.line_read()?;
        let len = text
          .parse::<i64>()
          .map_err(|_| format!("invalid bulk length {text:?}"))?;
        if len < 0 {
          return Ok(RespValue::Null);
        }
        let raw =
          self.exact_read(usize::try_from(len).map_err(|_| String::from("bulk too long"))?)?;
        Ok(RespValue::Bulk(bytes_to_text(&raw)))
      }
      b'*' | b'>' | b'~' => {
        let text = self.line_read()?;
        let cnt = text
          .parse::<i64>()
          .map_err(|_| format!("invalid aggregate length {text:?}"))?;
        if cnt < 0 {
          return Ok(RespValue::Null);
        }
        let mut item_li = Vec::new();
        for _ in 0..cnt {
          item_li.push(self.read_value()?);
        }
        Ok(match prefix[0] {
          b'~' => RespValue::Set(item_li),
          _ => RespValue::Array(item_li),
        })
      }
      b'%' | b'|' => {
        let text = self.line_read()?;
        let cnt = text
          .parse::<i64>()
          .map_err(|_| format!("invalid map length {text:?}"))?;
        if cnt < 0 {
          return Ok(RespValue::Null);
        }
        let mut pair_li = Vec::new();
        for _ in 0..cnt {
          let key = self.read_value()?;
          let value = self.read_value()?;
          pair_li.push((key, value));
        }
        if prefix[0] == b'|' {
          self.last_attr = pair_li;
          return self.read_value();
        }
        Ok(RespValue::Map(pair_li))
      }
      b'_' => {
        self.line_read()?;
        Ok(RespValue::Null)
      }
      b',' => {
        let text = self.line_read()?;
        text
          .parse::<f64>()
          .map(RespValue::Double)
          .map_err(|_| format!("invalid double reply {text:?}"))
      }
      b'#' => {
        let text = self.line_read()?;
        Ok(RespValue::Bool(text == "t"))
      }
      b'=' => {
        let text = self.line_read()?;
        let len = text
          .parse::<i64>()
          .map_err(|_| format!("invalid verbatim length {text:?}"))?;
        let raw =
          self.exact_read(usize::try_from(len).map_err(|_| String::from("verbatim too long"))?)?;
        let text = bytes_to_text(&raw);
        Ok(RespValue::Verbatim(text.chars().skip(4).collect()))
      }
      b'(' => Ok(RespValue::BigNum(self.line_read()?)),
      b'!' => {
        let text = self.line_read()?;
        let len = text
          .parse::<i64>()
          .map_err(|_| format!("invalid blob error length {text:?}"))?;
        let raw = self
          .exact_read(usize::try_from(len).map_err(|_| String::from("blob error too long"))?)?;
        Ok(RespValue::Error(bytes_to_text(&raw)))
      }
      other => Err(format!("unknown RESP type byte 0x{other:02x}")),
    }
  }
}
