import { z } from 'zod'

import type { ProductMenuGroup } from '@/components/ui/ProductMenu/ProductMenu.types'

export const deploySearch = z.object({
  section: z
    .enum([
      'applications',
      'deployments',
      'import',
      'overview',
      'domains',
      'logs',
      'analytics',
      'environment',
      'settings',
    ])
    .optional()
    .catch(undefined),
  application: z.string().optional().catch(undefined),
  sample: z
    .preprocess((value) => (value === 'true' ? true : value), z.boolean().optional())
    .catch(undefined),
})

export type DeploySearch = z.infer<typeof deploySearch>

export function deployHref(base: string, search: DeploySearch) {
  const params = new URLSearchParams()
  if (search.section) params.set('section', search.section)
  if (search.application) params.set('application', search.application)
  if (search.sample) params.set('sample', 'true')
  return params.size ? base + '?' + params.toString() : base
}

export function generateDeployMenu(base: string, search: DeploySearch): ProductMenuGroup[] {
  const item = (name: string, section: NonNullable<DeploySearch['section']>) => ({
    name,
    key: section,
    url: deployHref(base, { ...search, section }),
    items: [],
  })
  if (search.application) {
    return [
      {
        title: 'Manage',
        items: [
          item('Overview', 'overview'),
          item('Deployments', 'deployments'),
          item('Domains', 'domains'),
        ],
      },
      { title: 'Observability', items: [item('Logs', 'logs'), item('Analytics', 'analytics')] },
      {
        title: 'Configuration',
        items: [item('Environment Variables', 'environment'), item('Settings', 'settings')],
      },
    ]
  }
  return [
    {
      title: 'Manage',
      items: [item('Applications', 'applications'), item('Deployments', 'deployments')],
    },
  ]
}
