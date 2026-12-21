import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const file = resolve('.env')
if (!existsSync(file)) {
  const databasePassword = randomBytes(24).toString('hex')
  const authPassword = randomBytes(24).toString('hex')
  writeFileSync(
    file,
    `NODE_ENV=development\nPORT=8083\nOPENSTEAD_PROJECT_PROVISIONER=disabled\nOPENSTEAD_DOCKER_CONTEXT=default\nOPENSTEAD_PROJECT_CAPACITY=2\nOPENSTEAD_BLOCK_STORAGE=disabled\nOPENSTEAD_LOCALSTACK_ENDPOINT=http://127.0.0.1:4566\nSITE_URL=http://localhost:8082\nAUTH_URL=http://127.0.0.1:9999\nAUTH_ISSUER=http://localhost:9999\nDATABASE_PASSWORD=${databasePassword}\nAUTH_DATABASE_PASSWORD=${authPassword}\nDATABASE_URL=postgres://postgres:${databasePassword}@127.0.0.1:55432/openstead_accounts\nAUTH_JWT_SECRET=${randomBytes(48).toString('hex')}\nSMTP_HOST=127.0.0.1\nSMTP_PORT=1025\nMAIL_FROM=Openstead <accounts@openstead.local>\n`,
    { mode: 0o600 }
  )
}
if (!existsSync(resolve('../studio/.env.local')))
  writeFileSync(
    resolve('../studio/.env.local'),
    `NEXT_PUBLIC_IS_PLATFORM=true\nNEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING=true\nNEXT_PUBLIC_OPENSTEAD_SCOPED_TOKENS_ENABLED=true\nNEXT_PUBLIC_API_DOMAIN=http://localhost:8083\nNEXT_PUBLIC_AUTH_RECOVERY_CODES_ENABLED=true\nNEXT_PUBLIC_AUTH_ACCOUNT_PASSWORD_ENABLED=true\nNEXT_PUBLIC_API_URL=http://localhost:8083/platform\nNEXT_PUBLIC_GOTRUE_URL=http://localhost:9999\nNEXT_PUBLIC_SITE_URL=http://localhost:8082\nNEXT_PUBLIC_DOCS_URL=https://openstead.tech/docs\nNEXT_PUBLIC_STORAGE_KEY=openstead.accounts.session\nNEXT_PUBLIC_AUTH_DEBUG_KEY=openstead.accounts.debug\nNEXT_PUBLIC_AUTH_DEBUG_PERSISTED_KEY=openstead.accounts.debug.persist\nNEXT_PUBLIC_AUTH_NAVIGATOR_LOCK_KEY=openstead.accounts.navigatorLock.disabled\nNEXT_PUBLIC_SENTRY_DISABLED=true\nNEXT_PUBLIC_ENVIRONMENT=local\nNEXT_PUBLIC_TELEMETRY_DISABLED=true\n`,
    { mode: 0o600 }
  )
console.log('Local account configuration is ready. Secrets are kept in ignored environment files.')
