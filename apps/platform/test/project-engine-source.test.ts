import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PROJECT_ENGINES, validateEngineImage } from '../src/project-engine-source.ts'
for (const engine of ['realtime', 'edge'] as const) {
  const entry = PROJECT_ENGINES[engine]
  const image = {
    Id: 'sha256:' + '1'.repeat(64),
    Config: {
      Labels: {
        'org.opencontainers.image.source': entry.source,
        'org.opencontainers.image.revision': entry.revision,
      },
    },
  }
  test(`${engine} rejects foreign or stale engine images`, () => {
    assert.equal(validateEngineImage(engine, [image]), image.Id)
    for (const candidate of [
      null,
      [],
      [{}],
      [
        {
          ...image,
          Config: {
            Labels: {
              ...image.Config.Labels,
              'org.opencontainers.image.source': entry.source.replace('opensteadhq', 'supabase'),
            },
          },
        },
      ],
      [
        {
          ...image,
          Config: {
            Labels: { ...image.Config.Labels, 'org.opencontainers.image.revision': '0'.repeat(40) },
          },
        },
      ],
    ])
      assert.throws(() => validateEngineImage(engine, candidate))
  })
}
