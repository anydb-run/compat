#!/usr/bin/env -S bun --no-env-file
import { join } from 'node:path'
import { $ } from 'zx'
import { die, log } from '../lib.js'

$.verbose = 1
$.cwd = import.meta.dirname

const COMPOSE = join(import.meta.dirname, 'docker-compose.yml'),
  ENV_FILE = join(import.meta.dirname, '..', '.env')

process.chdir(import.meta.dirname)

if ((await $`docker compose version`.nothrow().quiet()).exitCode !== 0)
  die('the docker compose plugin is not installed')

log('shutting down PostgreSQL, keeping the pg_data volume')
await $`docker compose --env-file ${ENV_FILE} -f ${COMPOSE} down`
