import { serve } from '@hono/node-server'
import { app } from './app.ts'
import { config } from './config.ts'
import { migrate, sql } from './database.ts'

await migrate()
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: config.PORT }, () =>
  console.log(`Openstead account API is listening on http://localhost:${config.PORT}`)
)
async function shutdown() {
  server.close()
  await sql.end()
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
