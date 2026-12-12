// Pure configuration helpers shared by the Redisson E2E runner and its suite.
//
// The upstream checkout and Maven release are pinned so a stale toolchain
// cannot silently drive another build, and every connection value is built
// here so the unit suite can verify it without a daemon or a Maven cache.

import { join } from 'node:path'

export const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..'),
  REF_DIR = join(REPO_ROOT, 'ref', 'eco', 'app', 'redisson'),
  CACHE_DIR = join(REPO_ROOT, 'compat', '.cache'),
  MAVEN_HOME = join(CACHE_DIR, 'maven'),
  MAVEN_BIN = join(MAVEN_HOME, 'bin', 'mvn'),
  M2_DIR = join(CACHE_DIR, 'm2'),
  DOWNLOAD_DIR = join(CACHE_DIR, 'download'),
  // The upstream tag and `redisson-parent` both carry this version.
  REDISSON_VERSION = '4.8.0',
  // Maven 3.9.11 is the last 3.9 line release; the archive digest below pins
  // the exact distribution this runner installs under `compat/.cache/maven`.
  MAVEN_VERSION = '3.9.11',
  MAVEN_URL =
    'https://archive.apache.org/dist/maven/maven-3/3.9.11/binaries/apache-maven-3.9.11-bin.tar.gz',
  MAVEN_SHA512 =
    'bcfe4fe305c962ace56ac7b5fc7a08b87d5abd8b7e89027ab251069faebee516' +
    'b0ded8961445d6d91ec1985dfe30f8153268843c89aa392733d1a3ec956c9978',
  DEFAULT_HOST = '127.0.0.1',
  DEFAULT_PORT = '6379',
  DEFAULT_PASSWORD = 'secret',
  DEFAULT_PD_ENDPOINT = '127.0.0.1:12379',
  DEFAULT_TIMEOUT = '300',
  // Environment keys the runner hands to the Java suite.
  ENV_HOST = 'ANYDB_REDISSON_HOST',
  ENV_PORT = 'ANYDB_REDISSON_PORT',
  ENV_PASSWORD = 'ANYDB_REDISSON_PASSWORD',
  ENV_TIMEOUT = 'ANYDB_REDISSON_TIMEOUT'

// Builds the Redis address Redisson dials for one listener.
export const redisAddress = (host = DEFAULT_HOST, port = DEFAULT_PORT) =>
  `redis://${host}:${port}`

// Serializes the pinned toolchain so prepare can skip a redundant install.
export const dependencyStamp = () =>
  JSON.stringify({
    redisson: REDISSON_VERSION,
    maven: MAVEN_VERSION,
    sha512: MAVEN_SHA512
  })

// Builds the Maven argument vector of the headless E2E suite. The upstream
// Redisson build skips tests by default, so the custom project keeps its own
// `pom.xml` and passes the timeout through a JUnit platform property.
export const mavenArgv = (
  project_dir,
  repo_local,
  mvn_bin = MAVEN_BIN,
  timeout = DEFAULT_TIMEOUT
) => [
  mvn_bin,
  '-B',
  '-ntp',
  '-Dstyle.color=never',
  '-f',
  join(project_dir, 'pom.xml'),
  `-Dmaven.repo.local=${repo_local}`,
  '-Dmaven.test.skip=false',
  `-Djunit.jupiter.execution.timeout.default=${timeout}s`,
  'test'
]

// Builds the ordered environment pairs of the Java suite.
export const suiteEnv = (
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  password = DEFAULT_PASSWORD,
  timeout = DEFAULT_TIMEOUT
) => [
  [ENV_HOST, host],
  [ENV_PORT, port],
  [ENV_PASSWORD, password],
  [ENV_TIMEOUT, timeout]
]
