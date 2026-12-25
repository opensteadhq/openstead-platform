import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'

import { constructHeaders, fetchHandler, handleError } from '@/data/fetchers'
import { API_URL } from '@/lib/constants'
import type { StudioError } from '@/lib/errors/studio-errors'
import type { UseCustomMutationOptions } from '@/types'

export type GenerateAttachmentURLsVariables = {
  filenames: string[]
  bucket?: 'support-attachments' | 'feedback-attachments' | 'dashboard-logs'
}

export async function generateAttachmentURLs({
  bucket,
  filenames,
}: GenerateAttachmentURLsVariables) {
  const headers = await constructHeaders({ 'Content-Type': 'application/json' })

  const body = bucket ? JSON.stringify({ filenames, bucket }) : JSON.stringify({ filenames })

  const response = await fetchHandler(`${API_URL}/support/attachment-urls`, {
    method: 'POST',
    headers,
    body,
  })
  const result = await response.json()
  if (!response.ok) handleError({ ...result, code: response.status })
  return result as string[]
}

export type GenerateAttachmentURLsData = Awaited<ReturnType<typeof generateAttachmentURLs>>

export const useGenerateAttachmentURLsMutation = ({
  onSuccess,
  onError,
  ...options
}: Omit<
  UseCustomMutationOptions<
    GenerateAttachmentURLsData,
    StudioError,
    GenerateAttachmentURLsVariables
  >,
  'mutationFn'
> = {}) => {
  return useMutation<GenerateAttachmentURLsData, StudioError, GenerateAttachmentURLsVariables>({
    mutationFn: (vars) => generateAttachmentURLs(vars),
    async onSuccess(data, variables, context) {
      await onSuccess?.(data, variables, context)
    },
    async onError(data, variables, context) {
      if (onError === undefined) {
        toast.error(`Failed to generate attachment URLS: ${data.message}`)
      } else {
        onError(data, variables, context)
      }
    },
    ...options,
  })
}
