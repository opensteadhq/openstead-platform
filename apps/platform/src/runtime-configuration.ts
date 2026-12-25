import { z } from 'zod'
import { readProductionNetwork } from './production-network.ts'

export function readRuntimeConfiguration(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
) {
  const network = readProductionNetwork(env)
  const runtimeConfiguration = z
    .object({
      OPENSTEAD_PROJECT_PROVISIONER: z.enum(['disabled', 'docker', 'host']).default('disabled'),
      OPENSTEAD_DOCKER_CONTEXT: z
        .string()
        .regex(/^[a-zA-Z0-9_-]+$/)
        .default('default'),
      OPENSTEAD_POSTGRES_IMAGE: z
        .string()
        .regex(/^[a-zA-Z0-9._/@:-]+$/)
        .default('openstead/project-postgres:17-integrations'),
      OPENSTEAD_PROJECT_CAPACITY: z.coerce.number().int().min(1).max(20).default(2),
      OPENSTEAD_AUTH_IMAGE: z
        .string()
        .regex(/^[a-zA-Z0-9._/@:-]+$/)
        .default('supabase/gotrue:v2.200.0'),
    })
    .parse(env)
  if (
    env.NODE_ENV === 'production' &&
    runtimeConfiguration.OPENSTEAD_PROJECT_PROVISIONER === 'docker'
  )
    throw Error('The development Docker provisioner cannot be used in production.')
  if (runtimeConfiguration.OPENSTEAD_PROJECT_PROVISIONER === 'host') {
    if (
      env.NODE_ENV !== 'production' ||
      platform !== 'linux' ||
      network.OPENSTEAD_SERVICE_ROLE !== 'runtime' ||
      runtimeConfiguration.OPENSTEAD_DOCKER_CONTEXT !== 'default'
    )
      throw Error(
        'Host provisioning requires a dedicated production Linux runtime with a local Docker engine.'
      )
    if (
      network.OPENSTEAD_RUNTIME_REGION === 'local' ||
      network.OPENSTEAD_RUNTIME_REGION_NAME.includes('development')
    )
      throw Error('Configure the actual runtime region and its display name.')
    for (const image of [
      runtimeConfiguration.OPENSTEAD_POSTGRES_IMAGE,
      runtimeConfiguration.OPENSTEAD_AUTH_IMAGE,
    ]) {
      if (!/^ghcr\.io\/opensteadhq\/[a-z0-9-]+@sha256:[a-f0-9]{64}$/.test(image))
        throw Error(
          'Production database and Auth images require immutable Openstead registry digests.'
        )
    }
    for (const name of [
      'OPENSTEAD_EDGE_DIR',
      'OPENSTEAD_AUTH_LOG_DIR',
      'OPENSTEAD_EDGE_LOG_DIR',
      'OPENSTEAD_SERVICE_LOG_DIR',
      'OPENSTEAD_ETL_USAGE_DIR',
      'OPENSTEAD_BACKUP_DIR',
    ]) {
      if (!env[name]?.startsWith('/')) throw Error(`Configure an absolute persistent ${name}.`)
    }
  }
  if (
    network.OPENSTEAD_SERVICE_ROLE === 'control' &&
    runtimeConfiguration.OPENSTEAD_PROJECT_PROVISIONER !== 'disabled'
  )
    throw Error('The control service must not run a local project provisioner.')
  // The host adapter reuses the container lifecycle on the machine that owns its ports and volumes.
  return {
    ...runtimeConfiguration,
    OPENSTEAD_PROJECT_PROVISIONER:
      runtimeConfiguration.OPENSTEAD_PROJECT_PROVISIONER === 'host'
        ? ('docker' as const)
        : runtimeConfiguration.OPENSTEAD_PROJECT_PROVISIONER,
  }
}
