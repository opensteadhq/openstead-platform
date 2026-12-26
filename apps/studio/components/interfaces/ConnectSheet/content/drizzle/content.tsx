import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type {
  ConnectionStringPooler,
  DeploymentMode,
  StepContentProps,
} from '@/components/interfaces/ConnectSheet/Connect.types'
import { resolveOrmConnectionScenario } from '@/components/interfaces/ConnectSheet/OrmConnection.utils'
import { useIsHighAvailability } from '@/hooks/misc/useSelectedProject'

function getEnvCode({
  connectionStringPooler,
  deploymentMode,
  isHighAvailability,
}: {
  connectionStringPooler: ConnectionStringPooler
  deploymentMode: DeploymentMode
  isHighAvailability: boolean
}): string {
  const scenario = resolveOrmConnectionScenario({
    connectionStringPooler,
    deploymentMode,
    isHighAvailability,
  })

  switch (scenario) {
    case 'cli':
      return `
# Connect to Postgres via the direct connection
DATABASE_URL="${connectionStringPooler.direct}"
DIRECT_URL="${connectionStringPooler.direct}"
`
    case 'self-hosted':
      return `
# Connect to Postgres via the self-hosted transaction-mode pooler
DATABASE_URL="${connectionStringPooler.transactionShared}"
DIRECT_URL="${connectionStringPooler.sessionShared}"
`
    case 'high-availability':
      return `
# Multigres does not support connection pooling — connect to Postgres directly
DATABASE_URL="${connectionStringPooler.direct}"
DIRECT_URL="${connectionStringPooler.direct}"
`
    case 'dedicated-pooler':
      return `
# Connect to Postgres via the dedicated transaction-mode pooler (IPv4-only)
DATABASE_URL="${connectionStringPooler.transactionDedicated}"
DIRECT_URL="${connectionStringPooler.sessionDedicated}"
        `
    case 'shared-pooler-with-dedicated-alternative':
      return `
# Connect to Postgres via the shared transaction-mode pooler (IPv4-only)
DATABASE_URL="${connectionStringPooler.transactionShared}"
DIRECT_URL="${connectionStringPooler.sessionShared}"

# For paid projects, if your network supports IPv6, or you purchased the IPv4 add-on, use the dedicated transaction-mode pooler as an alternative
# DATABASE_URL="${connectionStringPooler.transactionDedicated}"
DIRECT_URL="${connectionStringPooler.sessionDedicated}"
        `
    case 'shared-pooler':
      return `
# Connect to Postgres via the shared transaction-mode pooler (IPv4-only)
DATABASE_URL="${connectionStringPooler.transactionShared}"
DIRECT_URL="${connectionStringPooler.sessionShared}"
`
  }
}

const ContentFile = ({ connectionStringPooler, deploymentMode }: StepContentProps) => {
  const isHighAvailability = useIsHighAvailability()
  const isOpensteadHosted =
    deploymentMode.isPlatform && process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true'
  const direct = connectionStringPooler.direct
  if (isOpensteadHosted && !direct)
    return (
      <p className="text-sm text-foreground-light">
        Resume your project to show its database configuration.
      </p>
    )

  const runtime = connectionStringPooler.transactionShared || direct
  const envCode = isOpensteadHosted
    ? `DATABASE_URL="${runtime}"
DIRECT_URL="${direct}"`
    : getEnvCode({ connectionStringPooler, deploymentMode, isHighAvailability })

  const files = [
    {
      name: '.env',
      language: 'bash',
      code: envCode,
    },
    {
      name: 'drizzle/schema.ts',
      language: 'tsx',
      code: `
import { pgTable, serial, text, varchar } from "drizzle-orm/pg-core";

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  fullName: text('full_name'),
  phone: varchar('phone', { length: 256 }),
});
        `,
    },
    {
      name: 'db.ts',
      language: 'tsx',
      code: `
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import 'dotenv/config'

const connectionString = process.env.DATABASE_URL
if (!connectionString) throw new Error('Set DATABASE_URL')

// Keep prepared statements disabled when using the transaction pooler.
const client = postgres(connectionString, { prepare: false })
export const db = drizzle(client)
        `,
    },
    {
      name: 'drizzle.config.ts',
      language: 'ts',
      code: `import 'dotenv/config'
import { defineConfig } from 'drizzle-kit'

const url = process.env.DIRECT_URL
if (!url) throw new Error('Set DIRECT_URL')

export default defineConfig({
  dialect: 'postgresql',
  schema: './drizzle/schema.ts',
  out: './drizzle/migrations',
  dbCredentials: { url },
})`,
    },
    {
      name: 'Generate migration',
      language: 'bash',
      code: 'npx drizzle-kit generate',
    },
  ]

  return (
    <div className="flex flex-col gap-3">
      <MultipleCodeBlock files={files} />
      <p className="text-sm text-foreground-light">
        For an existing database, use <code>npx drizzle-kit pull</code> to introspect the schema.
        Review new migrations before applying them with <code>npx drizzle-kit migrate</code>.
      </p>
    </div>
  )
}

export default ContentFile
