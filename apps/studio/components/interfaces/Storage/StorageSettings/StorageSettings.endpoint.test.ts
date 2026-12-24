import { describe, expect, it } from 'vitest'

import { getDatabaseStorageEndpoint, getCatalogURI, getVectorURI } from './StorageSettings.utils'

describe('database-side storage connections', () => {
  it('routes only the selected local project through Docker Desktop', () => {
    const endpoint = getDatabaseStorageEndpoint('abc', 'http', 'localhost:8083/project/abc')
    expect(getCatalogURI('abc', 'http', endpoint)).toBe(
      'http://host.docker.internal:8083/project/abc/storage/v1/iceberg'
    )
    expect(getVectorURI('abc', 'http', endpoint)).toBe(
      'http://host.docker.internal:8083/project/abc/storage/v1/vector'
    )
    expect(() =>
      getDatabaseStorageEndpoint('abc', 'http', 'localhost:8083/project/other')
    ).toThrow()
  })
  it('preserves hosted endpoints and other local development installations', () => {
    expect(getDatabaseStorageEndpoint('abc', 'https', 'storage.openstead.tech/project/abc')).toBe(
      'storage.openstead.tech/project/abc'
    )
    expect(getDatabaseStorageEndpoint('abc', 'http', 'localhost:54321')).toBe('localhost:54321')
    expect(getDatabaseStorageEndpoint('abc', 'http')).toBeUndefined()
  })
})
