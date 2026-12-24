import { z } from 'zod'

const repository = z.object({ id: z.number().int().positive() })
const installation = z.object({ id: z.number().int().positive() })
const sha = z.string().regex(/^[a-f0-9]{40}$/)
export function githubBranchEvent(event: string, payload: unknown) {
  if (event === 'pull_request') {
    const value = z
      .object({
        action: z.string(),
        number: z.number().int().positive(),
        repository,
        installation,
        pull_request: z.object({
          head: z.object({ sha, ref: z.string().min(1), repo: repository.nullable() }),
          base: z.object({ ref: z.string().min(1) }),
        }),
      })
      .safeParse(payload)
    if (!value.success) return null
    const p = value.data
    // Fork SQL must never execute with a connected project's database privileges.
    if (!p.pull_request.head.repo || p.pull_request.head.repo.id !== p.repository.id) return null
    if (!['opened', 'reopened', 'synchronize', 'closed'].includes(p.action)) return null
    return {
      kind: p.action === 'closed' ? ('delete' as const) : ('preview' as const),
      repositoryId: p.repository.id,
      installationId: p.installation.id,
      pr: p.number,
      sha: p.pull_request.head.sha,
      branch: p.pull_request.head.ref,
      base: p.pull_request.base.ref,
    }
  }
  if (event === 'push') {
    const value = z
      .object({
        repository,
        installation,
        ref: z.string().startsWith('refs/heads/'),
        after: sha,
        deleted: z.boolean().optional(),
      })
      .safeParse(payload)
    if (!value.success || value.data.deleted) return null
    return {
      kind: 'production' as const,
      repositoryId: value.data.repository.id,
      installationId: value.data.installation.id,
      sha: value.data.after,
      branch: value.data.ref.slice('refs/heads/'.length),
      pr: null,
      base: null,
    }
  }
  return null
}
