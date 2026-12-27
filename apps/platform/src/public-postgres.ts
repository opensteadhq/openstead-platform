import { createHash, createPrivateKey, X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BlockList, createConnection, createServer, type Server, type Socket } from 'node:net'
import postgres from 'postgres'
import { z } from 'zod'
import { sql } from './database.ts'
import { docker, openRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'
import { savedConnections } from './project-connection-runtime.ts'
import { ownedRuntimePort } from './runtime-endpoints.ts'
import { runtimeProjectScope } from './runtime-project-scope.ts'

const config = z.object({
  OPENSTEAD_PUBLIC_POSTGRES_BIND: z.string().ip({ version: 'v4' }),
  OPENSTEAD_PUBLIC_POSTGRES_DOMAIN: z.string().regex(/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/),
  OPENSTEAD_PUBLIC_POSTGRES_CERT_DIR: z.string().startsWith('/'),
  OPENSTEAD_PUBLIC_POSTGRES_FIRST_PORT: z.coerce.number().int().min(1024).max(65535),
  OPENSTEAD_PUBLIC_POSTGRES_LAST_PORT: z.coerce.number().int().min(1024).max(65535).optional(),
}).refine((value) => (value.OPENSTEAD_PUBLIC_POSTGRES_LAST_PORT ?? 65535) >= value.OPENSTEAD_PUBLIC_POSTGRES_FIRST_PORT)

const settings = process.env.OPENSTEAD_PUBLIC_POSTGRES_BIND ? config.parse(process.env) : undefined
const endpoints = new Map<string, {
  host: string
  port: number
  databasePort: number
  revision: string
  server: Server
  sockets: Set<Socket>
}>()

export const publicPostgresConfigured = settings !== undefined

export function publicPostgresEndpoint(ref: string) {
  const endpoint = endpoints.get(ref)
  if (endpoint?.server.listening) return { host: endpoint.host, port: endpoint.port }
}

function acceptTlsOnly(client: Socket, port: number, networks: BlockList) {
  if (!client.remoteAddress || !networks.check(client.remoteAddress)) return client.destroy()
  client.on('error', () => client.destroy())
  client.setTimeout(5000, () => client.destroy())
  const negotiate = () => {
    const request = client.read(8) as Buffer | null
    if (!request) return
    client.removeListener('readable', negotiate)
    if (request.readUInt32BE(0) !== 8 || request.readUInt32BE(4) !== 80877103)
      return client.destroy()
    const backend = createConnection({ host: '127.0.0.1', port })
    backend.on('error', () => client.destroy())
    backend.once('close', () => client.destroy())
    client.once('close', () => backend.destroy())
    backend.write(request)
    backend.once('data', (response) => {
      if (response.length !== 1 || response[0] !== 0x53) return client.destroy()
      client.write(response)
      client.setTimeout(0)
      client.pipe(backend).pipe(client)
    })
  }
  client.on('readable', negotiate)
}

async function reservePort(ref: string, first: number, last: number) {
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(714099)`
    const [saved] = await tx`select port from openstead.public_postgres_ports where project_ref=${ref}`
    if (saved) return Number(saved.port)
    const [candidate] = await tx`
      select slot.port from generate_series(${first}::int,${last}::int) as slot(port)
      where not exists(select 1 from openstead.public_postgres_ports p where p.port=slot.port)
      order by slot.port limit 1`
    if (!candidate) throw Error('Public PostgreSQL port range is exhausted.')
    await tx`insert into openstead.public_postgres_ports(project_ref,port) values(${ref},${candidate.port})`
    return Number(candidate.port)
  })
}

function closeEndpoint(ref: string) {
  const endpoint = endpoints.get(ref)
  if (!endpoint) return
  endpoints.delete(ref)
  endpoint.server.close()
  for (const socket of endpoint.sockets) socket.destroy()
}

async function reconcile(project: RuntimeProject, options: z.infer<typeof config>) {
  const ref = z.string().regex(/^[a-f0-9]{20}$/).parse(project.ref)
  const name = 'openstead-project-' + ref + '-db'
  const databasePort = ownedRuntimePort(JSON.parse(await docker(['inspect', name])), ref, name, 5432)
  if (!databasePort || databasePort !== project.db_port || !project.runtime_secrets)
    throw Error('Public PostgreSQL requires a running project database.')
  const host = ref + '.' + options.OPENSTEAD_PUBLIC_POSTGRES_DOMAIN
  await writeFile(join(options.OPENSTEAD_PUBLIC_POSTGRES_CERT_DIR, 'requests', ref), new Date().toISOString(), { mode: 0o600 })
  const directory = join(options.OPENSTEAD_PUBLIC_POSTGRES_CERT_DIR, 'certificates', host)
  const [certificate, key] = await Promise.all([
    readFile(join(directory, 'fullchain.pem')),
    readFile(join(directory, 'privkey.pem')),
  ])
  const leaf = new X509Certificate(certificate)
  if (!leaf.checkHost(host, { wildcards: false }) ||
      Date.parse(leaf.validFrom) > Date.now() ||
      Date.parse(leaf.validTo) <= Date.now() || !leaf.checkPrivateKey(createPrivateKey(key))) throw Error('The project TLS certificate is invalid.')
  const state = await savedConnections(ref)
  const revision = createHash('sha256').update(certificate).update(key)
    .update(JSON.stringify([state.config.dbAllowedCidrs, state.config.max_client_conn])).digest('hex')
  const current = endpoints.get(ref)
  if (current?.revision === revision && current.databasePort === databasePort) return
  const port = await reservePort(ref, options.OPENSTEAD_PUBLIC_POSTGRES_FIRST_PORT, options.OPENSTEAD_PUBLIC_POSTGRES_LAST_PORT ?? Math.min(options.OPENSTEAD_PUBLIC_POSTGRES_FIRST_PORT + 19, 65535))
  closeEndpoint(ref)
  const snapshot = await mkdtemp(join(tmpdir(), 'openstead-public-postgres-'))
  try {
    await writeFile(join(snapshot, 'public-postgres.crt'), certificate, { mode: 0o600 })
    await writeFile(join(snapshot, 'public-postgres.key'), key, { mode: 0o600 })
    for (const file of ['public-postgres.crt', 'public-postgres.key'])
      await docker(['cp', join(snapshot, file), name + ':/tmp/' + file])
  } finally {
    await rm(snapshot, { recursive: true, force: true })
  }
  await docker(['exec', '-u', 'root', name, 'sh', '-ec',
    'for file in public-postgres.crt public-postgres.key; do install -o postgres -g postgres -m 600 "/tmp/$file" "$PGDATA/$file.new"; mv "$PGDATA/$file.new" "$PGDATA/$file"; rm "/tmp/$file"; done'])
  for (const setting of ["ssl='on'", "ssl_cert_file='public-postgres.crt'", "ssl_key_file='public-postgres.key'"])
    await docker(['exec', '-u', 'postgres', name, 'psql', '-U', 'openstead_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qc', 'ALTER SYSTEM SET ' + setting])
  await docker(['exec', '-u', 'postgres', name, 'psql', '-U', 'openstead_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qc', 'SELECT pg_reload_conf()'])
  const probe = postgres({ host: '127.0.0.1', port: databasePort, username: 'postgres',
    database: 'postgres', password: openRuntimeSecrets(project.runtime_secrets).password,
    ssl: { servername: host, rejectUnauthorized: true }, connect_timeout: 5, max: 1 })
  try { await probe`select 1` } finally { await probe.end({ timeout: 1 }) }

  const networks = new BlockList()
  for (const cidr of state.config.dbAllowedCidrs) {
    const [ip, bits] = cidr.split('/')
    networks.addSubnet(ip, Number(bits))
  }
  const sockets = new Set<Socket>()
  const server = createServer((client) => {
    sockets.add(client)
    client.once('close', () => sockets.delete(client))
    acceptTlsOnly(client, databasePort, networks)
  })
  server.maxConnections = state.config.max_client_conn
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, options.OPENSTEAD_PUBLIC_POSTGRES_BIND, resolve)
  })
  server.on('error', () => closeEndpoint(ref))
  endpoints.set(ref, { host, port, databasePort, revision, server, sockets })
}

export async function reconcilePublicPostgres() {
  if (!settings) return
  const projects = await sql<RuntimeProject[]>`
    select * from openstead.projects where status='ACTIVE_HEALTHY' and not high_availability
      and ${runtimeProjectScope('ref')}`
  const active = new Set(projects.map((project) => project.ref))
  for (const ref of endpoints.keys()) if (!active.has(ref)) closeEndpoint(ref)
  for (const project of projects) {
    try {
      await reconcile(project, settings)
    } catch {
      closeEndpoint(project.ref)
      console.error('Public PostgreSQL is pending for project', project.ref)
    }
  }
}
