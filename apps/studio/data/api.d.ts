import type { OAuthDatabaseAccessReadiness } from './oauth-apps/oauth-apps-database-access-readiness-query'
import type { OAuthCompatiblePaths } from './oauth/api-types'
import type {
  Application,
  DeployImport,
} from '@/components/interfaces/Organization/Deploy/DeployTypes'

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
type GitHubAuthorizationPath = '/platform/integrations/github/authorization'
type GitHubAuthorizationPost = BasePaths[GitHubAuthorizationPath]['post']
export type paths = Omit<
  BasePaths,
  ComputePath | SetupPath | DatabasesPath | '/platform/integrations/github/authorization'
> & {
  [Path in EdgeLogsPath]: {
    post: EdgeLogsOperation
    get?: never
    put?: never
    patch?: never
    delete?: never
    options?: never
    head?: never
    trace?: never
  }
} & {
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
  '/platform/organizations/{slug}/deploy/applications': {
    get: {
      parameters: { path: { slug: string } }
      responses: {
        200: {
          content: {
            'application/json': {
              applications: Application[]
              plan: string
              application_limit: number
              execution_enabled: boolean
            }
          }
        }
        default: { content: { 'application/json': unknown } }
      }
    }
    post: {
      parameters: { path: { slug: string } }
      requestBody: { content: { 'application/json': DeployImport } }
      responses: {
        201: { content: { 'application/json': { applications: Application[] } } }
        default: { content: { 'application/json': unknown } }
      }
    }
  }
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
  '/platform/projects/{ref}/functions/stats': LocalGet<
    {
      result: { function_id: string; requests_count: number; server_err_count: number }[]
      error: null
    },
    { ref: string },
    { function_ids: string }
  >
  '/v2/projects/{ref}/compute/{name}/logs': LocalGet<
    { result: Record<string, unknown>[]; error: null },
    { ref: string; name: string },
    { stream: 'requests' | 'output' | 'builds'; start: string; end: string; message?: string }
  >
  '/platform/integrations/github/capabilities': LocalGet<
    { production_sync: boolean; preview_branches: boolean },
    Record<string, never>
  >
  '/platform/integrations/github/configuration': LocalGet<
    { state: string; authorize_url: string; install_url: string },
    Record<string, never>
  >
  '/platform/integrations/github/authorization': Omit<
    BasePaths[GitHubAuthorizationPath],
    'post'
  > & {
    post: Omit<GitHubAuthorizationPost, 'requestBody'> & {
      requestBody: { content: { 'application/json': { code: string; state: string } } }
    }
  }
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

type EdgeLogsPath =
  | '/platform/projects/{ref}/functions/logs'
  | '/platform/projects/{ref}/runtime/logs'
type EdgeLogsOperation = {
  parameters: { path: { ref: string } }
  requestBody: {
    content: {
      'application/json': {
        function_id?: string
        start: string
        end: string
        kind: 'list' | 'facets' | 'inspect' | 'stats' | 'chart'
        limit: number
        id?: string
        before?: { timestamp: number; id: string }
        filters: {
          column:
            | 'level'
            | 'log_type'
            | 'method'
            | 'status'
            | 'pathname'
            | 'event_message'
            | 'pipeline_id'
          operator: 'eq' | 'in' | 'neq' | 'ilike' | 'not.ilike'
          value: string
        }[]
      }
    }
  }
  responses: {
    200: { content: { 'application/json': { result: Record<string, unknown>[]; error: null } } }
    default: { content: { 'application/json': unknown } }
  }
}
