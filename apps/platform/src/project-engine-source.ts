export const PROJECT_ENGINES = {
  realtime: {
    source: 'https://github.com/opensteadhq/realtime',
    revision: '5a0aa2884e7079c50a57cdc3580c18f999b7d2de',
    target: undefined,
  },
  edge: {
    source: 'https://github.com/opensteadhq/edge-runtime',
    revision: '0bfc07012d0aed9982dc62be64a0a738658597e0',
    target: 'edge-runtime-base',
  },
} as const
export type ProjectEngine = keyof typeof PROJECT_ENGINES
export function engineImage(engine: ProjectEngine) {
  const entry = PROJECT_ENGINES[engine]
  return `ghcr.io/opensteadhq/${engine === 'edge' ? 'edge-runtime' : engine}:sha-${entry.revision}`
}
export function validateEngineImage(engine: ProjectEngine, value: unknown): string {
  const images = value as Array<{ Id?: string; Config?: { Labels?: Record<string, string> } }>
  const image = Array.isArray(images) && images.length === 1 ? images[0] : undefined
  const source = PROJECT_ENGINES[engine]
  if (
    !image?.Id?.match(/^sha256:[a-f0-9]{64}$/) ||
    image.Config?.Labels?.['org.opencontainers.image.source'] !== source.source ||
    image.Config?.Labels?.['org.opencontainers.image.revision'] !== source.revision
  ) {
    throw Error(`Build the pinned Openstead ${engine} fork before provisioning.`)
  }
  return image.Id
}
