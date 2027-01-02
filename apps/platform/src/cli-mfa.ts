import type postgres from 'postgres'

// Only CLI operations can inherit the authorizing session's assurance.
export function cliMfaRoute(path: string, method: string, reveal?: string) {
  const route = path.match(/^\/v1\/projects\/[a-f0-9]{20}\/(.+)$/)?.[1]
  return (
    !!route &&
    (/^(database\/migrations|functions|secrets)(\/|$)/.test(route) ||
      (method === 'GET' && route === 'api-keys' && reveal === undefined))
  )
}

export async function activeCliSession(sql: postgres.Sql, user: string, session: string) {
  const [row] = await sql`
    select 1 from auth.sessions s join auth.mfa_factors f
      on f.id=s.factor_id and f.user_id=s.user_id and f.status='verified'
    where s.id=${session} and s.user_id=${user} and s.aal='aal2'
      and (s.not_after is null or s.not_after>now())`
  return !!row
}
