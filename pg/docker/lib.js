import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

export const log = (msg) => console.log(msg)

export const warn = (msg) => console.warn(msg)

export const die = (msg) => {
  console.error(msg)
  process.exit(1)
}

// Parses KEY=VALUE lines and fills missing process.env entries.
export const envLoad = async (path) => {
  if (!existsSync(path)) return
  const text = await readFile(path, 'utf8')
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf('=')
    if (idx <= 0) continue
    const k = line.slice(0, idx).trim()
    if (!k) continue
    let v = line.slice(idx + 1).trim()
    if (
      v.length >= 2 &&
      ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))
    ) {
      v = v.slice(1, -1)
    }
    process.env[k] ??= v
  }
}
