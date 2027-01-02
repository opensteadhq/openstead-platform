import { test } from 'node:test'
import assert from 'node:assert/strict'
import postgres from 'postgres'
import { activeCliSession, cliMfaRoute } from '../src/cli-mfa.ts'

test('CLI assurance only applies to supported project commands', () => {
  const p = '/v1/projects/0123456789abcdef0123/'
  for (const path of [
    'functions',
    'functions/deploy',
    'secrets',
    'database/migrations',
    'api-keys',
  ])
    assert.equal(cliMfaRoute(p + path, 'GET'), true)
  for (const path of ['functions-other', 'api-keys/123', 'billing', 'database/query'])
    assert.equal(cliMfaRoute(p + path, 'GET'), false)
  assert.equal(cliMfaRoute(p + 'api-keys', 'GET', 'true'), false)
  assert.equal(cliMfaRoute(p + 'api-keys', 'POST'), false)
  assert.equal(cliMfaRoute('/platform/cli/login', 'POST'), false)
})

const url = process.env.OPENSTEAD_CLI_TEST_DB
test(
  'MFA proof requires matching session, owner, level and active factor',
  { skip: !url },
  async () => {
    if (!url || new URL(url).hostname !== '127.0.0.1' || new URL(url).pathname !== '/cli_test')
      throw Error('Disposable local database required')
    const db = postgres(url)
    try {
      await db`create schema auth`
      await db`create table auth.sessions(id text,user_id text,factor_id text,aal text,not_after timestamptz)`
      await db`create table auth.mfa_factors(id text,user_id text,status text)`
      await db`insert into auth.sessions values('s','u','f','aal2',null)`
      await db`insert into auth.mfa_factors values('f','u','verified')`
      const active = () => activeCliSession(db, 'u', 's')
      assert.equal(await active(), true)
      assert.equal(await activeCliSession(db, 'other', 's'), false)
      await db`update auth.sessions set aal='aal1'`
      assert.equal(await active(), false)
      await db`update auth.sessions set aal='aal2',not_after=now()-interval '1 hour'`
      assert.equal(await active(), false)
      await db`update auth.sessions set not_after=null`
      await db`update auth.mfa_factors set status='unverified'`
      assert.equal(await active(), false)
      await db`update auth.mfa_factors set status='verified'`
      await db`delete from auth.sessions`
      assert.equal(await active(), false)
    } finally {
      await db.end()
    }
  }
)
