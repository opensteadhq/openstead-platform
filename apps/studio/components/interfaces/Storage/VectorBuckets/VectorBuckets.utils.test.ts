import { describe, expect, it } from 'vitest'

import { findVectorForeignTable, vectorDimensionExample } from './VectorBuckets.utils'
describe('native Vector foreign tables', () => {
  it('matches the native index option when import normalizes or renames the SQL table', () => {
    const table = { name: 'browser_vectors', options: ['index_name=browser-vectors'] }
    expect(findVectorForeignTable([table], 'browser-vectors')).toBe(table)
    expect(findVectorForeignTable([table], 'other')).toBeUndefined()
    expect(findVectorForeignTable(undefined, 'browser-vectors')).toBeUndefined()
  })
  it('retains direct-name matches for existing wrappers', () => {
    const table = { name: 'docs', options: null }
    expect(findVectorForeignTable([table], 'docs')).toBe(table)
  })
  it('generates executable examples with exactly the requested vector dimensions', () => {
    for (const dimension of [1, 2, 3, 4000]) {
      const values = JSON.parse(`[${vectorDimensionExample(0.1, dimension)}]`)
      expect(values).toHaveLength(dimension)
      expect(values.every(Number.isFinite)).toBe(true)
    }
  })
})
