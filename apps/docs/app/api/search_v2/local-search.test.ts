import { describe, expect, it } from 'vitest'
import { localDocsSearch } from './local-search'

describe('Openstead docs content index', () => {
  it('ranks matching guides, preserves navigation paths and caps results', async () => {
    const rows = await localDocsSearch('row level security', 3)
    expect(rows).toHaveLength(3)
    expect(rows.some((row) => row.slug === 'guides/database/postgres/row-level-security')).toBe(
      true
    )
    expect(rows.every((row) => row.slug.startsWith('guides/') && row.content === undefined)).toBe(
      true
    )
    expect(rows.every((row) => row.heading_level === 1 && row.score > 0)).toBe(true)
  })
  it('returns no fabricated result and only includes source on request', async () => {
    expect(await localDocsSearch('unfindable-f077-02d95f3305', 10)).toEqual([])
    const [row] = await localDocsSearch('row level security', 1, true)
    expect(row.content).toContain('Row Level Security')
  })
})
