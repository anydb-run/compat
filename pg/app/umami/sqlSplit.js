// Splits one Prisma migration file into executable SQL statements.
//
// Semicolons inside line comments, block comments, quoted identifiers, string
// literals and dollar-quoted bodies must not split a statement. The executor
// runs every returned statement inside the migration's single transaction and
// reports the exact one that failed.

const SUMMARY_LEN = 180

// Scanner state of the splitter.
const PLAIN = 0,
  SINGLE_QUOTE = 1,
  DOUBLE_QUOTE = 2,
  LINE_COMMENT = 3,
  BLOCK_COMMENT = 4,
  DOLLAR_QUOTE = 5

export const sqlStatementSplit = (text) => {
  const stmt_li = []
  let buf = '',
    state = PLAIN,
    block_depth = 0,
    dollar_tag = '',
    backslash_escape = false
  for (let index = 0; index < text.length; ++index) {
    const ch = text[index],
      next = text[index + 1]
    if (state === LINE_COMMENT) {
      buf += ch
      if (ch === '\n') state = PLAIN
      continue
    }
    if (state === BLOCK_COMMENT) {
      buf += ch
      if (ch === '/' && next === '*') {
        buf += next
        ++index
        ++block_depth
      } else if (ch === '*' && next === '/') {
        buf += next
        ++index
        --block_depth
        if (block_depth === 0) state = PLAIN
      }
      continue
    }
    if (state === SINGLE_QUOTE) {
      buf += ch
      if (backslash_escape && ch === '\\' && index + 1 < text.length) {
        buf += next
        ++index
      } else if (ch === "'" && next === "'") {
        buf += next
        ++index
      } else if (ch === "'") {
        state = PLAIN
      }
      continue
    }
    if (state === DOUBLE_QUOTE) {
      buf += ch
      if (ch === '"' && next === '"') {
        buf += next
        ++index
      } else if (ch === '"') {
        state = PLAIN
      }
      continue
    }
    if (state === DOLLAR_QUOTE) {
      if (ch === '$' && text.startsWith(dollar_tag, index)) {
        buf += dollar_tag
        index += dollar_tag.length - 1
        state = PLAIN
      } else {
        buf += ch
      }
      continue
    }
    // PLAIN
    if (ch === '-' && next === '-') {
      buf += ch + next
      ++index
      state = LINE_COMMENT
    } else if (ch === '/' && next === '*') {
      buf += ch + next
      ++index
      block_depth = 1
      state = BLOCK_COMMENT
    } else if (ch === "'") {
      buf += ch
      // Only `E'...'` strings treat a backslash as an escape; ordinary string
      // literals follow standard_conforming_strings.
      backslash_escape =
        index > 0 &&
        (text[index - 1] === 'e' || text[index - 1] === 'E') &&
        (index < 2 || !/[A-Za-z0-9_$]/.test(text[index - 2]))
      state = SINGLE_QUOTE
    } else if (ch === '"') {
      buf += ch
      state = DOUBLE_QUOTE
    } else if (ch === '$') {
      const end = text.indexOf('$', index + 1),
        tag = end < 0 ? '' : text.slice(index, end + 1)
      if (/^\$[A-Za-z_0-9]*\$$/.test(tag)) {
        buf += tag
        index = end
        dollar_tag = tag
        state = DOLLAR_QUOTE
      } else {
        buf += ch
      }
    } else if (ch === ';') {
      stmt_li.push(buf)
      buf = ''
    } else {
      buf += ch
    }
  }
  stmt_li.push(buf)
  return stmt_li
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt && sqlCommentStrip(stmt))
}

// Removes SQL comments so a failure summary shows the executable statement.
export const sqlCommentStrip = (stmt) => {
  let out = '',
    state = PLAIN,
    block_depth = 0,
    dollar_tag = '',
    backslash_escape = false
  for (let index = 0; index < stmt.length; ++index) {
    const ch = stmt[index],
      next = stmt[index + 1]
    if (state === LINE_COMMENT) {
      if (ch === '\n') {
        out += ' '
        state = PLAIN
      }
      continue
    }
    if (state === BLOCK_COMMENT) {
      if (ch === '/' && next === '*') {
        ++index
        ++block_depth
      } else if (ch === '*' && next === '/') {
        ++index
        --block_depth
        if (block_depth === 0) {
          out += ' '
          state = PLAIN
        }
      }
      continue
    }
    if (state === SINGLE_QUOTE) {
      out += ch
      if (backslash_escape && ch === '\\' && index + 1 < stmt.length) {
        out += next
        ++index
      } else if (ch === "'" && next === "'") {
        out += next
        ++index
      } else if (ch === "'") {
        state = PLAIN
      }
      continue
    }
    if (state === DOUBLE_QUOTE) {
      out += ch
      if (ch === '"' && next === '"') {
        out += next
        ++index
      } else if (ch === '"') {
        state = PLAIN
      }
      continue
    }
    if (state === DOLLAR_QUOTE) {
      out += ch
      if (ch === '$' && stmt.startsWith(dollar_tag, index)) {
        out += dollar_tag.slice(1)
        index += dollar_tag.length - 1
        state = PLAIN
      }
      continue
    }
    if (ch === '-' && next === '-') {
      ++index
      state = LINE_COMMENT
    } else if (ch === '/' && next === '*') {
      ++index
      block_depth = 1
      state = BLOCK_COMMENT
    } else if (ch === "'") {
      out += ch
      backslash_escape =
        index > 0 &&
        (stmt[index - 1] === 'e' || stmt[index - 1] === 'E') &&
        (index < 2 || !/[A-Za-z0-9_$]/.test(stmt[index - 2]))
      state = SINGLE_QUOTE
    } else if (ch === '"') {
      out += ch
      state = DOUBLE_QUOTE
    } else if (ch === '$') {
      const end = stmt.indexOf('$', index + 1),
        tag = end < 0 ? '' : stmt.slice(index, end + 1)
      if (/^\$[A-Za-z_0-9]*\$$/.test(tag)) {
        out += tag
        index = end
        dollar_tag = tag
        state = DOLLAR_QUOTE
      } else {
        out += ch
      }
    } else {
      out += ch
    }
  }
  return out.replaceAll(/\s+/g, ' ').trim()
}

// One-line digest of a statement for failure reporting.
export const statementSummary = (stmt) => {
  const text = sqlCommentStrip(stmt)
  return text.length > SUMMARY_LEN ? text.slice(0, SUMMARY_LEN) + '…' : text
}
