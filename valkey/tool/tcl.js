#!/usr/bin/env -S bun
// Deterministic single-pass Tcl lexer and parser for the Valkey test suite.
//
// The parser covers the Tcl subset the upstream tests actually use: braced,
// quoted and bare words, `$name` and `$name(index)` substitution, `[script]`
// command substitution, comments and backslash escapes. It never executes
// anything; `valkeyConvert.js` evaluates the resulting tree.
//
// Every input byte is visited once, so the running time is linear in the file
// size and the memory grows with the parsed tree of one file only.

export const PART_TEXT = 1,
  PART_VAR = 2,
  PART_CMD = 3,
  NEWLINE = '\n',
  SEMICOLON = ';',
  HASH = '#',
  OPEN_BRACE = '{',
  CLOSE_BRACE = '}',
  OPEN_QUOTE = '"',
  OPEN_BRACKET = '[',
  CLOSE_BRACKET = ']',
  DOLLAR = '$',
  BACKSLASH = '\\',
  OPEN_PAREN = '(',
  CLOSE_PAREN = ')',
  fail = (line, msg) => {
    throw new Error('tcl: line ' + line + ': ' + msg)
  },
  textPart = (text) => ({ kind: PART_TEXT, text }),
  // Scanner state stays in one mutable record so recursion never rebuilds it.
  scannerNew = (src) => ({ src, at: 0, line: 1 }),
  atEnd = (state) => state.at >= state.src.length,
  peek = (state) => state.src[state.at],
  step = (state, cnt = 1) => {
    for (let idx = 0; idx < cnt; ++idx) {
      if (state.src[state.at] === '\n') ++state.line
      ++state.at
    }
  },
  // Consumes one backslash escape and returns the decoded text.
  escapeRead = (state) => {
    const ch = state.src[state.at + 1]
    if (ch === undefined) fail(state.line, 'trailing backslash')
    if (ch === '\n') {
      step(state, 2)
      while (peek(state) === ' ' || peek(state) === '\t') step(state)
      return ' '
    }
    step(state, 2)
    if (ch === 'a') return '\x07'
    if (ch === 'b') return '\b'
    if (ch === 'f') return '\f'
    if (ch === 'n') return '\n'
    if (ch === 'r') return '\r'
    if (ch === 't') return '\t'
    if (ch === 'v') return '\v'
    if (ch === 'x') return hexEscapeRead(state, 2)
    if (ch === 'u') return hexEscapeRead(state, 4)
    if (ch === 'U') return hexEscapeRead(state, 8)
    if (ch >= '0' && ch <= '7') {
      let text = ch
      while (text.length < 3) {
        const next = peek(state)
        if (next === undefined || next < '0' || next > '7') break
        text += next
        step(state)
      }
      return String.fromCharCode(parseInt(text, 8) & 0xff)
    }
    return ch
  },
  hexEscapeRead = (state, width) => {
    let text = ''
    while (text.length < width) {
      const ch = peek(state)
      if (ch === undefined || !/[0-9a-fA-F]/.test(ch)) break
      text += ch
      step(state)
    }
    if (text === '') return 'x'
    return String.fromCodePoint(parseInt(text, 16))
  },
  nameChar = (ch) =>
    ch !== undefined &&
    (ch === '_' ||
      (ch >= 'a' && ch <= 'z') ||
      (ch >= 'A' && ch <= 'Z') ||
      (ch >= '0' && ch <= '9')),
  // Reads the variable name after `$`; `${...}` accepts any inner text.
  varNameRead = (state) => {
    if (peek(state) === '{') {
      step(state)
      const start = state.at
      while (!atEnd(state) && peek(state) !== '}') step(state)
      if (atEnd(state)) fail(state.line, 'unterminated ${')
      const name = state.src.slice(start, state.at)
      step(state)
      return name
    }
    const start = state.at
    for (;;) {
      if (nameChar(peek(state))) {
        step(state)
        continue
      }
      if (peek(state) === ':' && state.src[state.at + 1] === ':') {
        step(state, 2)
        continue
      }
      break
    }
    return state.src.slice(start, state.at)
  },
  // Parses the optional `(index)` suffix of an array variable reference.
  varIndexRead = (state, line) => {
    if (peek(state) !== '(') return null
    step(state)
    const part_li = partRead(state, CLOSE_PAREN, line, true)
    if (peek(state) !== ')') fail(line, 'unterminated array index')
    step(state)
    return part_li
  },
  // Reads substitution parts until `stop` at depth zero, or a bare-word
  // terminator when `bare` is true.
  partRead = (state, stop, line, bare, close_ch) => {
    const part_li = []
    let text = ''
    const flush = () => {
      if (text !== '') {
        part_li.push(textPart(text))
        text = ''
      }
    }
    while (!atEnd(state)) {
      const ch = peek(state)
      if (ch === stop) break
      if (bare && (ch === ' ' || ch === '\t' || ch === '\n' || ch === ';' || ch === close_ch))
        break
      if (ch === BACKSLASH) {
        text += escapeRead(state)
        continue
      }
      if (ch === DOLLAR) {
        step(state)
        const name = varNameRead(state)
        if (name === '') {
          text += '$'
          continue
        }
        flush()
        const index = varIndexRead(state, line)
        part_li.push({ kind: PART_VAR, name, index })
        continue
      }
      if (ch === OPEN_BRACKET) {
        step(state)
        flush()
        part_li.push({ kind: PART_CMD, script: scriptRead(state, CLOSE_BRACKET) })
        if (peek(state) !== ']') fail(line, 'unterminated command substitution')
        step(state)
        continue
      }
      text += ch
      step(state)
    }
    flush()
    if (part_li.length === 0) part_li.push(textPart(''))
    return part_li
  },
  bracedRead = (state) => {
    const line = state.line
    step(state)
    let depth = 1,
      text = ''
    while (!atEnd(state)) {
      const ch = peek(state)
      if (ch === BACKSLASH) {
        const next = state.src[state.at + 1]
        if (next === '\n') {
          step(state, 2)
          while (peek(state) === ' ' || peek(state) === '\t') step(state)
          text += ' '
          continue
        }
        text += ch
        step(state)
        continue
      }
      if (ch === OPEN_BRACE) ++depth
      else if (ch === CLOSE_BRACE) {
        --depth
        if (depth === 0) {
          step(state)
          return [{ braced: true, part_li: [textPart(text)] }]
        }
      }
      text += ch
      step(state)
    }
    fail(line, 'unterminated braced word')
  },
  quotedRead = (state) => {
    const line = state.line
    step(state)
    const part_li = partRead(state, OPEN_QUOTE, line, false)
    if (peek(state) !== '"') fail(line, 'unterminated quoted word')
    step(state)
    return [{ braced: false, part_li }]
  },
  wordRead = (state, close_ch) => {
    const ch = peek(state)
    if (ch === OPEN_BRACE) return bracedRead(state)[0]
    if (ch === OPEN_QUOTE) return quotedRead(state)[0]
    const line = state.line,
      part_li = partRead(state, undefined, line, true, close_ch)
    return { braced: false, part_li }
  },
  commandRead = (state, close_ch) => {
    const line = state.line,
      word_li = []
    for (;;) {
      while (peek(state) === ' ' || peek(state) === '\t') step(state)
      if (atEnd(state)) break
      const ch = peek(state)
      if (ch === '\n' || ch === ';' || ch === close_ch) break
      word_li.push(wordRead(state, close_ch))
    }
    return { line, word_li }
  },
  // Skips separators and whole-line comments before a command.
  separatorSkip = (state) => {
    for (;;) {
      const ch = peek(state)
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === ';') {
        step(state)
        continue
      }
      if (ch === HASH) {
        while (!atEnd(state) && peek(state) !== '\n') step(state)
        continue
      }
      return
    }
  },
  scriptRead = (state, close_ch) => {
    const command_li = []
    for (;;) {
      separatorSkip(state)
      if (atEnd(state)) break
      if (close_ch !== undefined && peek(state) === close_ch) break
      const command = commandRead(state, close_ch)
      if (command.word_li.length > 0) command_li.push(command)
    }
    return command_li
  }

export const tclParse = (src) => {
  const state = scannerNew(src),
    script = scriptRead(state, undefined)
  if (!atEnd(state)) fail(state.line, 'unexpected trailing input')
  return script
}

// Returns the decoded text of one word when it has no substitutions.
export const wordLiteral = (word) => {
  for (const part of word.part_li)
    if (part.kind !== PART_TEXT) return null
  return word.part_li.map((part) => part.text).join('')
}

// Renders one AST word back into canonical Tcl source for diagnostics.
export const wordSource = (word) => {
  const body = word.part_li
    .map((part) => {
      if (part.kind === PART_TEXT) return part.text.replaceAll('\\', '\\\\')
      if (part.kind === PART_VAR)
        return (
          '$' +
          part.name +
          (part.index === null
            ? ''
            : '(' + part.index.map((inner) => partRender(inner)).join('') + ')')
        )
      return '[' + scriptSource(part.script) + ']'
    })
    .join('')
  return word.braced ? '{' + body + '}' : body
}

// Renders one AST part for diagnostics.
export const partRender = (part) => {
  if (part.kind === PART_TEXT) return part.text
  if (part.kind === PART_VAR) return '$' + part.name
  return '[' + scriptSource(part.script) + ']'
}

// Renders one parsed script back into canonical Tcl source.
export const scriptSource = (script) =>
  script
    .map((command) => command.word_li.map((word) => wordSource(word)).join(' '))
    .join('\n')

// Returns the literal command name when the first word is substitution-free.
export const commandName = (command) => {
  const word = command.word_li[0]
  return word === undefined ? null : wordLiteral(word)
}
