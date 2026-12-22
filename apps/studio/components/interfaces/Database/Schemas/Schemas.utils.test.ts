import type { PGTable, PGTableRelationship } from '@supabase/pg-meta'
import { describe, expect, test } from 'vitest'

import {
  getGraphDataFromTables,
  getEnumsAsMarkdown,
  getPoliciesAsMarkdown,
  getSchemaAsMarkdown,
} from './Schemas.utils'

describe('Schemas.utils', () => {
  // getSchemaAsMarkdown composes getTableDefinitionAsMarkdown per table, so this covers both
  test('getSchemaAsMarkdown returns properly formatted markdown', () => {
    const schema = 'public'
    const tables = [
      {
        ref: 'default',
        id: 20999,
        name: 'test',
        description: 'An excellent description',
        schema: 'public',
        isForeign: false,
        columns: [
          {
            id: '20999.1',
            isPrimary: true,
            name: 'id',
            format: 'int8',
            isNullable: false,
            isUnique: false,
            isUpdateable: true,
            isIdentity: true,
            description: '',
          },
          {
            id: '20999.2',
            isPrimary: false,
            name: 'created_at',
            format: 'timestamptz',
            isNullable: false,
            isUnique: false,
            isUpdateable: true,
            isIdentity: false,
            description: '',
          },
          {
            id: '20999.3',
            isPrimary: false,
            name: 'user_id',
            format: 'uuid',
            isNullable: true,
            isUnique: false,
            isUpdateable: true,
            isIdentity: false,
            description: '',
          },
        ],
      },
      {
        ref: 'default',
        id: 21049,
        name: 'test2',
        description: '',
        schema: 'public',
        isForeign: false,
        columns: [
          {
            id: '21049.1',
            isPrimary: true,
            name: 'id',
            format: 'int8',
            isNullable: false,
            isUnique: false,
            isUpdateable: true,
            isIdentity: true,
            description: '',
          },
          {
            id: '21049.2',
            isPrimary: false,
            name: 'created_at',
            format: 'timestamptz',
            isNullable: false,
            isUnique: false,
            isUpdateable: true,
            isIdentity: false,
            description: '',
          },
        ],
      },
      {
        id: 21009,
        ref: 'default',
        schema: 'auth',
        name: 'auth.users.id',
        description: '',
        isForeign: true,
        columns: [],
      },
    ]
    const result = getSchemaAsMarkdown(schema, tables)
    expect(result).toBe(`## Table \`test\`

An excellent description

### Columns

| Name | Type | Constraints |
|------|------|-------------|
| \`id\` | \`int8\` | Primary Identity |
| \`created_at\` | \`timestamptz\` |  |
| \`user_id\` | \`uuid\` |  Nullable |

## Table \`test2\`

### Columns

| Name | Type | Constraints |
|------|------|-------------|
| \`id\` | \`int8\` | Primary Identity |
| \`created_at\` | \`timestamptz\` |  |

`)
  })
  test('getEnumsAsMarkdown returns formatted enum section', () => {
    const enums = [
      { name: 'order_status', schema: 'public', enums: ['pending', 'processing', 'shipped'] },
      { name: 'role_type', schema: 'public', enums: ['admin', 'user'] },
      { name: 'other_enum', schema: 'auth', enums: ['a', 'b'] },
    ]
    const result = getEnumsAsMarkdown('public', enums)
    expect(result).toBe(`## Custom Types / Enums

### \`order_status\`

\`pending\` | \`processing\` | \`shipped\`

### \`role_type\`

\`admin\` | \`user\`

`)
  })

  test('getEnumsAsMarkdown returns empty string when no enums match schema', () => {
    const enums = [{ name: 'other_enum', schema: 'auth', enums: ['a', 'b'] }]
    const result = getEnumsAsMarkdown('public', enums)
    expect(result).toBe('')
  })

  test('getPoliciesAsMarkdown returns formatted policy table grouped by table', () => {
    const policies = [
      {
        name: 'users_select',
        schema: 'public',
        table: 'users',
        command: 'SELECT',
        roles: ['authenticated'],
        action: 'PERMISSIVE',
        definition: 'auth.uid() = id',
        check: null,
      },
      {
        name: 'users_insert',
        schema: 'public',
        table: 'users',
        command: 'INSERT',
        roles: ['authenticated'],
        action: 'PERMISSIVE',
        definition: null,
        check: 'auth.uid() = id',
      },
    ]
    const result = getPoliciesAsMarkdown('public', policies)
    expect(result).toContain('## RLS Policies')
    expect(result).toContain('### `users`')
    expect(result).toContain('`users_select`')
    expect(result).toContain('`users_insert`')
    expect(result).toContain('`auth.uid() = id`')
    expect(result).toContain('—')
  })

  test('getPoliciesAsMarkdown returns empty string when no policies match schema', () => {
    const policies = [
      {
        name: 'test',
        schema: 'auth',
        table: 'users',
        command: 'SELECT',
        roles: ['anon'],
        action: 'PERMISSIVE',
        definition: 'true',
        check: null,
      },
    ]
    const result = getPoliciesAsMarkdown('public', policies)
    expect(result).toBe('')
  })
})

describe('schema graph relationships', () => {
  const relationship = (sourceColumn: string, targetColumn: string): PGTableRelationship => ({
    id: 50,
    constraint_name: 'composite_fk',
    source_schema: 'public',
    source_table_name: 'child',
    source_column_name: sourceColumn,
    target_table_schema: 'public',
    target_table_name: 'parent',
    target_column_name: targetColumn,
  })
  const table = (
    id: number,
    name: string,
    names: string[],
    relationships: PGTableRelationship[],
    schema = 'public'
  ): PGTable => ({
    id,
    name,
    schema,
    rls_enabled: false,
    rls_forced: false,
    replica_identity: 'DEFAULT',
    bytes: 0,
    size: '0 bytes',
    live_rows_estimate: 0,
    dead_rows_estimate: 0,
    comment: null,
    primary_keys: [],
    relationships,
    columns: names.map((name, index) => ({
      id: `${id}.${index + 1}`,
      table_id: id,
      schema,
      table: name,
      name,
      ordinal_position: index + 1,
      data_type: 'integer',
      format: 'int4',
      is_identity: false,
      identity_generation: null,
      is_generated: false,
      is_nullable: true,
      is_updatable: true,
      is_unique: false,
      check: null,
      default_value: null,
      enums: [],
      comment: null,
    })),
  })
  test('preserves each composite-key column pair and deduplicates repeated catalog entries', async () => {
    const relations = [relationship('a', 'a'), relationship('b', 'b')]
    const graph = await getGraphDataFromTables('f025', undefined, [
      table(1, 'child', ['a', 'b'], relations),
      table(2, 'parent', ['a', 'b'], relations),
    ])
    expect(graph.edges).toHaveLength(2)
    expect(new Set(graph.edges.map((e) => e.id)).size).toBe(2)
    expect(graph.edges.map((e) => [e.sourceHandle, e.targetHandle])).toEqual([
      ['1.1', '2.1'],
      ['1.2', '2.2'],
    ])
  })
  test('retains self relationships and external schema placeholders', async () => {
    const self = { ...relationship('a', 'b'), target_table_name: 'child' }
    const external = {
      ...relationship('b', 'id'),
      id: 51,
      target_table_schema: 'publishing',
      target_table_name: 'publishers',
    }
    const graph = await getGraphDataFromTables('f025', undefined, [
      table(1, 'child', ['a', 'b'], [self, external]),
    ])
    expect(graph.edges).toHaveLength(2)
    expect(graph.edges[0].source).toBe(graph.edges[0].target)
    expect(graph.nodes.find((n) => n.data.isForeign)?.data.schema).toBe('publishing')
  })
})
