// Incremental CSV record reader for psql `COPY ... TO STDOUT (FORMAT csv)`.
//
// Parsing is a single pass over the byte stream: only the current field and row
// are retained, so a multi-gigabyte table costs O(record) memory. Empty
// unquoted fields are SQL null, quoted empty fields are empty strings.

const NULL_CELL = null

const fieldEnd = (row, field, field_quoted) => {
  row.push(field_quoted ? field : field === '' ? NULL_CELL : field)
}

/**
 * Yields one array per CSV record from an async iterable of strings/Buffers.
 *
 * Each invocation owns its `TextDecoder`, so two generators (for example the
 * source and target streams compared in lockstep) cannot corrupt each other's
 * partial multi-byte characters.
 *
 * @param {AsyncIterable<string|Uint8Array>|Iterable<string|Uint8Array>} source
 */
export const csvRecordGen = async function* (source) {
  const decoder = new TextDecoder()
  async function* decoded() {
    for await (const chunk of source)
      yield typeof chunk === 'string'
        ? chunk
        : decoder.decode(chunk, { stream: true })
    const tail = decoder.decode()
    if (tail) yield tail
  }
  let field = '',
    field_quoted = false,
    in_quotes = false,
    maybe_quote = false,
    row = []
  for await (const text of decoded()) {
    for (let i = 0; i < text.length; ++i) {
      const ch = text[i]
      if (maybe_quote) {
        maybe_quote = false
        if (ch === '"') {
          field += '"'
          continue
        }
        in_quotes = false
      }
      if (in_quotes) {
        if (ch === '"') maybe_quote = true
        else field += ch
        continue
      }
      if (ch === '"' && field === '') {
        in_quotes = true
        field_quoted = true
        continue
      }
      if (ch === ',') {
        fieldEnd(row, field, field_quoted)
        field = ''
        field_quoted = false
        continue
      }
      // pg's CSV writer always uses CRLF; CR outside quotes is framing only.
      if (ch === '\r') continue
      if (ch === '\n') {
        fieldEnd(row, field, field_quoted)
        field = ''
        field_quoted = false
        const out = row
        row = []
        yield out
        continue
      }
      field += ch
    }
  }
  if (maybe_quote) in_quotes = false
  if (in_quotes) throw new Error('unterminated quoted CSV field')
  if (field !== '' || field_quoted || row.length > 0) {
    fieldEnd(row, field, field_quoted)
    yield row
  }
}

/** Convenience wrapper for tests and small in-memory responses. */
export const csvRecordLi = async (text) => {
  const out = []
  for await (const row of csvRecordGen([text])) out.push(row)
  return out
}
