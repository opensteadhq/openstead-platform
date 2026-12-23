import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, stat, rm, chmod } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { z } from 'zod'
import { sql } from './database.ts'
import { docker } from './project-runtime.ts'

export const backupDirectory = resolve(
  process.env.OPENSTEAD_BACKUP_DIR ?? join(homedir(), '.local/share/openstead/backups')
)
export const backupKey = z.string().uuid()
export function backupPath(key: string, file = 'database.dump') {
  if (!['database.dump', 'roles.json', 'manifest.json'].includes(file))
    throw Error('Invalid backup artifact')
  return join(backupDirectory, backupKey.parse(key), file)
}
export async function prepareBackupDirectory(key: string) {
  await mkdir(backupDirectory, { recursive: true, mode: 0o700 })
  await mkdir(join(backupDirectory, backupKey.parse(key)), { mode: 0o700 })
}
export async function checksum(file: string) {
  const hash = createHash('sha256')
  for await (const part of createReadStream(file)) hash.update(part)
  return hash.digest('hex')
}
export const rolesSchema = z.object({
  roles: z
    .array(
      z.object({
        name: z.string(),
        login: z.boolean(),
        inherit: z.boolean(),
        createrole: z.boolean(),
        bypassrls: z.boolean(),
        password: z.string().nullable(),
        connectionLimit: z.number().int(),
      })
    )
    .max(1000),
  grants: z.array(z.object({ role: z.string(), member: z.string() })).max(5000),
})
export const manifestSchema = z.object({
  version: z.literal(1),
  image: z.string().min(1),
  postgresVersion: z.string().regex(/^\d+$/),
  archive: z.string().length(64),
  roles: z.string().length(64),
})
export async function verifyBackup(key: string) {
  const manifest = manifestSchema.parse(
    JSON.parse(await readFile(backupPath(key, 'manifest.json'), 'utf8'))
  )
  const info = await stat(backupPath(key))
  if (
    info.size === 0 ||
    info.size > 512 * 1024 ** 2 ||
    (await checksum(backupPath(key))) !== manifest.archive ||
    (await checksum(backupPath(key, 'roles.json'))) !== manifest.roles
  )
    throw Error('Backup integrity check failed')
  return manifest
}
export async function protectBackupFiles(key: string) {
  for (const file of ['database.dump', 'roles.json', 'manifest.json'])
    await chmod(backupPath(key, file), 0o600)
}
export async function removeProjectBackupArtifacts(ref: string) {
  const backups =
    await sql`select storage_key from openstead.project_backups where project_ref=${ref}`
  for (const b of backups)
    await rm(join(backupDirectory, backupKey.parse(b.storage_key)), {
      recursive: true,
      force: true,
    })
  const containers = (await docker(['container', 'ls', '-a', '--format', '{{.Names}}'])).split('\n')
  for (const n of containers)
    if (n.startsWith(`openstead-project-${ref}-db-before-restore-`))
      await docker(['rm', '-f', '-v', n])
  await sql`delete from openstead.project_backups where project_ref=${ref}`
}
