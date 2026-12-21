import { z } from 'zod'
export const COMPUTE_SIZES = {
  nano: { memory: 512 * 1024 * 1024, cpus: 0.5 },
  micro: { memory: 1024 * 1024 * 1024, cpus: 1 },
} as const
export type ComputeSize = keyof typeof COMPUTE_SIZES
export const sizeSchema = z.enum(['nano', 'micro'])
