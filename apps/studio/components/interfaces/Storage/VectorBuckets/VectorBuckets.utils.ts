import { snakeCase } from 'lodash'

export const getVectorBucketS3KeyName = (bucketId: string) => {
  return `${snakeCase(bucketId)}_keys`
}

export const getVectorBucketFDWServerName = (bucketId: string) => {
  return `${getVectorBucketFDWName(bucketId)}_server`
}

export const getVectorBucketFDWName = (bucketId: string) => {
  return `${snakeCase(bucketId)}_fdw`
}

export function findVectorForeignTable<T extends { name: string; options: string[] | null }>(
  tables: readonly T[] | undefined,
  indexName: string | undefined
): T | undefined {
  if (!indexName) return undefined
  return tables?.find(
    (table) =>
      table.options?.some((option) => option === `index_name=${indexName}`) ||
      table.name === indexName
  )
}

export function vectorDimensionExample(startValue: number, dimension: number) {
  return Array.from({ length: dimension }, (_, index) =>
    (startValue + index * 0.1).toFixed(1)
  ).join(', ')
}
