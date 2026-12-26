import {
  createFileRoute,
  redirect,
  useLocation,
  useNavigate,
  type AnyRouter,
} from '@tanstack/react-router'
import { useEffect } from 'react'
import { LogoLoader } from 'ui'
import { z } from 'zod'

import { withAuth } from '@/hooks/misc/withAuth'
import { IS_PLATFORM } from '@/lib/constants'
import { searchString } from '@/lib/search-params'

const IndexSearchSchema = z.object({
  next: searchString(),
})

export const Route = createFileRoute('/')({
  validateSearch: IndexSearchSchema,
  beforeLoad: ({ location }) => {
    if (!IS_PLATFORM) {
      throw redirect<AnyRouter, string>({
        to: '/project/default',
        search: { ...location.search },
        hash: location.hash,
      })
    }
    return undefined
  },
  component: IndexPage,
})

const AuthenticatedPlatformIndex = withAuth(PlatformIndex)

function IndexPage() {
  return <AuthenticatedPlatformIndex />
}

function PlatformIndex() {
  const navigate = useNavigate()
  const { search, hash } = useLocation()
  const { next } = Route.useSearch()

  useEffect(() => {
    const carried: Record<string, unknown> = { ...search }
    if (next === 'new-project') delete carried.next

    void navigate<AnyRouter, string>({
      to: next === 'new-project' ? '/new/new-project' : '/org',
      search: carried,
      hash,
      replace: true,
    })
  }, [navigate, next, search, hash])

  return <LogoLoader />
}
