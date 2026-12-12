#!/usr/bin/env -S bun
// Tcl expression evaluator for the structural converter.
//
// `exprEval` performs the variable and command substitution Tcl's `expr`
// command performs, then parses the resulting expression with the standard
// precedence table. Values are numbers, booleans or strings; arithmetic on a
// non-numeric operand is an error, matching Tcl.

import {
  NUM_RE,
  fail,
  globMatch,
  listFormat,
  listParse,
  numParse,
  numText,
  substText,
  truthy,
  valueText
} from './tclValue.js'

const TOKEN_NUM = 0,
  TOKEN_STR = 1,
  TOKEN_OP = 2,
  TOKEN_IDENT = 3,
  TOKEN_END = 4,
  ESCAPE_MAP = new Map([
    ['n', '\n'],
    ['r', '\r'],
    ['t', '\t'],
    ['\\', '\\'],
    ['"', '"'],
    ['$', '$'],
    ['[', '['],
    [']', ']'],
    ['{', '{'],
    ['}', '}']
  ]),
  stringRead = (text, at) => {
    let out = '',
      idx = at + 1
    while (idx < text.length && text[idx] !== '"') {
      if (text[idx] === '\\') {
        const next = text[idx + 1]
        out += ESCAPE_MAP.get(next) ?? next
        idx += 2
      } else {
        out += text[idx]
        ++idx
      }
    }
    if (idx >= text.length) fail('unterminated expression string')
    return [out, idx + 1]
  },
  bracedRead = (text, at) => {
    let depth = 1,
      idx = at + 1,
      out = ''
    while (idx < text.length) {
      const ch = text[idx]
      if (ch === '{') ++depth
      else if (ch === '}') {
        --depth
        if (depth === 0) return [out, idx + 1]
      }
      out += ch
      ++idx
    }
    fail('unterminated expression brace')
  },
  tokenize = (text) => {
    const token_li = []
    let at = 0
    while (at < text.length) {
      const ch = text[at]
      if (/\s/.test(ch)) {
        ++at
        continue
      }
      if (ch === '"') {
        const [value, next] = stringRead(text, at)
        token_li.push({ kind: TOKEN_STR, value })
        at = next
        continue
      }
      if (ch === '{') {
        const [value, next] = bracedRead(text, at)
        token_li.push({ kind: TOKEN_STR, value })
        at = next
        continue
      }
      const num = /^(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(
        text.slice(at)
      )
      if (num !== null) {
        const value = /^0[xX]/.test(num[0]) ? parseInt(num[0], 16) : Number(num[0])
        token_li.push({ kind: TOKEN_NUM, value: num[0], num: value })
        at += num[0].length
        continue
      }
      const ident = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(at))
      if (ident !== null) {
        token_li.push({ kind: TOKEN_IDENT, value: ident[0] })
        at += ident[0].length
        continue
      }
      const two = text.slice(at, at + 2)
      if (['**', '<<', '>>', '<=', '>=', '==', '!=', '&&', '||'].includes(two)) {
        token_li.push({ kind: TOKEN_OP, value: two })
        at += 2
        continue
      }
      if ('+-*/%<>!~&|^?:()'.includes(ch)) {
        token_li.push({ kind: TOKEN_OP, value: ch })
        ++at
        continue
      }
      fail('unexpected expression character ' + JSON.stringify(ch))
    }
    token_li.push({ kind: TOKEN_END, value: '' })
    return token_li
  },
  numeric = (value) => {
    if (typeof value === 'number') return value
    const parsed = numParse(value)
    if (parsed === null) fail('expected numeric operand, got ' + JSON.stringify(value))
    return parsed.value
  },
  textOf = (value) => valueText(value),
  compareValue = (left, right) => {
    const left_num = numParse(textOf(left)),
      right_num = numParse(textOf(right))
    if (left_num !== null && right_num !== null)
      return left_num.value < right_num.value
        ? -1
        : left_num.value > right_num.value
          ? 1
          : 0
    const left_text = textOf(left),
      right_text = textOf(right)
    return left_text < right_text ? -1 : left_text > right_text ? 1 : 0
  },
  exprParser = (token_li, env) => {
    let at = 0
    const peek = () => token_li[at],
      next = () => token_li[at++],
      expect = (value) => {
        if (peek().value !== value) fail('expected ' + value)
        ++at
      },
      applyBinary = (op, left, right) => {
        if (op === '||') return truthy(left) || truthy(right) ? 1 : 0
        if (op === '&&') return truthy(left) && truthy(right) ? 1 : 0
        if (op === 'eq') return textOf(left) === textOf(right) ? 1 : 0
        if (op === 'ne') return textOf(left) !== textOf(right) ? 1 : 0
        if (op === 'in') return listParse(textOf(right)).includes(textOf(left)) ? 1 : 0
        if (op === 'ni') return listParse(textOf(right)).includes(textOf(left)) ? 0 : 1
        if (op === '==') return compareValue(left, right) === 0 ? 1 : 0
        if (op === '!=') return compareValue(left, right) !== 0 ? 1 : 0
        if (op === '<') return compareValue(left, right) < 0 ? 1 : 0
        if (op === '<=') return compareValue(left, right) <= 0 ? 1 : 0
        if (op === '>') return compareValue(left, right) > 0 ? 1 : 0
        if (op === '>=') return compareValue(left, right) >= 0 ? 1 : 0
        const left_num = numeric(left),
          right_num = numeric(right)
        if (op === '+') return left_num + right_num
        if (op === '-') return left_num - right_num
        if (op === '*') return left_num * right_num
        if (op === '/') {
          if (right_num === 0) fail('divide by zero')
          return Number.isInteger(left_num) && Number.isInteger(right_num)
            ? Math.trunc(left_num / right_num)
            : left_num / right_num
        }
        if (op === '%') return left_num % right_num
        if (op === '**') return left_num ** right_num
        if (op === '<<') return Math.trunc(left_num) << Math.trunc(right_num)
        if (op === '>>') return Math.trunc(left_num) >> Math.trunc(right_num)
        if (op === '&') return Math.trunc(left_num) & Math.trunc(right_num)
        if (op === '|') return Math.trunc(left_num) | Math.trunc(right_num)
        if (op === '^') return Math.trunc(left_num) ^ Math.trunc(right_num)
        fail('unknown operator ' + op)
      },
      parsePrimary = () => {
        const token = next()
        if (token.kind === TOKEN_NUM) return token.num
        if (token.kind === TOKEN_STR) return token.value
        if (token.kind === TOKEN_OP && token.value === '(') {
          const value = parseTernary()
          expect(')')
          return value
        }
        if (token.kind === TOKEN_OP && token.value === '-') return -numeric(parseUnary())
        if (token.kind === TOKEN_OP && token.value === '+') return numeric(parseUnary())
        if (token.kind === TOKEN_OP && token.value === '!')
          return truthy(parseUnary()) ? 0 : 1
        if (token.kind === TOKEN_OP && token.value === '~')
          return ~Math.trunc(numeric(parseUnary()))
        if (token.kind === TOKEN_IDENT) {
          if (peek().value === '(') {
            ++at
            const arg_li = []
            if (peek().value !== ')') {
              arg_li.push(parseTernary())
              while (peek().value === ',') {
                ++at
                arg_li.push(parseTernary())
              }
            }
            expect(')')
            return callFunction(token.value, arg_li)
          }
          if (token.value === 'true') return 1
          if (token.value === 'false') return 0
          if (token.value === 'Inf') return Infinity
          if (token.value === 'NaN') return NaN
          return token.value
        }
        fail('unexpected expression token ' + token.value)
      },
      parseUnary = () => parsePrimary(),
      parsePower = () => {
        let left = parseUnary()
        while (peek().value === '**') {
          const op = next().value
          left = applyBinary(op, left, parseUnary())
        }
        return left
      },
      parseMul = () => {
        let left = parsePower()
        while (['*', '/', '%'].includes(peek().value)) left = applyBinary(next().value, left, parsePower())
        return left
      },
      parseAdd = () => {
        let left = parseMul()
        while (['+', '-'].includes(peek().value)) left = applyBinary(next().value, left, parseMul())
        return left
      },
      parseShift = () => {
        let left = parseAdd()
        while (['<<', '>>'].includes(peek().value)) left = applyBinary(next().value, left, parseAdd())
        return left
      },
      parseRel = () => {
        let left = parseShift()
        while (['<', '<=', '>', '>='].includes(peek().value))
          left = applyBinary(next().value, left, parseShift())
        return left
      },
      parseEq = () => {
        let left = parseRel()
        while (['==', '!='].includes(peek().value)) left = applyBinary(next().value, left, parseRel())
        return left
      },
      parseStringEq = () => {
        let left = parseEq()
        while (['eq', 'ne'].includes(peek().value)) left = applyBinary(next().value, left, parseEq())
        return left
      },
      parseMembership = () => {
        let left = parseStringEq()
        while (['in', 'ni'].includes(peek().value)) left = applyBinary(next().value, left, parseStringEq())
        return left
      },
      parseBitAnd = () => {
        let left = parseMembership()
        while (peek().value === '&') left = applyBinary(next().value, left, parseMembership())
        return left
      },
      parseBitXor = () => {
        let left = parseBitAnd()
        while (peek().value === '^') left = applyBinary(next().value, left, parseBitAnd())
        return left
      },
      parseBitOr = () => {
        let left = parseBitXor()
        while (peek().value === '|') left = applyBinary(next().value, left, parseBitXor())
        return left
      },
      parseAnd = () => {
        let left = parseBitOr()
        while (peek().value === '&&') {
          ++at
          const right = parseBitOr()
          left = truthy(left) && truthy(right) ? 1 : 0
        }
        return left
      },
      parseOr = () => {
        let left = parseAnd()
        while (peek().value === '||') {
          ++at
          const right = parseAnd()
          left = truthy(left) || truthy(right) ? 1 : 0
        }
        return left
      },
      parseTernary = () => {
        const cond = parseOr()
        if (peek().value !== '?') return cond
        ++at
        const yes = parseTernary()
        expect(':')
        const no = parseTernary()
        return truthy(cond) ? yes : no
      },
      callFunction = (name, arg_li) => {
        const arg = (idx) => numeric(arg_li[idx])
        if (name === 'int') return Math.trunc(arg(0))
        if (name === 'double') return arg(0)
        if (name === 'abs') return Math.abs(arg(0))
        if (name === 'round') return Math.round(arg(0))
        if (name === 'rand') return Math.random()
        if (name === 'srand') return arg(0)
        if (name === 'min') return Math.min(...arg_li.map((item) => numeric(item)))
        if (name === 'max') return Math.max(...arg_li.map((item) => numeric(item)))
        if (name === 'pow') return arg(0) ** arg(1)
        if (name === 'sqrt') return Math.sqrt(arg(0))
        if (name === 'floor') return Math.floor(arg(0))
        if (name === 'ceil') return Math.ceil(arg(0))
        if (name === 'log') return Math.log(arg(0))
        if (name === 'exp') return Math.exp(arg(0))
        if (name === 'sin') return Math.sin(arg(0))
        if (name === 'cos') return Math.cos(arg(0))
        if (name === 'tan') return Math.tan(arg(0))
        if (name === 'atan') return Math.atan(arg(0))
        if (name === 'atan2') return Math.atan2(arg(0), arg(1))
        if (name === 'hypot') return Math.hypot(arg(0), arg(1))
        if (name === 'fmod') return arg(0) % arg(1)
        fail('unknown expression function ' + name)
      },
      // Parses one complete expression and rejects trailing tokens.
      run = () => {
        const value = parseTernary()
        if (peek().kind !== TOKEN_END) fail('trailing expression token ' + peek().value)
        return value
      }
    return run()
  },
  exprEval = (text, env) => {
    const expanded = substText(text, env, true),
      token_li = tokenize(expanded)
    return exprParser(token_li, env)
  }

export { exprEval, tokenize }

// Re-export the helpers expression callers commonly need.
export { globMatch, listFormat, listParse, numText, substText }
