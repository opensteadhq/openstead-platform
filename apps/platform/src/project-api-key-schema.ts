import { z } from 'zod'
export const projectKeySchema = z.object({
  id: z.string().uuid(),
  type: z.enum(['publishable', 'secret']),
  name: z.string(),
  description: z.string().nullable(),
  value: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
})
export type ProjectKey = z.infer<typeof projectKeySchema>
