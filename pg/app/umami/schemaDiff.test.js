import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  MIGRATION_CNT,
  MODEL_CNT,
  REF_PRISMA_DIR
} from './config.js'
import {
  pslParse,
  pulledSchemaExtract,
  schemaCompare
} from './schemaDiff.js'

const UPSTREAM = `generator client {
  provider = "prisma-client"
  output   = "../src/generated/prisma"
}

model User {
  id        String    @id() @map("user_id") @db.Uuid
  name      String    @unique() @db.VarChar(255)
  age       Int       @db.Integer
  note      String?   @db.Text
  createdAt DateTime? @default(now()) @db.Timestamptz(6)
  updatedAt DateTime? @updatedAt @db.Timestamptz(6)
  apiKeys   ApiKey[]
  twoFactor TwoFactor?

  @@index([name])
  @@map("user")
}

model ApiKey {
  id     String @id() @default(cuid())
  userId String @map("user_id") @db.Uuid
  user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@index([userId])
  @@map("api_key")
}

model TwoFactor {
  id     String @id() @default(cuid())
  userId String @map("user_id") @db.Uuid
  user   User   @relation(fields: [userId], references: [id])
}
`

const PULLED = `generator client {
  provider = "prisma-client"
  output   = "../generated/prisma"
}

model User {
  id        String    @id @unique @map("user_id") @db.Uuid
  name      String    @unique @db.VarChar(255)
  age       Int
  note      String?
  createdAt DateTime? @default(now()) @db.Timestamptz(6)
  updatedAt DateTime? @updatedAt @db.Timestamptz(6)
  apiKeys   ApiKey[]
  twoFactor TwoFactor?

  @@index([name], map: "user_name_idx")
  @@map("user")
}

model ApiKey {
  id     String @id
  userId String @map("user_id") @db.Uuid
  user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@index([userId])
  @@map("api_key")
}

model TwoFactor {
  id     String @id
  userId String @map("user_id") @db.Uuid
  user   User   @relation(fields: [userId], references: [id])
}
`

describe('db pull schema comparison', () => {
  test('client defaults and default native types canonicalize away', () => {
    const [model_cnt, enum_cnt, diff_li] = schemaCompare(UPSTREAM, PULLED)
    expect(model_cnt).toBe(3)
    expect(enum_cnt).toBe(0)
    expect(diff_li).toEqual([])
  })

  test('a missing field or model is reported', () => {
    const pulled = PULLED.replace('  note      String?\n', '').replace(
      'model TwoFactor {',
      'model TwoFactorRemoved {'
    )
    const [, , diff_li] = schemaCompare(UPSTREAM, pulled)
    expect(diff_li).toContain('User.note is missing')
    expect(diff_li).toContain('model TwoFactor is missing')
    expect(diff_li).toContain('model TwoFactorRemoved is extra')
  })

  test('a wrong type, index or persisted default is reported', () => {
    const pulled = PULLED.replace('age       Int\n', 'age       BigInt\n')
      .replace('  @@index([name], map: "user_name_idx")\n', '')
      .replace('@default(now())', '@default(dbgenerated("now()"))')
    const [, , diff_li] = schemaCompare(UPSTREAM, pulled)
    expect(diff_li).toContain('User.age type Int != BigInt')
    expect(diff_li).toContain('User lacks @@index([name])')
    expect(diff_li).toContain('User.createdAt lacks @default(now())')
    expect(diff_li).toContain(
      'User.createdAt has extra @default(dbgenerated("now()"))'
    )
  })

  test('enum values must match in both directions', () => {
    const upstream = `enum Role {
  ADMIN
  USER
}

model User {
  id   String @id
  role Role
}
`
    const pulled = `enum Role {
  ADMIN
}

model User {
  id   String @id
  role Role
}
`
    const [, enum_cnt, diff_li] = schemaCompare(upstream, pulled)
    expect(enum_cnt).toBe(1)
    expect(diff_li).toContain('enum Role values differ: ADMIN,USER != ADMIN')
  })

  test('the transcript preamble is not part of the schema', () => {
    const text =
      'Loaded Prisma config from prisma.config.ts.\n\n' +
      'generator client {\n  provider = "prisma-client"\n}\n'
    expect(pulledSchemaExtract(text)).toBe(
      'generator client {\n  provider = "prisma-client"\n}\n'
    )
  })

  test('the upstream project has the declared model and migration counts', () => {
    const schema = readFileSync(join(REF_PRISMA_DIR, 'schema.prisma'), 'utf8'),
      parsed = pslParse(schema),
      migration_li = readdirSync(join(REF_PRISMA_DIR, 'migrations'), {
        withFileTypes: true
      }).filter((entry) => entry.isDirectory())
    expect(parsed.model_map.size).toBe(MODEL_CNT)
    expect(parsed.enum_map.size).toBe(0)
    expect(migration_li.length).toBe(MIGRATION_CNT)
    expect(existsSync(join(REF_PRISMA_DIR, 'migrations', 'migration_lock.toml'))).toBe(
      true
    )
  })
})
