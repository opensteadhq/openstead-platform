import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { config } from './config.ts'

export const ETL_IMAGE = 'openstead/etl-replicator:22f6f69ff2744d94519443175cb79ea2fb6ab2b2'
export const publicationName = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/)
export const pipelineConfig = z
  .object({
    publication_name: publicationName,
    batch: z
      .object({
        max_fill_ms: z.number().int().min(1).max(60000).optional(),
        max_bytes: z.number().int().min(1024).max(67108864).optional(),
        memory_budget_ratio: z.number().positive().max(0.5).optional(),
      })
      .nullable()
      .optional(),
    max_table_sync_workers: z.number().int().min(1).max(8).nullable().optional(),
    max_copy_connections_per_table: z.number().int().min(1).max(8).nullable().optional(),
    table_error_retry_delay_ms: z.number().int().min(1000).max(86400000).nullable().optional(),
    table_error_retry_max_attempts: z.number().int().min(1).max(100).nullable().optional(),
    memory_refresh_interval_ms: z.number().int().min(100).nullable().optional(),
    replication_lag_refresh_interval_ms: z.number().int().min(1000).nullable().optional(),
    invalidated_slot_behavior: z.enum(['error', 'recreate']).nullable().optional(),
    log_level: z.enum(['trace', 'debug', 'info', 'warn', 'error']).nullable().optional(),
    memory_backpressure: z
      .object({
        activate_threshold: z.number().positive().max(1),
        resume_threshold: z.number().positive().max(1),
      })
      .nullable()
      .optional(),
    table_sync_copy: z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('include_all_tables') }),
        z.object({ type: z.literal('skip_all_tables') }),
        z.object({
          type: z.literal('include_tables'),
          table_ids: z.array(z.number().int().positive()).max(1000),
        }),
        z.object({
          type: z.literal('skip_tables'),
          table_ids: z.array(z.number().int().positive()).max(1000),
        }),
      ])
      .nullable()
      .optional(),
  })
  .strict()
  .refine(
    (c) => (c.max_table_sync_workers ?? 2) * (c.max_copy_connections_per_table ?? 1) <= 16,
    'Use at most 16 copy connections.'
  )
const secret = z.string().max(65536).nullable().optional()
const boundedName = z.string().trim().min(1).max(255)
const tableOptions = z
  .object({
    tables: z
      .array(
        z
          .object({
            table_id: z.number().int().positive(),
            cluster_by: z.array(z.string().max(255)).max(4).optional(),
            partition_by: z
              .union([
                z.object({
                  kind: z.literal('time_column'),
                  column: boundedName,
                  granularity: z.enum(['hour', 'day', 'month', 'year']).optional(),
                }),
                z.object({
                  kind: z.literal('integer_range'),
                  column: boundedName,
                  start: z.number().int(),
                  end: z.number().int(),
                  interval: z.number().int().positive(),
                }),
                z.object({
                  kind: z.literal('ingestion_time'),
                  granularity: z.enum(['hour', 'day', 'month', 'year']).optional(),
                }),
              ])
              .nullable()
              .optional(),
          })
          .strict()
      )
      .max(1000)
      .optional(),
  })
  .strict()
export const destinationConfig = z.union([
  z
    .object({
      clickhouse: z
        .object({
          url: z.string().url().max(2048),
          user: boundedName,
          password: secret,
          database: boundedName,
          engine: z.enum(['merge_tree', 'replacing_merge_tree']).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      big_query: z
        .object({
          project_id: z.string().regex(/^[a-z][a-z0-9-]{4,62}$/),
          dataset_id: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,1023}$/),
          service_account_key: secret,
          connection_pool_size: z.number().int().min(1).max(16).nullable().optional(),
          max_staleness_mins: z.number().int().min(0).max(65535).nullable().optional(),
          table_options: tableOptions.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      snowflake: z
        .object({
          account_id: z.string().regex(/^[A-Za-z0-9_]+-[A-Za-z0-9_]+$/),
          user: boundedName,
          private_key: secret,
          private_key_passphrase: secret,
          database: boundedName,
          schema: boundedName,
          role: boundedName.nullable().optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ducklake: z
        .object({
          catalog_url: secret,
          data_path: z
            .string()
            .regex(/^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](?:\/[^\u0000]*)?$/)
            .optional(),
          pool_size: z.number().int().min(1).max(8).nullable().optional(),
          s3_access_key_id: secret,
          s3_secret_access_key: secret,
          s3_region: z.string().max(100).nullable().optional(),
          s3_endpoint: z.string().max(2048).nullable().optional(),
          s3_url_style: z.enum(['path', 'vhost']).nullable().optional(),
          s3_use_ssl: z.boolean().nullable().optional(),
          metadata_schema: z
            .string()
            .regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/)
            .nullable()
            .optional(),
          catalog: z
            .object({
              type: z.literal('supabase_project'),
              project_ref: z.string().regex(/^[a-f0-9]{20}$/),
              pool_size: z.number().int().min(1).max(8).nullable().optional(),
              metadata_schema: z
                .string()
                .regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/)
                .nullable()
                .optional(),
            })
            .optional(),
          storage: z
            .object({
              type: z.literal('supabase_storage'),
              project_ref: z.string().regex(/^[a-f0-9]{20}$/),
              bucket: z.string().min(1).max(100),
              path: z.string().max(1000).optional(),
            })
            .optional(),
        })
        .strict(),
    })
    .strict(),
])
export const destinationKind = (value: DestinationConfig) =>
  Object.keys(value)[0] as 'clickhouse' | 'big_query' | 'snowflake' | 'ducklake'
export function destinationSecrets(value: DestinationConfig): string[] {
  if ('clickhouse' in value) return value.clickhouse.password ? [value.clickhouse.password] : []
  if ('big_query' in value)
    return value.big_query.service_account_key ? [value.big_query.service_account_key] : []
  if ('snowflake' in value)
    return [value.snowflake.private_key, value.snowflake.private_key_passphrase].filter(
      (v): v is string => Boolean(v)
    )
  return [
    value.ducklake.catalog_url,
    value.ducklake.s3_access_key_id,
    value.ducklake.s3_secret_access_key,
  ].filter((v): v is string => Boolean(v))
}
export type PipelineConfig = z.infer<typeof pipelineConfig>
export type DestinationConfig = z.infer<typeof destinationConfig>
const key = createHash('sha256')
  .update('openstead-etl-v1\0' + config.AUTH_JWT_SECRET)
  .digest()
export function sealDestination(value: DestinationConfig) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
}
export function openDestination(value: string): DestinationConfig {
  const bytes = Buffer.from(value, 'base64'),
    decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAuthTag(bytes.subarray(12, 28))
  return destinationConfig.parse(
    JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString())
  )
}
export function publicDestination(value: DestinationConfig): Record<string, unknown> {
  const kind = destinationKind(value)
  const body = { ...(value as unknown as Record<string, Record<string, unknown>>)[kind] }
  for (const field of [
    'password',
    'service_account_key',
    'private_key',
    'private_key_passphrase',
    'catalog_url',
    's3_access_key_id',
    's3_secret_access_key',
  ])
    delete body[field]
  return { [kind]: body }
}
export function mergeDestination(
  value: DestinationConfig,
  previous: DestinationConfig
): DestinationConfig {
  if (destinationKind(value) !== destinationKind(previous))
    throw new Error('Destination type cannot be changed.')
  const kind = destinationKind(value),
    body = { ...(value as unknown as Record<string, Record<string, unknown>>)[kind] },
    old = (previous as unknown as Record<string, Record<string, unknown>>)[kind]
  const recipientFields = {
    clickhouse: ['url', 'user'],
    big_query: ['project_id', 'dataset_id'],
    snowflake: ['account_id', 'user'],
    ducklake: ['data_path', 's3_endpoint', 'catalog', 'storage'],
  }[kind]
  const sameRecipient = recipientFields.every(
    (field) => JSON.stringify(body[field]) === JSON.stringify(old[field])
  )
  if (sameRecipient)
    for (const field of [
      'password',
      'service_account_key',
      'private_key',
      'private_key_passphrase',
      'catalog_url',
      's3_access_key_id',
      's3_secret_access_key',
    ])
      if (body[field] === undefined && old[field] !== undefined) body[field] = old[field]
  return destinationConfig.parse({ [kind]: body })
}
