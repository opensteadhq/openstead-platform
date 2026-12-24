import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  STORAGE_REVISION,
  STORAGE_SOURCE,
  validateStorageImage,
} from '../src/project-storage-source.ts'
const image = {
  Id: 'sha256:' + '1'.repeat(64),
  Config: {
    Labels: {
      'org.opencontainers.image.source': STORAGE_SOURCE,
      'org.opencontainers.image.revision': STORAGE_REVISION,
    },
  },
}
test('Storage starts the exact inspected Openstead image ID', () =>
  assert.equal(validateStorageImage([image]), image.Id))
test('Storage refuses upstream, unpinned and stale images', () => {
  for (const value of [
    null,
    [],
    [{}],
    [
      {
        ...image,
        Config: {
          Labels: {
            ...image.Config.Labels,
            'org.opencontainers.image.source': 'https://github.com/supabase/storage',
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
    assert.throws(() => validateStorageImage(value), /pinned Openstead fork/)
})
