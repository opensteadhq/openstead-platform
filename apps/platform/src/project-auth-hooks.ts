import { lookup } from 'node:dns/promises'
import postgres from 'postgres'
import { HTTPException } from 'hono/http-exception'
import { openRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'
import type { ProjectAuthConfig } from './project-auth-config.ts'

export const AUTH_HOOKS = [
  'MFA_VERIFICATION_ATTEMPT',
  'PASSWORD_VERIFICATION_ATTEMPT',
  'CUSTOM_ACCESS_TOKEN',
  'SEND_SMS',
  'SEND_EMAIL',
  'BEFORE_USER_CREATED',
  'AFTER_USER_CREATED',
] as const
export function postgresHook(uri: string) {
  if (!uri.startsWith('pg-functions:')) return null
  const match =
    /^pg-functions:\/\/postgres\/([a-zA-Z_][a-zA-Z0-9_]{0,62})\/([a-zA-Z_][a-zA-Z0-9_]{0,62})$/.exec(
      uri
    )
  if (
    !match ||
    ['auth', 'storage', 'pg_catalog', 'information_schema'].includes(match[1]) ||
    match[1].startsWith('openstead_')
  )
    throw new HTTPException(400, { message: 'Choose a hook function in an application schema.' })
  return { schema: match[1], name: match[2] }
}
export async function prepareAuthHooks(p: RuntimeProject, config: ProjectAuthConfig) {
  if (!AUTH_HOOKS.some((hook) => config[`HOOK_${hook}_ENABLED`])) return
  const secret = openRuntimeSecrets(p.runtime_secrets!)
  const db = postgres({
    host: '127.0.0.1',
    port: p.db_port!,
    username: 'openstead_admin',
    password: secret.adminPassword,
    database: 'postgres',
    max: 1,
    connect_timeout: 3,
    connection: { statement_timeout: 5000 },
  })
  try {
    await db.begin(async (tx) => {
      for (const hook of AUTH_HOOKS) {
        if (!config[`HOOK_${hook}_ENABLED`]) continue
        const uri = config[`HOOK_${hook}_URI`]
        const pg = postgresHook(uri)
        if (pg) {
          const rows =
            await tx`select p.oid,p.prorettype::regtype::text as result from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname=${pg.schema} and p.proname=${pg.name} and p.pronargs=1 and p.proargtypes[0]='jsonb'::regtype and not p.prosecdef`
          if (
            rows.length !== 1 ||
            !['json', 'jsonb', ...(hook === 'SEND_EMAIL' ? ['void'] : [])].includes(rows[0].result)
          )
            throw new HTTPException(400, {
              message:
                'Choose a security-invoker function with one jsonb argument and a JSON result.',
            })
          await tx`grant usage on schema ${tx(pg.schema)} to supabase_auth_admin`
          await tx`grant execute on function ${tx(pg.schema)}.${tx(pg.name)}(jsonb) to supabase_auth_admin`
          await tx`revoke execute on function ${tx(pg.schema)}.${tx(pg.name)}(jsonb) from public,anon,authenticated`
        } else {
          let url: URL
          try {
            url = new URL(uri)
          } catch {
            throw new HTTPException(400, { message: 'Use a valid HTTPS hook URL.' })
          }
          if (url.protocol !== 'https:' || url.username || url.password || url.hash)
            throw new HTTPException(400, {
              message: 'Use an HTTPS hook URL without credentials or fragments.',
            })
          const addresses = await lookup(url.hostname, { all: true, family: 4 }).catch(() => {
            throw new HTTPException(400, { message: 'The hook host could not be resolved.' })
          })
          if (
            !addresses.length ||
            addresses.some(({ address }) =>
              /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)
            )
          )
            throw new HTTPException(400, { message: 'Use a publicly reachable HTTPS hook.' })
          const signing = config[`HOOK_${hook}_SECRETS`]
          if (!/^v1,whsec_[A-Za-z0-9+/=]{32,88}(\|v1,whsec_[A-Za-z0-9+/=]{32,88})*$/.test(signing))
            throw new HTTPException(400, {
              message: 'Generate a valid webhook signing secret before enabling the hook.',
            })
        }
      }
    })
  } finally {
    await db.end()
  }
}
