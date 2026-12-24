import { test } from 'node:test'
import assert from 'node:assert/strict'
import { githubBranchEvent } from '../src/github-branch-events.ts'
const payload = (id = 1) => ({
  action: 'opened',
  number: 7,
  repository: { id: 1 },
  installation: { id: 2 },
  pull_request: {
    head: { sha: 'a'.repeat(40), ref: 'feature', repo: { id } },
    base: { ref: 'main' },
  },
})
test('same-repository PR events select immutable commits and cleanup actions', () => {
  assert.equal(githubBranchEvent('pull_request', payload())?.kind, 'preview')
  assert.equal(
    githubBranchEvent('pull_request', { ...payload(), action: 'closed' })?.kind,
    'delete'
  )
})
test('forks, missing repositories and unsupported events cannot provision runtimes', () => {
  assert.equal(githubBranchEvent('pull_request', payload(3)), null)
  assert.equal(githubBranchEvent('pull_request', {}), null)
  assert.equal(githubBranchEvent('issues', payload()), null)
})
test('pushes require a branch and a complete immutable commit', () => {
  const p = {
    repository: { id: 1 },
    installation: { id: 2 },
    ref: 'refs/heads/main',
    after: 'b'.repeat(40),
  }
  assert.equal(githubBranchEvent('push', p)?.branch, 'main')
  assert.equal(githubBranchEvent('push', { ...p, deleted: true }), null)
  assert.equal(githubBranchEvent('push', { ...p, after: 'main' }), null)
})
