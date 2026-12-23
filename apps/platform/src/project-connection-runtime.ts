import { configurePoolAuthentication } from './project-pool-auth.ts'
import postgres from 'postgres'
import { z } from 'zod'
import { isIP, createConnection, createServer } from 'node:net'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { sql } from './database.ts'
import { docker, openRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'
const exec = promisify(execFile)
export const cidr = z
  .string()
  .max(64)
  .refine((value) => {
    const [ip, prefix, extra] = value.split('/')
    const version = isIP(ip)
    return (
      /^[0-9a-fA-F:.]+$/.test(ip) &&
      !extra &&
      version > 0 &&
      prefix !== undefined &&
      /^\d+$/.test(prefix) &&
      Number(prefix) <= (version === 4 ? 32 : 128)
    )
  }, 'Enter a valid IP network with a prefix length.')
export const connectionConfig = z
  .object({
    default_pool_size: z.number().int().min(1).max(25).default(15),
    max_client_conn: z.number().int().min(1).max(200).default(200),
    ssl: z.boolean().default(false),
    dbAllowedCidrs: z
      .array(cidr.refine((v) => isIP(v.split('/')[0]) === 4))
      .max(64)
      .default(['0.0.0.0/0']),
    dbAllowedCidrsV6: z
      .array(cidr.refine((v) => isIP(v.split('/')[0]) === 6))
      .max(64)
      .default(['::/0']),
  })
  .strict()
export type ConnectionConfig = z.infer<typeof connectionConfig>
const refSchema = z.string().regex(/^[a-f0-9]{20}$/)
const quote = (value: string) => '"' + value.replaceAll('"', '""') + '"'
export function clientHba(config: ConnectionConfig) {
  const type = config.ssl ? 'hostssl' : 'host'
  return (
    [...config.dbAllowedCidrs, ...config.dbAllowedCidrsV6]
      .map((net) => `${type} all all ${net} scram-sha-256`)
      .join('\n') + '\nhost all all 0.0.0.0/0 reject\nhost all all ::/0 reject\n'
  )
}
export function projectAdmin(project: RuntimeProject) {
  if (!project.db_port || !project.runtime_secrets)
    throw Error('The project database is unavailable.')
  return postgres({
    host: '127.0.0.1',
    port: project.db_port,
    database: 'postgres',
    username: 'openstead_admin',
    password: openRuntimeSecrets(project.runtime_secrets).adminPassword,
    max: 1,
    connect_timeout: 3,
    connection: { event_triggers: 'off', statement_timeout: 5000, lock_timeout: 3000 },
  })
}
export async function savedConnections(ref: string) {
  const [row] =
    await sql`select config,port,session_port,certificate,credential_revision,adapter_version,applied from openstead.project_connections where project_ref=${ref}`
  return {
    config: connectionConfig.parse(row?.config ?? {}),
    port: row?.port as number | undefined,
    sessionPort: row?.session_port as number | undefined,
    certificate: row?.certificate as string | undefined,
    credentialRevision: row?.credential_revision as string | undefined,
    adapterVersion: Number(row?.adapter_version ?? 0),
    applied: row?.applied === true,
  }
}
async function availablePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') return reject(Error('No local port available'))
      server.close((error) => (error ? reject(error) : resolve(address.port)))
    })
  })
}
export async function reconcileConnections(
  project: RuntimeProject,
  target?: Partial<ConnectionConfig>
) {
  const ref = refSchema.parse(project.ref),
    name = `openstead-project-${ref}-pooler`,
    volume = `${name}-config`
  if (project.high_availability)
    throw Error('Connection configuration is managed by the High Availability cluster.')
  const lock = await sql.reserve()
  await lock`select pg_advisory_lock(hashtextextended(${ref},29029))`
  const directory = await mkdtemp(join(tmpdir(), 'openstead-connections-'))
  try {
    const saved = await savedConnections(ref),
      config = connectionConfig.parse({
        ...saved.config,
        ...Object.fromEntries(
          Object.entries(target ?? {}).filter(([, value]) => value !== undefined)
        ),
      })
    const containers = (await docker(['ps', '-a', '--format', '{{.Names}}'])).split('\n')
    let present = containers.includes(name)
    if (
      !target &&
      present &&
      saved.port &&
      saved.sessionPort &&
      saved.certificate &&
      saved.applied &&
      saved.adapterVersion === 1 &&
      saved.credentialRevision === project.runtime_secrets &&
      (await docker(['inspect', '--format', '{{.State.Running}}', name])) === 'true'
    )
      return {
        ...saved,
        port: saved.port,
        sessionPort: saved.sessionPort,
        certificate: saved.certificate,
      }
    if (present && !saved.certificate) {
      await docker(['rm', '--force', name])
      present = false
    }
    if (present) {
      const bindings = JSON.parse(
        await docker(['inspect', '--format', '{{json .HostConfig.PortBindings}}', name])
      )
      if (!bindings['5432/tcp']?.[0]?.HostPort) {
        await docker(['rm', '--force', name])
        present = false
      }
    }
    const transactionPort = saved.port ?? (await availablePort()),
      directPort = saved.sessionPort ?? (await availablePort())
    await sql`update openstead.project_connections set applied=false where project_ref=${ref}`
    const image =
      'edoburu/pgbouncer@sha256:60da975e9d47dd4785df5f855ee803dd54a185cc9509a6c81497b18756cabc08'
    let certificate = saved.certificate
    if (!present) {
      await docker(['volume', 'create', '--label', 'openstead.managed=project', volume])
      if (!certificate)
        await exec(
          'openssl',
          [
            'req',
            '-x509',
            '-newkey',
            'rsa:2048',
            '-sha256',
            '-nodes',
            '-days',
            '365',
            '-subj',
            '/CN=localhost',
            '-addext',
            'subjectAltName=DNS:localhost,IP:127.0.0.1',
            '-keyout',
            join(directory, 'server.key'),
            '-out',
            join(directory, 'server.crt'),
          ],
          { timeout: 15000 }
        )
      if (!certificate) certificate = await readFile(join(directory, 'server.crt'), 'utf8')
      await docker([
        'create',
        '--name',
        name,
        '--label',
        `openstead.project=${ref}`,
        '--network',
        `openstead-project-${ref}`,
        '--memory',
        '64m',
        '--cpus',
        '0.25',
        '--pids-limit',
        '64',
        '--restart',
        'unless-stopped',
        '--security-opt',
        'no-new-privileges',
        '-v',
        `${volume}:/etc/pgbouncer`,
        '-p',
        `127.0.0.1:${transactionPort}:5432`,
        '-p',
        `127.0.0.1:${directPort}:5433`,
        '--init',
        '--entrypoint',
        'sh',
        image,
        '-c',
        'pgbouncer /etc/pgbouncer/session.ini & exec pgbouncer /etc/pgbouncer/pgbouncer.ini',
      ])
    }
    const [latest] = await sql`select runtime_secrets from openstead.projects where ref=${ref}`
    project = { ...project, runtime_secrets: latest.runtime_secrets }
    const db = projectAdmin(project)
    let authPassword: string
    try {
      authPassword = await configurePoolAuthentication(
        db,
        openRuntimeSecrets(project.runtime_secrets!).adminPassword
      )
    } finally {
      await db.end()
    }
    const password = openRuntimeSecrets(project.runtime_secrets!).password
    await writeFile(
      join(directory, 'userlist.txt'),
      `${quote('postgres')} ${quote(password)}\n${quote('openstead_pooler')} ${quote(authPassword)}\n`,
      { mode: 0o600 }
    )
    await writeFile(join(directory, 'client_hba.conf'), clientHba(config), { mode: 0o600 })
    await writeFile(
      join(directory, 'pgbouncer.ini'),
      `[databases]\npostgres = host=openstead-project-${ref}-db port=5432 dbname=postgres auth_user=openstead_pooler\n[pgbouncer]\nlisten_addr = 0.0.0.0\nlisten_port = 5432\nauth_type = hba\nauth_hba_file = /etc/pgbouncer/client_hba.conf\nauth_file = /etc/pgbouncer/userlist.txt\nauth_query = SELECT username, password FROM openstead_management.lookup_pool_user($1)\nauth_dbname = postgres\npool_mode = transaction\ndefault_pool_size = ${config.default_pool_size}\nmax_client_conn = ${config.max_client_conn}\nignore_startup_parameters = extra_float_digits\nclient_tls_sslmode = ${config.ssl ? 'require' : 'allow'}\nclient_tls_cert_file = /etc/pgbouncer/server.crt\nclient_tls_key_file = /etc/pgbouncer/server.key\nserver_tls_sslmode = disable\nserver_reset_query = DISCARD ALL\nserver_reset_query_always = 1\nlog_connections = 0\nlog_disconnections = 0\n`,
      { mode: 0o600 }
    )
    const sessionConfig = (await readFile(join(directory, 'pgbouncer.ini'), 'utf8'))
      .replace('listen_port = 5432', 'listen_port = 5433')
      .replace('pool_mode = transaction', 'pool_mode = session')
    await writeFile(join(directory, 'session.ini'), sessionConfig, { mode: 0o600 })
    await docker(['cp', directory + '/.', name + ':/etc/pgbouncer/'])
    await docker([
      'run',
      '--rm',
      '--user',
      '0',
      '-v',
      `${volume}:/config`,
      '--entrypoint',
      'sh',
      image,
      '-c',
      'chown -R postgres:postgres /config && chmod 700 /config && chmod 600 /config/*',
    ])
    // Restart drops pre-existing clients so a newly restricted network cannot retain access.
    if (present) await docker(['restart', '--time', '3', name])
    else await docker(['start', name])
    const ports = JSON.parse(
      await docker(['inspect', '--format', '{{json .NetworkSettings.Ports}}', name])
    )
    const port = Number(ports['5432/tcp']?.[0]?.HostPort)
    const sessionPort = Number(ports['5433/tcp']?.[0]?.HostPort)
    if (!Number.isInteger(port) || port < 1)
      throw Error('The database connection endpoint did not start.')
    for (const listening of [port, sessionPort]) {
      let ready = false
      for (let attempt = 0; attempt < 30 && !ready; attempt++) {
        ready = await new Promise<boolean>((resolve) => {
          const socket = createConnection({ host: '127.0.0.1', port: listening })
          const done = (ok: boolean) => {
            socket.destroy()
            resolve(ok)
          }
          socket.setTimeout(500, () => done(false))
          socket.once('connect', () => done(true))
          socket.once('error', () => done(false))
        })
        if (!ready) await new Promise((resolve) => setTimeout(resolve, 100))
      }
      if (!ready) throw Error('The database connection endpoint failed its readiness check.')
    }
    await sql`insert into openstead.project_connections(project_ref,config,port,session_port,certificate,credential_revision,adapter_version,applied) values(${ref},${sql.json(config)},${port},${sessionPort},${certificate!},${project.runtime_secrets},1,true) on conflict(project_ref) do update set config=excluded.config,port=excluded.port,session_port=excluded.session_port,certificate=excluded.certificate,credential_revision=excluded.credential_revision,adapter_version=excluded.adapter_version,applied=true`
    return { config, port, sessionPort, certificate: certificate! }
  } finally {
    try {
      await rm(directory, { recursive: true, force: true })
    } finally {
      try {
        await lock`select pg_advisory_unlock(hashtextextended(${ref},29029))`
      } finally {
        lock.release()
      }
    }
  }
}
export async function ensureConnections(project: RuntimeProject) {
  const saved = await savedConnections(project.ref)
  if (
    saved.port &&
    saved.sessionPort &&
    saved.certificate &&
    saved.applied &&
    saved.adapterVersion === 1 &&
    saved.credentialRevision === project.runtime_secrets
  ) {
    try {
      if (
        (await docker([
          'inspect',
          '--format',
          '{{.State.Running}}',
          `openstead-project-${refSchema.parse(project.ref)}-pooler`,
        ])) === 'true'
      )
        return { ...saved, port: saved.port, certificate: saved.certificate }
    } catch {
      /* A deleted sidecar is recreated from its persisted configuration. */
    }
  }
  return reconcileConnections(project)
}
