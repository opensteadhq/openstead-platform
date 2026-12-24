export const STORAGE_SOURCE = 'https://github.com/opensteadhq/storage'
export const STORAGE_REVISION = 'f09795e620cb22234df7755a10add44d73b9494e'
export const STORAGE_IMAGE = `ghcr.io/opensteadhq/storage:sha-${STORAGE_REVISION}`

export function validateStorageImage(value: unknown): string {
  const images = value as Array<{ Id?: string; Config?: { Labels?: Record<string, string> } }>
  const image = Array.isArray(images) && images.length === 1 ? images[0] : undefined
  if (
    !image?.Id?.match(/^sha256:[a-f0-9]{64}$/) ||
    image.Config?.Labels?.['org.opencontainers.image.source'] !== STORAGE_SOURCE ||
    image.Config?.Labels?.['org.opencontainers.image.revision'] !== STORAGE_REVISION
  ) {
    throw Error(
      'Storage image does not match the pinned Openstead fork. Build it with scripts/build-storage.ts before provisioning.'
    )
  }
  return image.Id
}
