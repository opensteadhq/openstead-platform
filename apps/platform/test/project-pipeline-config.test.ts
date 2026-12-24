import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  destinationConfig,
  pipelineConfig,
  sealDestination,
  openDestination,
  publicDestination,
  mergeDestination,
} from '../src/project-pipeline-config.ts'
const destination = {
  clickhouse: {
    url: 'https://example.com',
    user: 'etl',
    password: 'private-password',
    database: 'default',
  },
}
test('destination encryption and response masking prevent disclosure', () => {
  const sealed = sealDestination(destination)
  assert(!sealed.includes('private-password'))
  assert.deepEqual(openDestination(sealed), destination)
  assert(!JSON.stringify(publicDestination(destination)).includes('private-password'))
  assert.throws(() => openDestination(sealed.slice(0, -4) + 'AAAA'))
})
test('edits preserve credentials only for an unchanged recipient', () => {
  const edit = { clickhouse: { url: 'https://example.com', user: 'etl', database: 'updated' } }
  assert.equal(
    (mergeDestination(edit, destination) as typeof destination).clickhouse.password,
    'private-password'
  )
  assert.equal(
    (
      mergeDestination(
        { clickhouse: { ...edit.clickhouse, url: 'https://other.example.com' } },
        destination
      ) as typeof destination
    ).clickhouse.password,
    undefined
  )
})
test('runtime configuration bounds resources and rejects SQL identifiers', () => {
  assert(pipelineConfig.safeParse({ publication_name: 'app_events' }).success)
  assert(!pipelineConfig.safeParse({ publication_name: 'p";DROP TABLE x;--' }).success)
  assert(
    !pipelineConfig.safeParse({
      publication_name: 'p',
      max_table_sync_workers: 8,
      max_copy_connections_per_table: 8,
    }).success
  )
  assert(
    !destinationConfig.safeParse({ clickhouse: { ...destination.clickhouse }, unexpected: true })
      .success
  )
})
