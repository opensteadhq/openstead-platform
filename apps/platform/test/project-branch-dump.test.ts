import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeBranchDump } from '../src/project-branch-runtime.ts'

test('branch snapshots preserve function bodies and migration SQL literals', () => {
  const functionBody =
    'CREATE FUNCTION public.example() RETURNS text LANGUAGE sql AS $body$\nselect $text$\n-- literal text\n\n\\literal\n$text$;\n$body$;'
  const dump =
    '\\restrict OpensteadBranchSnapshot\n\nCREATE SCHEMA public;\n' +
    functionBody +
    '\n\\unrestrict OpensteadBranchSnapshot'
  const result = normalizeBranchDump(dump)
  assert.ok(result.includes(functionBody))
  assert.ok(result.includes('CREATE SCHEMA IF NOT EXISTS public;'))
  assert.ok(!result.includes('\\restrict OpensteadBranchSnapshot'))
  assert.ok(!result.includes('\\unrestrict OpensteadBranchSnapshot'))
})
