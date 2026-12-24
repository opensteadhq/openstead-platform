import { randomUUID } from 'node:crypto'
import { z } from 'zod'

const series = z.object({
  type: z.enum(['bar', 'line']),
  x_column: z.string().max(256),
  y_series: z.array(z.string().max(256)).max(3),
  cumulative: z.boolean(),
  scale: z.enum(['linear', 'log']).default('linear'),
  show_labels: z.boolean(),
})
const query = {
  title: z.string().max(256).optional(),
  view: z.enum(['table', 'chart']).optional(),
  chart: series.optional(),
  sql: z.string().max(980000),
}
const time = z.discriminatedUnion('_tag', [
  z.object({
    _tag: z.literal('absolute_time_range'),
    start: z.string().datetime(),
    end: z.string().datetime(),
  }),
  z.object({
    _tag: z.literal('relative_time_range'),
    unit: z.enum(['minute', 'hour', 'day', 'week', 'month', 'year']),
    amount: z.number().int().positive().max(10000),
  }),
])
const checkedTime = time.refine(
  (value) =>
    value._tag !== 'absolute_time_range' || Date.parse(value.end) > Date.parse(value.start),
  'End must be after start.'
)
const identity = { _id: z.string().uuid().optional() }
export const notebookInput = z
  .object({
    schema_version: z.literal(1),
    cells: z
      .array(
        z.discriminatedUnion('_tag', [
          z
            .object({ _tag: z.literal('markdown_cell'), text: z.string().max(980000), ...identity })
            .strict(),
          z
            .object({
              _tag: z.literal('database_cell'),
              ...query,
              row_limit: z.number().int().min(1).max(10000),
              database_identifier: z.string().max(256).optional(),
              ...identity,
            })
            .strict(),
          z
            .object({ _tag: z.literal('log_cell'), ...query, time_range: checkedTime, ...identity })
            .strict(),
        ])
      )
      .max(100),
  })
  .strict()
export function prepareNotebook(value: unknown, previous?: unknown) {
  const notebook = notebookInput.parse(value)
  if (Buffer.byteLength(JSON.stringify(notebook)) > 1000000)
    throw new Error('Notebook exceeds its storage limit.')
  const old = notebookInput.safeParse(previous)
  const known = new Set(old.success ? old.data.cells.map((cell) => cell._id).filter(Boolean) : [])
  const used = new Set<string>()
  return {
    ...notebook,
    cells: notebook.cells.map((cell) => {
      if (cell._id && (!known.has(cell._id) || used.has(cell._id)))
        throw new Error('Notebook cell identity is invalid.')
      const id = cell._id ?? randomUUID()
      used.add(id)
      return { ...cell, _id: id }
    }),
  }
}
