import { queryOptions, useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { databaseKeys } from './keys'
import { get, post, handleError } from '@/data/fetchers'
import { projectKeys } from '@/data/projects/keys'
import { subscriptionKeys } from '@/data/subscriptions/keys'
import { IS_PLATFORM } from '@/lib/constants'
import type { StudioError } from '@/lib/errors/studio-errors'
async function getPitr(projectRef: string, signal?: AbortSignal) {
  const { data, error } = await get('/platform/database/{ref}/backups/pitr/status', {
    params: { path: { ref: projectRef } },
    signal,
  })
  if (error) handleError(error)
  return data
}
export const pitrOptions = ({ projectRef }: { projectRef?: string }) =>
  queryOptions<Awaited<ReturnType<typeof getPitr>>, StudioError>({
    queryKey: databaseKeys.pitrConfig(projectRef),
    queryFn: ({ signal }) => {
      if (!projectRef) throw Error('Project ref is required')
      return getPitr(projectRef, signal)
    },
    enabled:
      IS_PLATFORM && !!projectRef && process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true',
    refetchInterval: (q) => (q.state.error ? false : 5000),
  })
export const usePitrQuery = (vars: { projectRef?: string }) => useQuery(pitrOptions(vars))
export const usePitrConfigMutation = ({ onSuccess }: { onSuccess?: () => void } = {}) => {
  const client = useQueryClient()
  return useMutation({
    mutationFn: async (vars: {
      projectRef: string
      enabled: boolean
      retention_days: 7 | 14 | 28
      monthlyCents?: number
    }) => {
      const { data, error } = await post('/platform/database/{ref}/backups/pitr/config', {
        headers: vars.monthlyCents
          ? { 'X-Openstead-Monthly-Cents': String(vars.monthlyCents) }
          : undefined,
        params: { path: { ref: vars.projectRef } },
        body: { enabled: vars.enabled, retention_days: vars.retention_days },
      })
      if (error) handleError(error)
      return data
    },
    onSuccess: async (_data, vars) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: databaseKeys.pitrConfig(vars.projectRef) }),
        client.invalidateQueries({ queryKey: databaseKeys.backups(vars.projectRef) }),
        client.invalidateQueries({ queryKey: subscriptionKeys.addons(vars.projectRef) }),
        client.invalidateQueries({ queryKey: projectKeys.detail(vars.projectRef) }),
      ])
      toast.success('Recovery configuration accepted')
      onSuccess?.()
    },
    onError: (error: Error) => toast.error(error.message),
  })
}
