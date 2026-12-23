import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { databaseKeys } from './keys'
import { handleError, post } from '@/data/fetchers'

export const useBackupCreateMutation = () => {
  const client = useQueryClient()
  return useMutation({
    mutationFn: async ({ projectRef }: { projectRef: string }) => {
      const { data, error } = await post('/platform/database/{ref}/backups', {
        params: { path: { ref: projectRef } },
      })
      if (error) handleError(error)
      return data
    },
    onSuccess: async (_data, { projectRef }) => {
      toast.success('Creating backup')
      await client.invalidateQueries({ queryKey: databaseKeys.backups(projectRef) })
    },
    onError: (error) => toast.error(`Failed to create backup: ${error.message}`),
  })
}
