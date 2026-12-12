// Structural comparison of the upstream Prisma schema with `db pull --print`.
//
// The database cannot carry Prisma client-side defaults (`cuid`, `uuid`, …),
// and `db pull` omits native type annotations equal to the Prisma default.
// Those representation differences are canonicalized; every model, field,
// index, unique constraint and enum still has to match. Any other difference
// is reported so the runner can fail instead of skipping a model.

// Prisma's default native type per scalar, omitted by `db pull`.
const NATIVE_DEFAULT = new Map([
  ['Int', 'Integer'],
  ['String', 'Text'],
  ['Boolean', 'Boolean'],
  ['Float', 'DoublePrecision'],
  ['BigInt', 'BigInt'],
  ['Json', 'JsonB'],
  ['Bytes', 'ByteA']
])

const CLIENT_DEFAULT_RE = /^@default\((cuid|uuid|ulid|nanoid)\([^)]*\)\)$/

// Removes `//` comments while preserving comment markers inside strings.
const commentStrip = (text) => {
  let out = '',
    quote = '',
    escaped = false
  for (let index = 0; index < text.length; ++index) {
    const ch = text[index],
      next = text[index + 1]
    if (quote) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
    } else if (ch === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') ++index
      out += '\n'
    } else {
      out += ch
    }
  }
  return out
}

// Splits a string on top-level whitespace, respecting quotes and brackets.
const tokenSplit = (text) => {
  const token_li = []
  let current = '',
    quote = '',
    escaped = false,
    depth = 0
  for (const ch of text) {
    if (quote) {
      current += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
    } else if (ch === '(' || ch === '[') {
      ++depth
      current += ch
    } else if (ch === ')' || ch === ']') {
      --depth
      current += ch
    } else if (/\s/.test(ch) && depth === 0) {
      if (current) token_li.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  if (current) token_li.push(current)
  return token_li
}

// Removes whitespace outside quoted literals.
const spaceStrip = (text) => {
  let out = '',
    quote = '',
    escaped = false
  for (const ch of text) {
    if (quote) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
    } else if (!/\s/.test(ch)) {
      out += ch
    }
  }
  return out
}

// Drops index map names, which only mirror database-generated identifiers.
const mapStrip = (attr) =>
  attr.replaceAll(/(?:,\s*)?map\s*:\s*"[^"]*"/g, '')

const attrNorm = (attr) => {
  const stripped = mapStrip(attr)
    .replace(/^@id\(\)$/, '@id')
    .replace(/^@unique\(\)$/, '@unique')
  return spaceStrip(stripped)
}

// Removes the native type annotation when it equals the Prisma default.
const nativeDefaultDrop = (scalar, attr_li) =>
  attr_li.filter((attr) => {
    const match = /^@db\.([A-Za-z0-9_]+)(?:\(([^)]*)\))?$/.exec(attr)
    if (!match) return true
    return NATIVE_DEFAULT.get(scalar) !== match[1]
  })

// Counts bracket depth outside strings.
const depthStep = (line) => {
  let depth = 0,
    quote = '',
    escaped = false
  for (const ch of line) {
    if (quote) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '{') ++depth
    else if (ch === '}') --depth
  }
  return depth
}

// Joins a block body into logical field/attribute lines.
const bodyLineList = (line_li) => {
  const out = []
  let current = '',
    pad = 0
  for (const raw of line_li) {
    const line = raw.trim()
    if (!line) continue
    current = current ? current + ' ' + line : line
    pad += depthStep(line) + (line.match(/\(/g) ?? []).length
    pad -= (line.match(/\)/g) ?? []).length
    if (pad <= 0) {
      out.push(current)
      current = ''
      pad = 0
    }
  }
  if (current) out.push(current)
  return out
}

// Parses one Prisma schema into models and enums.
export const pslParse = (text) => {
  const line_li = commentStrip(text).split('\n'),
    model_map = new Map(),
    enum_map = new Map()
  let index = 0
  while (index < line_li.length) {
    const match = /^\s*(model|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/.exec(
      line_li[index]
    )
    if (!match) {
      ++index
      continue
    }
    const kind = match[1],
      name = match[2]
    let depth = depthStep(line_li[index])
    const body = []
    ++index
    while (index < line_li.length && depth > 0) {
      depth += depthStep(line_li[index])
      if (depth > 0) body.push(line_li[index])
      ++index
    }
    const line_joined = bodyLineList(body)
    if (kind === 'enum') {
      enum_map.set(name, {
        value_li: line_joined.filter((line) => !line.startsWith('@@')),
        attr_li: line_joined
          .filter((line) => line.startsWith('@@'))
          .map(attrNorm)
          .sort()
      })
      continue
    }
    const field_map = new Map(),
      attr_li = []
    for (const line of line_joined) {
      if (line.startsWith('@@')) {
        attr_li.push(attrNorm(line))
        continue
      }
      const field = /^([A-Za-z_][A-Za-z0-9_]*)\s+(\S+)\s*(.*)$/.exec(line)
      if (!field) continue
      field_map.set(field[1], {
        type: field[2],
        attr_li: tokenSplit(field[3]).map(attrNorm).sort()
      })
    }
    model_map.set(name, { field_map, attr_li: attr_li.sort() })
  }
  return { model_map, enum_map }
}

// Field attributes after canonicalizing Prisma-only representation details.
const fieldAttrNorm = (scalar, attr_li, other_attr_li, is_id, pulled_side) => {
  let out = nativeDefaultDrop(scalar, attr_li)
  const other_has_default = other_attr_li.some((attr) =>
    attr.startsWith('@default(')
  )
  // `cuid` and friends are generated by the Prisma client, never by the
  // database, so `db pull` cannot report them.
  if (!other_has_default)
    out = out.filter((attr) => !CLIENT_DEFAULT_RE.test(attr))
  // A unique index identical to the primary key is functionally redundant and
  // `db pull` attaches it to the id field; upstream schemas often omit it.
  if (
    pulled_side &&
    is_id &&
    out.includes('@unique') &&
    !other_attr_li.includes('@unique')
  )
    out = out.filter((attr) => attr !== '@unique')
  return out.sort()
}

// Compares two parsed schemas and returns `[model_cnt, enum_cnt, diff_li]`.
export const schemaCompare = (upstream_text, pulled_text) => {
  const upstream = pslParse(upstream_text),
    pulled = pslParse(pulled_text),
    diff_li = []
  for (const name of upstream.model_map.keys()) {
    if (!pulled.model_map.has(name)) diff_li.push(`model ${name} is missing`)
  }
  for (const name of pulled.model_map.keys()) {
    if (!upstream.model_map.has(name)) diff_li.push(`model ${name} is extra`)
  }
  for (const [name, up] of upstream.model_map) {
    const db = pulled.model_map.get(name)
    if (!db) continue
    for (const field_name of up.field_map.keys()) {
      if (!db.field_map.has(field_name))
        diff_li.push(`${name}.${field_name} is missing`)
    }
    for (const field_name of db.field_map.keys()) {
      if (!up.field_map.has(field_name))
        diff_li.push(`${name}.${field_name} is extra`)
    }
    for (const [field_name, up_field] of up.field_map) {
      const db_field = db.field_map.get(field_name)
      if (!db_field) continue
      if (up_field.type !== db_field.type) {
        diff_li.push(
          `${name}.${field_name} type ${up_field.type} != ${db_field.type}`
        )
        continue
      }
      const scalar = up_field.type.replaceAll(/[?[\]]/g, ''),
        up_attr_li = fieldAttrNorm(
          scalar,
          up_field.attr_li,
          db_field.attr_li,
          up_field.attr_li.includes('@id'),
          false
        ),
        db_attr_li = fieldAttrNorm(
          scalar,
          db_field.attr_li,
          up_field.attr_li,
          db_field.attr_li.includes('@id'),
          true
        )
      for (const attr of up_attr_li) {
        if (!db_attr_li.includes(attr))
          diff_li.push(`${name}.${field_name} lacks ${attr}`)
      }
      for (const attr of db_attr_li) {
        if (!up_attr_li.includes(attr))
          diff_li.push(`${name}.${field_name} has extra ${attr}`)
      }
    }
    for (const attr of up.attr_li) {
      if (!db.attr_li.includes(attr))
        diff_li.push(`${name} lacks ${attr}`)
    }
    for (const attr of db.attr_li) {
      if (!up.attr_li.includes(attr))
        diff_li.push(`${name} has extra ${attr}`)
    }
  }
  for (const [name, up] of upstream.enum_map) {
    const db = pulled.enum_map.get(name)
    if (!db) {
      diff_li.push(`enum ${name} is missing`)
      continue
    }
    const up_value = [...up.value_li].sort().join(','),
      db_value = [...db.value_li].sort().join(',')
    if (up_value !== db_value)
      diff_li.push(`enum ${name} values differ: ${up_value} != ${db_value}`)
    if (up.attr_li.join(' ') !== db.attr_li.join(' '))
      diff_li.push(`enum ${name} attributes differ`)
  }
  for (const name of pulled.enum_map.keys()) {
    if (!upstream.enum_map.has(name)) diff_li.push(`enum ${name} is extra`)
  }
  return [pulled.model_map.size, pulled.enum_map.size, diff_li]
}

// Pulls the schema body out of a `db pull --print` transcript.
export const pulledSchemaExtract = (text) => {
  const start = text.search(/^(generator|datasource|model|enum)\s/m)
  return start < 0 ? '' : text.slice(start)
}
