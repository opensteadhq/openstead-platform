import type { ProjectUpgradeEligibilityResponse_Output } from './types/api-v1'

export type OpensteadUpgradeCheck = {
  readonly type: 'openstead_upgrade_check'
  readonly title: string
  readonly message: string
}
export type OpensteadUpgradeEligibility = Omit<
  ProjectUpgradeEligibilityResponse_Output,
  'target_upgrade_versions' | 'validation_errors'
> & {
  readonly target_upgrade_versions: ReadonlyArray<{
    readonly postgres_version: string
    readonly release_channel: ProjectUpgradeEligibilityResponse_Output['current_app_version_release_channel']
    readonly app_version: string
  }>
  readonly validation_errors: ReadonlyArray<
    ProjectUpgradeEligibilityResponse_Output['validation_errors'][number] | OpensteadUpgradeCheck
  >
}

import type { paths as UpstreamPaths } from './types/api-v1'
type EligibilityPath = UpstreamPaths['/v1/projects/{ref}/upgrade/eligibility']
type EligibilityGet = EligibilityPath['get']
type EligibilitySuccess = EligibilityGet['responses'][200]
export interface OpensteadPaths {
  '/v1/projects/{ref}/upgrade/eligibility': Omit<EligibilityPath, 'get'> & {
    readonly get: Omit<EligibilityGet, 'responses'> & {
      readonly responses: Omit<EligibilityGet['responses'], 200> & {
        readonly 200: Omit<EligibilitySuccess, 'content'> & {
          readonly content: { readonly 'application/json': OpensteadUpgradeEligibility }
        }
      }
    }
  }
}

type BackupsPath = import('./types/platform').paths['/platform/database/{ref}/backups']
export interface OpensteadPaths {
  '/platform/database/{ref}/backups': Omit<BackupsPath, 'post'> & {
    readonly post: {
      readonly parameters: { readonly path: { readonly ref: string } }
      readonly responses: {
        readonly 202: { readonly content: { readonly 'application/json': { readonly id: number } } }
      }
    }
  }
}

export type OpensteadPitrStatus = {
  readonly state: string
  readonly retention_days: number
  readonly error: string | null
  readonly enabled: boolean
  readonly earliest?: number
  readonly latest?: number
}
export interface OpensteadPaths {
  '/platform/database/{ref}/backups/pitr/status': Omit<BackupsPath, 'get' | 'post'> & {
    readonly post?: never
    readonly get: {
      readonly parameters: { readonly path: { readonly ref: string } }
      readonly responses: {
        readonly 200: { readonly content: { readonly 'application/json': OpensteadPitrStatus } }
      }
    }
  }
  '/platform/database/{ref}/backups/pitr/config': Omit<BackupsPath, 'get' | 'post'> & {
    readonly get?: never
    readonly post: {
      readonly parameters: { readonly path: { readonly ref: string } }
      readonly requestBody: {
        readonly content: {
          readonly 'application/json': {
            readonly enabled: boolean
            readonly retention_days: 7 | 14 | 28
          }
        }
      }
      readonly responses: {
        readonly 202: {
          readonly content: { readonly 'application/json': { readonly accepted: boolean } }
        }
      }
    }
  }
}
