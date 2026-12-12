#!/usr/bin/env -S bun --no-env-file
// Installs the pinned Maven release used by the Redisson E2E suite.
//
// The host has no global Maven, so the distribution is fetched once into
// `compat/.cache/maven` and verified against the fixed SHA-512 digest before
// extraction. Nothing here depends on a package manager or a version range.

import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  DOWNLOAD_DIR,
  MAVEN_BIN,
  MAVEN_HOME,
  MAVEN_SHA512,
  MAVEN_URL,
  MAVEN_VERSION
} from './config.js'

const ARCHIVE = join(DOWNLOAD_DIR, `apache-maven-${MAVEN_VERSION}-bin.tar.gz`),
  INSTALL_DIR = join(DOWNLOAD_DIR, `apache-maven-${MAVEN_VERSION}`),
  CORE_JAR = join(MAVEN_HOME, 'lib', `maven-core-${MAVEN_VERSION}.jar`)

// Hashes one file with SHA-512 and returns the lowercase hex digest.
export const fileSha512 = async (path) => {
  const hasher = new Bun.CryptoHasher('sha512')
  hasher.update(await Bun.file(path).arrayBuffer())
  return hasher.digest('hex')
}

// Downloads the archive once and rejects a digest mismatch before extraction.
const archiveEnsure = async () => {
  if (existsSync(ARCHIVE) && (await fileSha512(ARCHIVE)) === MAVEN_SHA512)
    return ARCHIVE
  mkdirSync(DOWNLOAD_DIR, { recursive: true })
  const response = await fetch(MAVEN_URL)
  if (!response.ok)
    throw new Error(`${MAVEN_URL} returned HTTP ${response.status}`)
  await Bun.write(ARCHIVE, response)
  const digest = await fileSha512(ARCHIVE)
  if (digest !== MAVEN_SHA512)
    throw new Error(
      `apache-maven-${MAVEN_VERSION} checksum mismatch: ${digest}`
    )
  return ARCHIVE
}

// Extracts the verified archive into the pinned Maven home.
const archiveExtract = async (archive) => {
  rmSync(INSTALL_DIR, { recursive: true, force: true })
  rmSync(MAVEN_HOME, { recursive: true, force: true })
  mkdirSync(INSTALL_DIR, { recursive: true })
  const child = Bun.spawn(
      ['tar', '-xzf', archive, '-C', INSTALL_DIR, '--strip-components=1'],
      { stdout: 'inherit', stderr: 'inherit' }
    ),
    code = await child.exited
  if (code !== 0)
    throw new Error(`tar exited with ${code} while extracting Maven`)
  renameSync(INSTALL_DIR, MAVEN_HOME)
}

// Ensures the pinned Maven binary exists and returns its path. The core jar
// name carries the release, so a stale installation cannot satisfy the check.
export const mavenEnsure = async () => {
  if (existsSync(MAVEN_BIN) && existsSync(CORE_JAR)) return MAVEN_BIN
  mkdirSync(MAVEN_HOME, { recursive: true })
  await archiveEnsure()
  await archiveExtract(ARCHIVE)
  if (!existsSync(MAVEN_BIN) || !existsSync(CORE_JAR))
    throw new Error(`Maven ${MAVEN_VERSION} installation is incomplete`)
  return MAVEN_BIN
}

const main = async () => {
  const bin = await mavenEnsure()
  console.log(bin)
  return 0
}

if (import.meta.main) process.exit(await main())
