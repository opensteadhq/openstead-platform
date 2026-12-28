export type Deployment = {
  id: string
  commit: string
  environment: 'Production' | 'Preview'
  status: 'Ready' | 'Failed' | 'Queued' | 'Building' | 'Canceled'
  created: string
  duration: string
}

export type Application = {
  id: string
  name: string
  repository: string
  branch: string
  framework: string
  build: string
  start: string
  region: string
  cpu: string
  memory: string
  domains: string[]
  variables: { name: string; value: string; environment: string }[]
  deployments: Deployment[]
}

export const initialApplications: Application[] = [
  {
    id: 'sample-web',
    name: 'storefront',
    repository: 'example/storefront',
    branch: 'main',
    framework: 'Next.js',
    build: 'npm run build',
    start: 'npm run start',
    region: 'US East (Northern Virginia)',
    cpu: '0.5 vCPU',
    memory: '512 MB',
    domains: ['storefront.example.invalid'],
    variables: [{ name: 'NODE_ENV', value: 'production', environment: 'Production' }],
    deployments: [
      {
        id: 'dep_01',
        commit: 'Update storefront',
        environment: 'Production',
        status: 'Ready',
        created: 'Dec 28, 2026',
        duration: '42s',
      },
      {
        id: 'dep_02',
        commit: 'Add product search',
        environment: 'Preview',
        status: 'Ready',
        created: 'Dec 27, 2026',
        duration: '51s',
      },
      {
        id: 'dep_03',
        commit: 'Update dependencies',
        environment: 'Production',
        status: 'Failed',
        created: 'Dec 26, 2026',
        duration: '18s',
      },
    ],
  },
]

export type DeployImport = {
  name: string
  repository_id: number
  installation_id: number
  branch: string
  framework: string
  build: string
  start: string
}
