import type { OAuthDatabaseAccessReadiness } from './oauth-apps/oauth-apps-database-access-readiness-query'
import type { OAuthCompatiblePaths } from './oauth/api-types'

// Import resource schemas directly from 'api-types'.
export type * from 'api-types'

// CTRL-2277: Remove this path when the readiness endpoint is in the generated types.
type ReadinessPath =
  '/platform/organizations/{slug}/oauth/authorizations/{id}/projects/{ref}/database-access'

type ReadinessOperation = {
  get: {
    parameters: { path: { slug: string; id: string; ref: string } }
    responses: {
      200: { content: { 'application/json': OAuthDatabaseAccessReadiness } }
      default: { content: { 'application/json': unknown } }
    }
  }
  put?: never
  post?: never
  delete?: never
  options?: never
  head?: never
  patch?: never
  trace?: never
}

type BasePaths = {
  [Path in keyof OAuthCompatiblePaths | ReadinessPath]: Path extends keyof OAuthCompatiblePaths
    ? OAuthCompatiblePaths[Path]
    : ReadinessOperation
}

type ComputePath = '/platform/projects/{ref}/billing/addons'
type ComputePost = BasePaths[ComputePath]['post']
type ComputeBody = NonNullable<ComputePost['requestBody']>['content']['application/json']
type DatabasesPath = '/platform/projects/{ref}/databases'
type DatabasesGet = BasePaths[DatabasesPath]['get']
type DatabaseResponse = DatabasesGet['responses'][200]['content']['application/json'][number]
export type OpensteadDatabase = Omit<DatabaseResponse, 'cloud_provider'> & {
  readonly cloud_provider: DatabaseResponse['cloud_provider'] | 'OPENSTEAD'
  readonly error?: string | null
}
type SetupPath = '/v1/projects/{ref}/read-replicas/setup'
type SetupPost = BasePaths[SetupPath]['post']
type SetupBody = NonNullable<SetupPost['requestBody']>['content']['application/json']
type CapabilitiesPath = '/platform/projects/{ref}/read-replicas/capabilities'
type LagPath = '/platform/projects/{ref}/databases/{identifier}/lag'
type LocalGet<T, P, Q = never> = {
  put?: never
  post?: never
  delete?: never
  options?: never
  head?: never
  patch?: never
  trace?: never
  get: {
    parameters: { path: P; query?: Q }
    responses: {
      200: { content: { 'application/json': T } }
      default: { content: { 'application/json': unknown } }
    }
  }
}
export type paths = Omit<BasePaths, ComputePath | SetupPath | DatabasesPath> & {
  [P in DatabasesPath]: Omit<BasePaths[P], 'get'> & {
    get: Omit<DatabasesGet, 'responses'> & {
      responses: Omit<DatabasesGet['responses'], 200> & {
        200: { content: { 'application/json': OpensteadDatabase[] } }
      }
    }
  }
} & {
  [P in SetupPath]: Omit<BasePaths[P], 'post'> & {
    post: Omit<SetupPost, 'requestBody'> & {
      requestBody: {
        content: {
          'application/json': Omit<SetupBody, 'read_replica_region'> & {
            read_replica_region: SetupBody['read_replica_region'] | 'local'
          }
        }
      }
    }
  }
} & {
  [P in CapabilitiesPath]: LocalGet<
    {
      enabled: boolean
      regions: { id: string; name: string }[]
      max_replicas: number
      monthly_cost: number
      size: string
      disk_size_gb: number | null
    },
    { ref: string }
  >
} & {
  [P in LagPath]: LocalGet<
    { bytes: number; seconds: number | null },
    { ref: string; identifier: string }
  >
} & {
  [P in ComputePath]: Omit<BasePaths[P], 'post'> & {
    post: Omit<ComputePost, 'requestBody'> & {
      requestBody: {
        content: {
          'application/json': Omit<ComputeBody, 'addon_variant'> & {
            addon_variant: ComputeBody['addon_variant'] | 'ci_nano'
          }
        }
      }
    }
  }
} & {
  '/platform/organizations/{slug}/high-availability/eligibility': LocalGet<
    {
      available: boolean
      can_create: boolean
      nodes: number
      failure_domains: number
      monthly_cost: number
      reason: string
      provider: string
    },
    { slug: string }
  >
} & {
  '/platform/projects/{ref}/auth/logs': LocalGet<
    { result: Record<string, unknown>[]; error: null },
    { ref: string },
    {
      id?: string
      before?: string
      kind: 'list' | 'count' | 'chart' | 'responses' | 'errors'
      start: string
      end: string
      filters: string
      limit: number
    }
  >
}
