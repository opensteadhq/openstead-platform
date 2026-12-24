import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { config } from './config.ts'

export const ETL_IMAGE = 'openstead/etl-replicator:8c9e45834c60a375a635e76df3382e07c181389c'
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
export const destinationConfig = z
  .object({
    clickhouse: z
      .object({
        url: z.string().url().max(2048),
        user: z.string().min(1).max(100),
        password: z.string().max(4096).nullable().optional(),
        database: z.string().min(1).max(100),
        engine: z.enum(['merge_tree', 'replacing_merge_tree']).optional(),
      })
      .strict(),
  })
  .strict()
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
export function publicDestination(value: DestinationConfig) {
  const { password: _, ...clickhouse } = value.clickhouse
  return { clickhouse }
}
export function mergeDestination(value: DestinationConfig, previous: DestinationConfig) {
  if (
    value.clickhouse.password === undefined &&
    value.clickhouse.url === previous.clickhouse.url &&
    value.clickhouse.user === previous.clickhouse.user
  )
    return { clickhouse: { ...value.clickhouse, password: previous.clickhouse.password } }
  return value
}
