import { describe, expect, it, vi } from 'vitest'

vi.mock('~/lib/posts', () => ({
  getAllPostSlugs: () => [{ params: { slug: 'delightai' } }],
  getPostdata: vi.fn(),
  getSortedPosts: vi.fn(),
}))

import { getStaticPaths, getStaticProps } from '../pages/customers/[slug]'
import { getPostdata } from '~/lib/posts'

describe('customer story static paths', () => {
  it.each(['delightai.md', 'missing-customer'])(
    'returns a 404 for the unbuilt slug %s',
    async (slug) => {
      expect(await getStaticPaths()).toEqual({
        paths: [{ params: { slug: 'delightai' } }],
        fallback: 'blocking',
      })
      expect(await getStaticProps({ params: { slug } })).toEqual({ notFound: true })
      expect(getPostdata).not.toHaveBeenCalled()
    }
  )
})
