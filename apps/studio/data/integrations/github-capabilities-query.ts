import { useQuery } from '@tanstack/react-query'

import { get, handleError } from '@/data/fetchers'
export const useGitHubCapabilitiesQuery = () =>
  useQuery({
    queryKey: ['github-capabilities'],
    queryFn: async ({ signal }) => {
      const { data, error } = await get('/platform/integrations/github/capabilities', {
        params: { path: {} },
        signal,
      })
      if (error) handleError(error)
      if (!data) throw new Error('GitHub capabilities returned an empty response.')
      return data
    },
  })
