import { projectServiceProviders } from './project-service-providers.ts'
import { SERVICE_EGRESS_IMAGE } from './project-service-egress.ts'
import { mkdir, stat, open, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { docker, runtimeSettings } from './project-runtime.ts'
import { STORAGE_IMAGE, validateStorageImage } from './project-storage-source.ts'
import { engineImage, validateEngineImage } from './project-engine-source.ts'

export function validateRuntimeHost(value: unknown) {
  return z
    .object({
      OSType: z.literal('linux'),
      MemoryLimit: z.literal(true),
      PidsLimit: z.literal(true),
      CpuCfsQuota: z.literal(true),
      CgroupVersion: z.literal('2'),
      SecurityOptions: z
        .array(z.string())
        .refine((options) => options.some((option) => option.startsWith('name=seccomp'))),
    })
    .parse(value)
}

export async function runtimePreflight() {
  if (process.env.OPENSTEAD_PROJECT_PROVISIONER !== 'host') return
  const providers = projectServiceProviders()
  if (!providers.r2 || !providers.smtp)
    throw Error(
      'Production runtime requires managed project SMTP and private R2 storage configuration.'
    )
  await docker(['image', 'inspect', SERVICE_EGRESS_IMAGE])
  validateRuntimeHost(JSON.parse(await docker(['info', '--format', '{{json .}}'])))
  for (const image of [
    runtimeSettings.OPENSTEAD_POSTGRES_IMAGE,
    runtimeSettings.OPENSTEAD_AUTH_IMAGE,
  ])
    await docker(['image', 'inspect', image])
  validateStorageImage(JSON.parse(await docker(['image', 'inspect', STORAGE_IMAGE])))
  for (const engine of ['realtime', 'edge'] as const)
    validateEngineImage(engine, JSON.parse(await docker(['image', 'inspect', engineImage(engine)])))
  for (const name of [
    'OPENSTEAD_EDGE_DIR',
    'OPENSTEAD_AUTH_LOG_DIR',
    'OPENSTEAD_EDGE_LOG_DIR',
    'OPENSTEAD_SERVICE_LOG_DIR',
    'OPENSTEAD_SERVICE_EGRESS_DIR',
    'OPENSTEAD_ETL_USAGE_DIR',
    'OPENSTEAD_BACKUP_DIR',
  ]) {
    const directory = process.env[name] ?? (name === 'OPENSTEAD_SERVICE_EGRESS_DIR' ? '/var/lib/openstead/service-egress' : undefined)
    if (!directory) throw Error('Missing runtime directory configuration.')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const metadata = await stat(directory)
    if (!metadata.isDirectory() || (metadata.mode & 0o022) !== 0)
      throw Error('Runtime data directories must not be writable by other users.')
    const file = join(directory, '.preflight-' + randomUUID())
    const handle = await open(file, 'wx', 0o600)
    try {
      await handle.sync()
    } finally {
      await handle.close()
      await unlink(file)
    }
  }
}
