import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { backupDirectory, checksum } from './project-backup-storage.ts'
import { sql } from './database.ts'
import { docker } from './project-runtime.ts'
export const pitrId = z.string().uuid()
export const pitrRef = z.string().regex(/^[a-f0-9]{20}$/)
export function pitrPath(ref: string, epoch: string) {
  return join(backupDirectory, 'pitr', pitrRef.parse(ref), pitrId.parse(epoch))
}
export function pitrRemote(epoch: string) {
  return '/tmp/openstead-pitr-' + pitrId.parse(epoch)
}
export const pitrManifest = z.object({
  base: z.string().length(64),
  wal: z.record(
    z.string().regex(/^[0-9A-F]{24}(?:\.[0-9A-F]{8}\.backup)?\.gz$|^[0-9A-F]{8}\.history\.gz$/),
    z.string().length(64)
  ),
})
export async function ensurePitrPath(ref: string, epoch: string) {
  const path = pitrPath(ref, epoch)
  await mkdir(join(path, 'wal'), { recursive: true, mode: 0o700 })
  return path
}
export async function writePitrManifest(ref: string, epoch: string) {
  const path = pitrPath(ref, epoch),
    files = await readdir(join(path, 'wal')),
    wal: Record<string, string> = {}
  for (const file of files) {
    if (file.endsWith('.tmp')) continue
    if (!/^[0-9A-F]{24}(?:\.[0-9A-F]{8}\.backup)?\.gz$|^[0-9A-F]{8}\.history\.gz$/.test(file))
      throw Error('Invalid WAL archive filename')
    wal[file] = await checksum(join(path, 'wal', file))
  }
  const manifest = { base: await checksum(join(path, 'base.tar')), wal }
  await writeFile(join(path, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 })
  return manifest
}
export async function verifyPitrArchive(ref: string, epoch: string) {
  const path = pitrPath(ref, epoch),
    manifest = pitrManifest.parse(JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8')))
  if ((await checksum(join(path, 'base.tar'))) !== manifest.base)
    throw Error('Physical backup integrity check failed')
  for (const [file, hash] of Object.entries(manifest.wal))
    if ((await checksum(join(path, 'wal', file))) !== hash)
      throw Error('WAL archive integrity check failed')
  return manifest
}
export async function pitrArchiveSize(ref: string, epoch: string) {
  const path = pitrPath(ref, epoch)
  let size = (await stat(join(path, 'base.tar'))).size
  for (const file of await readdir(join(path, 'wal')))
    size += (await stat(join(path, 'wal', file))).size
  return size
}
export async function removePitrArtifacts(ref: string) {
  pitrRef.parse(ref)
  const containers = (await docker(['container', 'ls', '-a', '--format', '{{.Names}}'])).split('\n')
  for (const n of containers)
    if (n.startsWith(`openstead-project-${ref}-db-before-pitr-`))
      await docker(['rm', '-f', '-v', n])
  await sql`delete from openstead.project_backup_restores where pitr_epoch in(select id from openstead.project_pitr_epochs where project_ref=${ref})`
  await rm(join(backupDirectory, 'pitr', ref), { recursive: true, force: true })
  await sql`delete from openstead.project_pitr_epochs where project_ref=${ref}`
}
