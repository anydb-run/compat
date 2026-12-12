//! Tcl array and dictionary commands.

use crate::{
  builtin::list_of,
  interp::{Control, Interp, int_arg},
  value::{glob_match, list_format},
};

pub(crate) fn cmd_array(interp: &mut Interp, arg_li: &[String]) -> Result<String, Control> {
  let Some(sub) = arg_li.first().map(String::as_str) else {
    return Err(Control::Error(String::from("wrong # args: array")));
  };
  let name = arg_li.get(1).cloned().unwrap_or_default();
  match sub {
    "set" => {
      let pair_li = list_of(arg_li.get(2).map(String::as_str).unwrap_or(""))?;
      let mut idx = 0;
      while idx + 1 < pair_li.len() {
        interp.var_set(&name, Some(&pair_li[idx]), pair_li[idx + 1].clone())?;
        idx += 2;
      }
      Ok(String::new())
    }
    "get" => {
      let pattern = arg_li.get(2).cloned().unwrap_or_else(|| String::from("*"));
      let mut key_li = Vec::new();
      let mut flat_li = Vec::new();
      let Some(array) = interp.array_get(&name) else {
        return Ok(String::new());
      };
      for (key, value) in array {
        if glob_match(&pattern, &key) {
          key_li.push(key);
          flat_li.push(value);
        }
      }
      let mut out = Vec::with_capacity(key_li.len() * 2);
      for (idx, key) in key_li.into_iter().enumerate() {
        out.push(key);
        out.push(flat_li[idx].clone());
      }
      Ok(list_format(&out))
    }
    "names" => {
      let pattern = arg_li.get(2).cloned().unwrap_or_else(|| String::from("*"));
      let Some(array) = interp.array_get(&name) else {
        return Ok(String::new());
      };
      let mut key_li: Vec<String> = array
        .into_keys()
        .filter(|key| glob_match(&pattern, key))
        .collect();
      key_li.sort();
      Ok(list_format(&key_li))
    }
    "exists" => Ok(if interp.array_get(&name).is_some() {
      String::from("1")
    } else {
      String::from("0")
    }),
    "size" => Ok(
      interp
        .array_get(&name)
        .map_or(0, |array| array.len())
        .to_string(),
    ),
    "unset" => {
      interp.var_unset_public(&name);
      Ok(String::new())
    }
    _ => Err(Control::Error(format!("unknown array subcommand {sub}"))),
  }
}

pub(crate) fn cmd_dict(interp: &mut Interp, arg_li: &[String]) -> Result<String, Control> {
  let Some(sub) = arg_li.first().map(String::as_str) else {
    return Err(Control::Error(String::from("wrong # args: dict")));
  };
  match sub {
    "create" => Ok(list_format(&arg_li[1..])),
    "get" => {
      let mut flat_li = list_of(arg_li.get(1).map(String::as_str).unwrap_or(""))?;
      for key in &arg_li[2..] {
        let Some(pos) = flat_li.iter().position(|item| item == key) else {
          return Ok(String::new());
        };
        let value = flat_li.get(pos + 1).cloned().unwrap_or_default();
        flat_li = list_of(&value)?;
      }
      if flat_li.is_empty() {
        Ok(String::new())
      } else {
        Ok(flat_li.join(" "))
      }
    }
    "exists" => {
      let mut flat_li = list_of(arg_li.get(1).map(String::as_str).unwrap_or(""))?;
      for key in &arg_li[2..] {
        let Some(pos) = flat_li.iter().position(|item| item == key) else {
          return Ok(String::from("0"));
        };
        let value = flat_li.get(pos + 1).cloned().unwrap_or_default();
        flat_li = list_of(&value)?;
      }
      Ok(String::from("1"))
    }
    "keys" => {
      let flat_li = list_of(arg_li.get(1).map(String::as_str).unwrap_or(""))?;
      let mut key_li = Vec::new();
      let mut idx = 0;
      while idx + 1 < flat_li.len() {
        key_li.push(flat_li[idx].clone());
        idx += 2;
      }
      Ok(list_format(&key_li))
    }
    "values" => {
      let flat_li = list_of(arg_li.get(1).map(String::as_str).unwrap_or(""))?;
      let mut value_li = Vec::new();
      let mut idx = 0;
      while idx + 1 < flat_li.len() {
        value_li.push(flat_li[idx + 1].clone());
        idx += 2;
      }
      Ok(list_format(&value_li))
    }
    "size" => {
      let flat_li = list_of(arg_li.get(1).map(String::as_str).unwrap_or(""))?;
      Ok((flat_li.len() / 2).to_string())
    }
    "merge" => {
      let mut flat_li = Vec::new();
      for item in &arg_li[1..] {
        flat_li.extend(list_of(item)?);
      }
      Ok(list_format(&flat_li))
    }
    "set" | "unset" | "incr" | "append" | "lappend" => {
      let name = arg_li.get(1).cloned().unwrap_or_default();
      let key = arg_li.get(2).cloned().unwrap_or_default();
      let current = interp.var_get(&name, None).unwrap_or_default();
      let mut flat_li = list_of(&current)?;
      let pos = flat_li.iter().position(|item| item == &key);
      let value = match sub {
        "set" => arg_li.get(3).cloned().unwrap_or_default(),
        "unset" => {
          if let Some(pos) = pos {
            flat_li.drain(pos..(pos + 2).min(flat_li.len()));
          }
          let text = list_format(&flat_li);
          interp.var_set(&name, None, text.clone())?;
          return Ok(text);
        }
        "incr" => {
          let step = arg_li.get(3).map_or(Ok(1), |text| int_arg(text))?;
          let old = pos
            .and_then(|pos| flat_li.get(pos + 1))
            .and_then(|text| text.trim().parse::<i64>().ok())
            .unwrap_or(0);
          (old + step).to_string()
        }
        "append" => {
          let mut text = pos
            .and_then(|pos| flat_li.get(pos + 1))
            .cloned()
            .unwrap_or_default();
          text.push_str(arg_li.get(3).map(String::as_str).unwrap_or(""));
          text
        }
        _ => {
          let mut item_li = pos
            .and_then(|pos| flat_li.get(pos + 1))
            .map(|text| list_of(text).unwrap_or_default())
            .unwrap_or_default();
          item_li.extend(arg_li[3..].iter().cloned());
          list_format(&item_li)
        }
      };
      match pos {
        Some(pos) => {
          if pos + 1 < flat_li.len() {
            flat_li[pos + 1] = value;
          } else {
            flat_li.push(value);
          }
        }
        None => {
          flat_li.push(key);
          flat_li.push(value);
        }
      }
      let text = list_format(&flat_li);
      interp.var_set(&name, None, text.clone())?;
      Ok(text)
    }
    _ => Err(Control::Error(format!("unknown dict subcommand {sub}"))),
  }
}
