import { z } from 'zod'
import { config } from '../src/config.ts'
import { sql } from '../src/database.ts'
import { repositories } from '../src/github-integration.ts'
import { buildAndReleaseLocal, fetchLocalSource } from '../src/deploy-local-runtime.ts'

if (config.NODE_ENV !== 'development' || new URL(config.DATABASE_URL).hostname !== '127.0.0.1')
  throw Error('This command is limited to the local development database.')
const id = z.string().uuid().parse(process.argv[2])
let claimed = false
try {
  const [release] = await sql.begin(async (tx) => {
    const [record] =
      await tx`select r.*,a.organization_id,a.repository,a.repository_id,a.installation_id,a.branch,a.framework,a.build_command,a.start_command,g.user_id
      from openstead.deploy_releases r join openstead.deploy_applications a on a.id=r.application_id
      join openstead.github_authorizations g on g.id=a.authorization_id
      join openstead.memberships m on m.organization_id=a.organization_id and m.user_id=g.user_id
      where r.id=${id} and a.github_connected and m.role in ('owner','administrator') and r.status='Queued' for update of r`
    if (!record) throw Error('No connected queued release found.')
    await tx`update openstead.deploy_releases set status='Building' where id=${id}`
    return [record]
  })
  claimed = true
  const { auth, repositories: authorized } = await repositories(release.user_id)
  if (
    !authorized.some(
      (repo) =>
        String(repo.id) === String(release.repository_id) &&
        String(repo.installation_id) === String(release.installation_id) &&
        repo.name === release.repository
    )
  )
    throw Error('GitHub repository access revoked.')
  const source = await fetchLocalSource(release.repository, release.commit_sha, auth.token)
  const result = await buildAndReleaseLocal(
    source,
    id,
    release.application_id,
    release.build_command,
    release.start_command,
    release.framework === 'Dockerfile'
  )
  await sql`update openstead.deploy_releases set status='Ready' where id=${id}`
  console.log('Deployment ready:', 'http://' + result.host + ':8095')
} catch {
  if (claimed) await sql`update openstead.deploy_releases set status='Failed' where id=${id}`
  console.error('Local release failed. Check build and cluster configuration.')
  process.exitCode = 1
} finally {
  await sql.end()
}
