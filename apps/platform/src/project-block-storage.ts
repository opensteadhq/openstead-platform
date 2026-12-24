import { config } from './config.ts'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { sql } from './database.ts'
import { docker, runtimeSettings } from './project-runtime.ts'

const settings = z
  .object({
    OPENSTEAD_BLOCK_STORAGE: z.enum(['disabled', 'localstack']).default('disabled'),
    OPENSTEAD_LOCALSTACK_ENDPOINT: z.string().url().default('http://127.0.0.1:4566'),
  })
  .parse(process.env)
export const blockStorageEnabled = settings.OPENSTEAD_BLOCK_STORAGE === 'localstack'
if (blockStorageEnabled && config.NODE_ENV === 'production')
  throw Error('Local block disk emulation cannot be used in production.')
export const BLOCK_IMAGE = 'openstead-local-block-postgres:17'
export const diskSizeSchema = z.number().int().min(1).max(4)
const GIB = 1024 ** 3
export const diskNames = (ref: string) => {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  return { volume: `openstead-project-${ref}-data`, db: `openstead-project-${ref}-db` }
}
// The emulator must never silently fall through to a real AWS endpoint.
export async function localVolume(action: string, params: Record<string, string>) {
  const endpoint = new URL(settings.OPENSTEAD_LOCALSTACK_ENDPOINT)
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
    endpoint.protocol !== 'http:' ||
    endpoint.pathname !== '/'
  )
    throw Error('LocalStack must use an explicit local HTTP endpoint.')
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ Action: action, Version: '2016-11-15', ...params }),
    signal: AbortSignal.timeout(30000),
    redirect: 'error',
  })
  const xml = await response.text()
  if (!response.ok) {
    if (xml.includes('InvalidVolume.NotFound')) return null
    throw Error('The local block storage service is unavailable.')
  }
  return xml
}
export async function allocateProjectDisk(ref: string) {
  if (!blockStorageEnabled) return false
  if (runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker')
    throw Error('Local block disks require the development Docker adapter.')
  const n = diskNames(ref)
  let [disk] = await sql`select * from openstead.project_disks where project_ref=${ref}`
  if (!disk) {
    const xml = await localVolume('CreateVolume', {
      AvailabilityZone: 'us-east-1a',
      Size: '1',
      VolumeType: 'gp3',
      ClientToken: 'openstead-' + ref,
      'TagSpecification.1.ResourceType': 'volume',
      'TagSpecification.1.Tag.1.Key': 'openstead.project',
      'TagSpecification.1.Tag.1.Value': ref,
    })
    const volumeId = z
      .string()
      .regex(/^vol-[a-f0-9]+$/)
      .parse(xml?.match(/<volumeId>([^<]+)<\/volumeId>/)?.[1])
    ;[disk] =
      await sql`insert into openstead.project_disks(project_ref,volume_id,size_gb) values(${ref},${volumeId},1) on conflict(project_ref) do update set project_ref=excluded.project_ref returning *`
  }
  await allocateOwnedFilesystem(ref, 1)
  return true
}
export async function readProjectDisk(ref: string) {
  const n = diskNames(ref)
  const [disk] = await sql`select * from openstead.project_disks where project_ref=${ref}`
  if (!disk)
    throw new HTTPException(409, {
      message:
        'This project uses a legacy data volume. Disk resizing is unavailable for that volume.',
    })
  return { disk, ...(await inspectOwnedFilesystem(ref)) }
}
export async function inspectOwnedFilesystem(ref: string) {
  const n = diskNames(ref)
  const raw = await docker([
    'exec',
    n.db,
    'bash',
    '-euc',
    'test "$(cat /openstead-disk/owner)" = "$1"; findmnt -n -o FSTYPE -T /var/lib/postgresql/data | tail -1; stat -c %s /openstead-disk/data.ext4; df -B1 --output=size,used,avail /var/lib/postgresql/data | tail -1',
    '_',
    ref,
  ])
  const lines = raw.split('\n')
  if (lines[0] !== 'ext4') throw Error('The project disk is not mounted.')
  const deviceBytes = z.coerce.number().int().positive().parse(lines[1])
  const [capacity, used, available] = lines[2].trim().split(/\s+/).map(Number)
  for (const value of [capacity, used, available]) z.number().int().nonnegative().parse(value)
  if (capacity > deviceBytes || used > capacity || available > capacity)
    throw Error('Invalid filesystem metrics.')
  return { deviceBytes, capacity, used, available }
}
export async function growProjectDisk(ref: string, target: number) {
  diskSizeSchema.parse(target)
  const { disk, deviceBytes } = await readProjectDisk(ref)
  if (target < Number(disk.size_gb) || target * GIB < deviceBytes)
    throw Error('Disk shrinking is not supported.')
  // LocalStack's ModifyVolume changes metadata only. This adapter owns the image and must
  // expand both its backing file and mounted ext4 filesystem before recording success.
  let xml = await localVolume('DescribeVolumes', { 'VolumeId.1': disk.volume_id })
  if (xml === null) {
    xml = await localVolume('CreateVolume', {
      AvailabilityZone: 'us-east-1a',
      Size: String(disk.size_gb),
      VolumeType: 'gp3',
      ClientToken: 'openstead-' + ref,
    })
    const id = z
      .string()
      .regex(/^vol-[a-f0-9]+$/)
      .parse(xml?.match(/<volumeId>([^<]+)<\/volumeId>/)?.[1])
    await sql`update openstead.project_disks set volume_id=${id} where project_ref=${ref}`
    disk.volume_id = id
  }
  await localVolume('ModifyVolume', { VolumeId: disk.volume_id, Size: String(target) })
  return growOwnedFilesystem(ref, target)
}
export async function growOwnedFilesystem(ref: string, target: number) {
  diskSizeSchema.parse(target)
  await docker([
    'exec',
    diskNames(ref).db,
    'bash',
    '-euc',
    'test "$(cat /openstead-disk/owner)" = "$1"; file=/openstead-disk/data.ext4; current=$(stat -c %s "$file"); test "$2" -ge "$current"; free=$(df -PB1 /openstead-disk | tail -1 | awk \'{print $4}\'); test "$free" -gt "$(( $2 - current + 2147483648 ))"; truncate -s "$2" "$file"; device=$(findmnt -n -o SOURCE -T /var/lib/postgresql/data | tail -1); case "$device" in /dev/loop[0-9]*) ;; *) exit 1;; esac; losetup -c "$device"; resize2fs "$device"; sync',
    '_',
    ref,
    String(target * GIB),
  ])
  const actual = await inspectOwnedFilesystem(ref)
  if (actual.deviceBytes !== target * GIB || actual.capacity < target * GIB * 0.85)
    throw Error('Filesystem growth verification failed.')
  await docker(['exec', diskNames(ref).db, 'pg_isready', '-U', 'openstead_admin', '-d', 'postgres'])
  return actual
}
export async function deleteProjectDisk(ref: string) {
  const [disk] = await sql`select * from openstead.project_disks where project_ref=${ref}`
  if (disk) {
    await localVolume('DeleteVolume', { VolumeId: disk.volume_id })
    await sql`delete from openstead.project_disks where project_ref=${ref}`
  }
}

export async function allocateOwnedFilesystem(ref: string, size: number) {
  diskSizeSchema.parse(size)
  const n = diskNames(ref)
  await docker(['volume', 'create', '--label', 'openstead.managed=project', n.volume])
  await docker([
    'run',
    '--rm',
    '--network',
    'none',
    '--entrypoint',
    'bash',
    '-v',
    n.volume + ':/disk',
    BLOCK_IMAGE,
    '-euc',
    'if test -f /disk/owner; then test "$(cat /disk/owner)" = "$1"; test -s /disk/data.ext4; test "$(stat -c %s /disk/data.ext4)" -ge "$2"; exit; fi; test -z "$(ls -A /disk)"; test "$(df -PB1 /disk | tail -1 | awk \'{print $4}\')" -gt "$(($2 + 2147483648))"; truncate -s "$2" /disk/data.ext4; mkfs.ext4 -m 0 -F /disk/data.ext4; printf %s "$1" > /disk/owner',
    '_',
    ref,
    String(size * GIB),
  ])
}
