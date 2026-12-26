import assert from 'node:assert/strict'
import { test } from 'node:test'
import { preloadArgumentsForImage } from '../src/project-integrations-runtime.ts'

test('digest-pinned integration images preload their installed background workers', () => {
  const args = preloadArgumentsForImage('ghcr.io/opensteadhq/postgres@sha256:' + 'a'.repeat(64), {
    'org.openstead.pg_cron.revision': 'pinned-source-revision',
  })
  assert.ok(
    args.includes('shared_preload_libraries=supabase_vault,pg_cron,pg_net,pg_stat_statements')
  )
  assert.ok(args.includes('cron.database_name=postgres'))
})

test('digest-pinned wrappers images load vault without unavailable cron', () => {
  assert.deepEqual(
    preloadArgumentsForImage('registry/image@sha256:' + 'b'.repeat(64), {
      'org.openstead.wrappers.revision': 'pinned-source-revision',
    }),
    ['-c', 'shared_preload_libraries=supabase_vault,pg_stat_statements']
  )
})

test('base images retain the minimal preload configuration', () => {
  assert.deepEqual(preloadArgumentsForImage('postgres:17', {}), [
    '-c',
    'shared_preload_libraries=pg_stat_statements',
  ])
})
