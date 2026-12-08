import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { jarInstall, sha256Of } from './run.js'

const tempDir = () => mkdtempSync(join(tmpdir(), 'anydb-pgjdbc-jar-'))

describe('pgjdbc jar installation', () => {
  test('publishes a verified artifact atomically', async () => {
    const dir = tempDir()
    try {
      const tmp_path = join(dir, 'driver.jar.tmp'),
        target = join(dir, 'driver.jar')
      writeFileSync(tmp_path, 'verified jar bytes')
      const digest = await sha256Of(tmp_path)
      expect(await jarInstall(tmp_path, target, digest)).toBe(target)
      expect(existsSync(tmp_path)).toBe(false)
      expect(readFileSync(target, 'utf8')).toBe('verified jar bytes')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a checksum mismatch leaves no artifact behind', async () => {
    const dir = tempDir()
    try {
      const tmp_path = join(dir, 'driver.jar.tmp'),
        target = join(dir, 'driver.jar')
      writeFileSync(tmp_path, 'tampered jar bytes')
      await expect(jarInstall(tmp_path, target, '0'.repeat(64))).rejects.toThrow(
        'jar checksum mismatch'
      )
      expect(existsSync(target)).toBe(false)
      expect(existsSync(tmp_path)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
