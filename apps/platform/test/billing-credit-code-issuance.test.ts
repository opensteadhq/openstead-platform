import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { creditCodeIssue, generateCreditCode } from '../src/billing-credit-code-issuance.ts'

test('issued codes are unique, contain strong randomness, and hash to the redeem lookup key', () => {
  const first = generateCreditCode()
  const second = generateCreditCode()
  assert.match(first.code, /^OPENSTEAD-[A-Za-z0-9_-]{32}$/)
  assert.notEqual(first.code, second.code)
  assert.notEqual(first.hash, second.hash)
  assert.match(first.hash, /^[a-f0-9]{64}$/)
  assert.equal(first.hash, createHash('sha256').update(first.code).digest('hex'))
})

test('issuance rejects invalid credit amounts and expired codes', () => {
  assert.equal(creditCodeIssue.safeParse({ amountCents: 0, expiresAt: '2099-01-01' }).success, false)
  assert.equal(creditCodeIssue.safeParse({ amountCents: 150, expiresAt: '2000-01-01' }).success, false)
  assert.equal(creditCodeIssue.safeParse({ amountCents: 150, expiresAt: '2099-01-01', organizationSlug: '../other' }).success, false)
  assert.equal(creditCodeIssue.safeParse({ amountCents: 150, expiresAt: '2099-01-01' }).success, true)
})

test('public codes are unbound and never expire, while one-time codes still require expiry', () => {
  const publicCode = creditCodeIssue.parse({ amountCents: 2500, isPublic: true })
  assert.equal(publicCode.expiresAt, undefined)
  assert.equal(publicCode.organizationSlug, undefined)
  assert.equal(creditCodeIssue.safeParse({ amountCents: 2500, isPublic: true, organizationSlug: 'test' }).success, false)
  assert.equal(creditCodeIssue.safeParse({ amountCents: 2500, isPublic: true, expiresAt: '2099-01-01' }).success, false)
  assert.equal(creditCodeIssue.safeParse({ amountCents: 2500 }).success, false)
})
