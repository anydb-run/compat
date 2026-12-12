#!/usr/bin/env -S bun
// Tcl value semantics used by the structural converter.
//
// A Tcl value is a byte string. The converter keeps it as a one-byte-per-code
// point JavaScript string; helpers convert to and from `Buffer` where the wire
// needs raw bytes. Lists, expressions, glob matching and `format` follow the
// subset the upstream unit tests rely on.

export const NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/,
  INT_RE = /^[+-]?\d+$/,
  fail = (msg) => {
    throw new Error('tclValue: ' + msg)
  },
  codeChar = (ch) => ch,
  isSpace = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r',
  // Decodes one backslash escape of a list or substitution source.
  backslashRead = (text, at) => {
    const ch = text[at + 1]
    if (ch === undefined) return ['\\', at + 1]
    if (ch === '\n')
      return [' ', text[at + 2] === ' ' || text[at + 2] === '\t' ? at + 3 : at + 2]
    if (ch === 'n') return ['\n', at + 2]
    if (ch === 'r') return ['\r', at + 2]
    if (ch === 't') return ['\t', at + 2]
    if (ch === 'a') return ['\x07', at + 2]
    if (ch === 'b') return ['\b', at + 2]
    if (ch === 'f') return ['\f', at + 2]
    if (ch === 'v') return ['\v', at + 2]
    if (ch === 'x') {
      const match = /^[0-9a-fA-F]{1,2}/.exec(text.slice(at + 2))
      if (match) return [String.fromCharCode(parseInt(match[0], 16)), at + 2 + match[0].length]
    }
    if (ch === 'u') {
      const match = /^[0-9a-fA-F]{1,4}/.exec(text.slice(at + 2))
      if (match) return [String.fromCodePoint(parseInt(match[0], 16)), at + 2 + match[0].length]
    }
    if (ch >= '0' && ch <= '7') {
      const match = /^[0-7]{1,3}/.exec(text.slice(at + 1))
      return [String.fromCharCode(parseInt(match[0], 8) & 0xff), at + 1 + match[0].length]
    }
    return [ch, at + 2]
  },
  // Parses one Tcl list into its element strings.
  listParse = (text) => {
    const item_li = []
    let at = 0
    for (;;) {
      while (at < text.length && isSpace(text[at])) ++at
      if (at >= text.length) break
      let item = ''
      if (text[at] === '{') {
        let depth = 1
        ++at
        while (at < text.length && depth > 0) {
          const ch = text[at]
          if (ch === '\\' && text[at + 1] === '\n') {
            const [value, next] = backslashRead(text, at)
            item += value
            at = next
            continue
          }
          if (ch === '{') ++depth
          else if (ch === '}') {
            --depth
            if (depth === 0) {
              ++at
              break
            }
          }
          item += ch
          ++at
        }
        if (depth > 0) fail('unbalanced braces in list ' + text)
      } else if (text[at] === '"') {
        ++at
        while (at < text.length && text[at] !== '"') {
          if (text[at] === '\\') {
            const [value, next] = backslashRead(text, at)
            item += value
            at = next
          } else {
            item += text[at]
            ++at
          }
        }
        if (at >= text.length) fail('unbalanced quote in list ' + text)
        ++at
      } else {
        while (at < text.length && !isSpace(text[at])) {
          if (text[at] === '\\') {
            const [value, next] = backslashRead(text, at)
            item += value
            at = next
          } else {
            item += text[at]
            ++at
          }
        }
      }
      item_li.push(item)
      if (at < text.length && !isSpace(text[at]))
        fail('trailing characters in list ' + text)
    }
    return item_li
  },
  braceBalanced = (text) => {
    let depth = 0,
      escaped = false
    for (const ch of text) {
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if (ch === '{') ++depth
      else if (ch === '}') {
        --depth
        if (depth < 0) return false
      }
    }
    return depth === 0
  },
  BARE_RE = /^[^\s{}"\\;\[\]$]+$/,
  // Formats one element the way Tcl's `list` command does.
  listItemFormat = (item) => {
    if (item === '') return '{}'
    if (BARE_RE.test(item) && !item.startsWith('#')) return item
    if (
      braceBalanced(item) &&
      !item.endsWith('\\') &&
      !item.includes('\n') &&
      !item.includes('\r')
    )
      return '{' + item + '}'
    let out = ''
    for (const ch of item) {
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || '{}"\\;[]$'.includes(ch))
        out += '\\' + ch
      else out += ch
    }
    return out
  },
  listFormat = (item_li) => item_li.map(listItemFormat).join(' '),
  // Tcl numeric parse: integers and doubles only, never boolean words.
  numParse = (text) => {
    const value = text.trim()
    if (INT_RE.test(value)) {
      const num = Number(value)
      if (Number.isSafeInteger(num)) return { kind: 0, value: num }
      return { kind: 1, value: num }
    }
    if (NUM_RE.test(value)) return { kind: 1, value: Number(value) }
    return null
  },
  numText = (num) => {
    if (Number.isInteger(num)) return String(num)
    if (Number.isNaN(num)) return 'NaN'
    if (num === Infinity) return 'Inf'
    if (num === -Infinity) return '-Inf'
    return String(num)
  },
  truthy = (value) => {
    if (typeof value === 'number') return value !== 0
    const parsed = numParse(value)
    if (parsed !== null) return parsed.value !== 0
    if (value === 'true') return true
    if (value === 'false') return false
    fail('expected boolean value, got ' + JSON.stringify(value))
  },
  valueText = (value) =>
    typeof value === 'string' ? value : typeof value === 'number' ? numText(value) : value === true ? '1' : '0',
  // Substitutes `$`, `[script]` and backslashes in one flat string.
  quoteText = (text) => '"' + text.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"',
  substText = (text, env, quote = false) => {
    let out = '',
      at = 0
    while (at < text.length) {
      const ch = text[at]
      if (ch === '\\') {
        const [value, next] = backslashRead(text, at)
        out += value
        at = next
        continue
      }
      if (ch === '$') {
        let name = ''
        if (text[at + 1] === '{') {
          const end = text.indexOf('}', at + 2)
          if (end < 0) fail('unterminated ${ in ' + text)
          name = text.slice(at + 2, end)
          at = end + 1
        } else {
          let idx = at + 1
          for (;;) {
            if (idx < text.length && /[A-Za-z0-9_]/.test(text[idx])) {
              ++idx
              continue
            }
            if (text[idx] === ':' && text[idx + 1] === ':') {
              idx += 2
              continue
            }
            break
          }
          name = text.slice(at + 1, idx)
          at = idx
        }
        if (name === '') {
          out += '$'
          continue
        }
        if (text[at] === '(') {
          const end = text.indexOf(')', at + 1)
          if (end < 0) fail('unterminated array index in ' + text)
          const value = env.var(name, substText(text.slice(at + 1, end), env))
          out += quote ? quoteText(value) : value
          at = end + 1
        } else {
          const value = env.var(name, null)
          out += quote ? quoteText(value) : value
        }
        continue
      }
      if (ch === '[') {
        let depth = 1,
          idx = at + 1
        while (idx < text.length && depth > 0) {
          if (text[idx] === '[') ++depth
          else if (text[idx] === ']') --depth
          ++idx
        }
        if (depth > 0) fail('unterminated bracket in ' + text)
        const value = env.cmd(text.slice(at + 1, idx - 1))
        out += quote ? quoteText(value) : value
        at = idx
        continue
      }
      out += ch
      ++at
    }
    return out
  },
  globToRegExp = (pattern) => {
    let out = '^'
    for (const ch of pattern) {
      if (ch === '*') out += '.*'
      else if (ch === '?') out += '.'
      else if (ch === '[') out += '['
      else if (ch === ']') out += ']'
      else if (ch === '\\') out += '\\\\'
      else out += ch.replace(/[.+^${}()|]/g, '\\$&')
    }
    return new RegExp(out + '$', 's')
  },
  globMatch = (pattern, value) => globToRegExp(pattern).test(value),
  // Tcl `format`: only the conversions the test suite uses.
  formatText = (fmt, arg_li) => {
    let out = '',
      arg_idx = 0
    for (let idx = 0; idx < fmt.length; ++idx) {
      const ch = fmt[idx]
      if (ch !== '%') {
        out += ch
        continue
      }
      if (fmt[idx + 1] === '%') {
        out += '%'
        ++idx
        continue
      }
      const match = /^%([-+ 0#]*)(\d*)(?:\.(\d+))?([diouxXeEfgGscq])/.exec(fmt.slice(idx))
      if (match === null) fail('unsupported format ' + fmt)
      idx += match[0].length - 1
      const flag = match[1],
        width = match[2] === '' ? 0 : Number(match[2]),
        precision = match[3] === undefined ? null : Number(match[3]),
        kind = match[4],
        arg = arg_li[arg_idx++]
      let text
      if (kind === 'd' || kind === 'i') text = String(Math.trunc(Number(arg)))
      else if (kind === 'u') text = String(Math.trunc(Number(arg)) >>> 0)
      else if (kind === 'o') text = Math.trunc(Number(arg)).toString(8)
      else if (kind === 'x') text = Math.trunc(Number(arg)).toString(16)
      else if (kind === 'X') text = Math.trunc(Number(arg)).toString(16).toUpperCase()
      else if (kind === 'c') text = String.fromCharCode(Number(arg))
      else if (kind === 's') text = String(arg)
      else if (kind === 'q') text = listItemFormat(String(arg))
      else {
        const num = Number(arg),
          digits = precision ?? 6
        if (kind === 'f' || kind === 'F') text = num.toFixed(digits)
        else if (kind === 'e' || kind === 'E') {
          text = num.toExponential(digits)
          if (kind === 'E') text = text.toUpperCase()
        } else text = String(Number(num.toPrecision(digits)))
      }
      if (width > text.length) {
        const fill = flag.includes('0') ? '0' : ' ',
          pad = fill.repeat(width - text.length)
        text = flag.includes('-') ? text + pad : pad + text
      }
      out += text
    }
    return out
  }
