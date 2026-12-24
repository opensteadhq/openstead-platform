import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { getBranchDiff, type BranchDiffGrant } from './branch-diff-query'
import { branchKeys } from './keys'
import { handleError, post } from '@/data/fetchers'
import type { StudioError } from '@/lib/errors/studio-errors'
import type { GrantFor } from '@/lib/grants'
import type { UseCustomMutationOptions } from '@/types'

export type BranchMergeGrant = GrantFor<'post', '/v1/branches/{branch_id_or_ref}/merge'>

export type BranchMergeVariables = {
  grant: BranchMergeGrant
  diffGrant: BranchDiffGrant
  branchProjectRef: string
  baseProjectRef: string
  migration_version?: string
  pgdelta?: boolean
}

export async function mergeBranch({
  branchProjectRef,
  migration_version,
  pgdelta,
  grant,
  diffGrant,
}: BranchMergeVariables) {
  const diffContent = await getBranchDiff({
    branchRef: branchProjectRef,
    pgdelta,
    grant: diffGrant,
  })

  // Openstead applies and records the diff atomically on the main database.
  // Replaying it on the already-modified branch would execute schema changes twice.
  const { data, error } = await post('/v1/branches/{branch_id_or_ref}/merge', {
    params: { path: { branch_id_or_ref: branchProjectRef } },
    body: { migration_version },
    grant,
  })

  if (error) {
    handleError(error)
  }

  return {
    data,
    migrationCreated: Boolean(diffContent?.trim()),
    hadChanges: diffContent && diffContent.trim() !== '',
    workflowRunId: data?.workflow_run_id,
  }
}

type BranchMergeData = Awaited<ReturnType<typeof mergeBranch>>

export const useBranchMergeMutation = ({
  onSuccess,
  onError,
  ...options
}: Omit<
  UseCustomMutationOptions<BranchMergeData, StudioError, BranchMergeVariables>,
  'mutationFn'
> = {}) => {
  const queryClient = useQueryClient()
  return useMutation<BranchMergeData, StudioError, BranchMergeVariables>({
    mutationFn: (vars) => mergeBranch(vars),
    async onSuccess(data, variables, context) {
      const { baseProjectRef } = variables
      await queryClient.invalidateQueries({ queryKey: branchKeys.list(baseProjectRef) })
      await onSuccess?.(data, variables, context)
    },
    async onError(data, variables, context) {
      if (onError === undefined) {
        let errorMessage = data.message || 'Unknown error occurred'

        toast.error(`Failed to merge branch: ${errorMessage}`)
      } else {
        onError(data, variables, context)
      }
    },
    ...options,
  })
}
