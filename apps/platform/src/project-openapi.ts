import { z } from 'zod'

const documentSchema = z
  .object({
    swagger: z.string(),
    paths: z.record(z.unknown()),
    definitions: z.record(z.unknown()).optional(),
    info: z.object({ title: z.string() }).passthrough(),
  })
  .passthrough()

export function publicApiDocument(value: unknown, endpoint: URL) {
  const document = documentSchema.parse(value)
  return {
    ...document,
    host: endpoint.host,
    basePath: endpoint.pathname.replace(/\/$/, ''),
    schemes: [endpoint.protocol.slice(0, -1)],
    info: { ...document.info, title: 'Openstead Data API' },
    externalDocs: {
      description: 'Openstead API documentation',
      url: 'https://openstead.tech/docs/guides/api',
    },
  }
}
