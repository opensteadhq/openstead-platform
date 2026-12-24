import { describe, it, expect } from 'vitest'

import { buildComputeInstanceSnippets } from './computeInstanceSnippets'
const input = {
  name: 'my-instance',
  runtime: 'node',
  size: '4gb-2vcpu',
  access: 'private' as const,
  instances: 2,
  endpoint: 'localhost:8083/project/test',
  protocol: 'http',
}
describe('Compute source configuration', () => {
  it('produces valid instance JSON with the API size and replica count', () => {
    const snippets = buildComputeInstanceSnippets(input)
    expect(JSON.parse(snippets.configToml)).toEqual({
      runtime: 'node',
      size: '4gb-2vcpu',
      exposure: 'private',
      instances: 2,
      secrets_scope: 'all',
    })
  })
  it('preserves the project gateway prefix and protocol in invocation snippets', () => {
    const snippets = buildComputeInstanceSnippets({ ...input, access: 'public' })
    expect(snippets.javascript).toContain(
      'http://localhost:8083/project/test/compute/v1/my-instance'
    )
  })
  it('does not turn an invalid instance identifier into a second shell command', () => {
    const snippets = buildComputeInstanceSnippets({ ...input, name: 'name; echo injected' })
    expect(snippets.cli).not.toContain('echo injected')
    expect(snippets.cli).toContain('new my-instance')
  })
})
