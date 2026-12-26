import { createHash } from 'node:crypto'
import { mkdir, writeFile, rm, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { projectServiceProviders } from './project-service-providers.ts'

export const SERVICE_EGRESS_IMAGE =
  'haproxy@sha256:b0277d2d1dd31051fc74fe5f81b3ed1c9df10046b43a5ec3cf7eb3ce1e7a7d62'
const root = () => process.env.OPENSTEAD_SERVICE_EGRESS_DIR ?? '/var/lib/openstead/service-egress'

export function serviceEgressConfig(apiHost: string, r2Host?: string, smtpHost?: string) {
  for (const host of [apiHost, r2Host, smtpHost].filter(Boolean))
    z.string()
      .regex(/^[a-z0-9.-]+$/)
      .parse(host)
  return `global
  maxconn 128
  nbthread 1
defaults
  mode tcp
  timeout connect 5s
  timeout client 120s
  timeout server 120s
resolvers public_dns
  nameserver primary 1.1.1.1:53
  nameserver secondary 1.0.0.1:53
  accepted_payload_size 8192
  hold valid 30s
frontend approved_tls
  bind :443
  tcp-request inspect-delay 5s
  tcp-request content reject if { req.ssl_hello_type 1 } !{ req.ssl_sni -i ${[apiHost, r2Host].filter(Boolean).join(' ')} }
  tcp-request content accept if { req.ssl_hello_type 1 }
  use_backend templates if { req.ssl_sni -i ${apiHost} }
${r2Host ? `  use_backend objects if { req.ssl_sni -i ${r2Host} }\n` : ''}  default_backend denied
backend denied
  tcp-request content reject
backend templates
  server api ${apiHost}:443 resolvers public_dns resolve-prefer ipv4 init-addr none
${
  r2Host
    ? `backend objects
  server r2 ${r2Host}:443 resolvers public_dns resolve-prefer ipv4 init-addr none
`
    : ''
}${
    smtpHost
      ? `frontend approved_smtp
  bind :587
  default_backend mail
backend mail
  server resend ${smtpHost}:587 resolvers public_dns resolve-prefer ipv4 init-addr none
`
      : ''
  }`
}

let networkReady = false
export async function ensureProjectServiceEgress(ref: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  const providers = projectServiceProviders()
  if (!providers.r2 && !providers.smtp) return
  const { docker } = await import('./project-runtime.ts')
  const { productionNetwork } = await import('./production-network.ts')
  const apiHost = new URL(productionNetwork.OPENSTEAD_PUBLIC_API_URL).hostname
  const r2Host = providers.r2 ? new URL(providers.r2.endpoint).hostname : undefined
  const config = serviceEgressConfig(apiHost, r2Host, providers.smtp?.host)
  const revision = createHash('sha256').update(config).digest('hex')
  const name = `openstead-project-${ref}-service-egress`
  let current = ''
  try {
    current = await docker([
      'inspect',
      '--format',
      '{{index .Config.Labels "openstead.egress-config"}}',
      name,
    ])
  } catch {}
  if (current === revision) {
    await docker(['start', name])
    return
  }
  if (!networkReady) {
    try {
      await docker(['network', 'inspect', 'openstead-service-egress'])
    } catch {
      await docker(['network', 'create', 'openstead-service-egress'])
    }
    networkReady = true
  }
  const dir = join(root(), ref)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'haproxy.cfg')
  await writeFile(file, config, { mode: 0o644 })
  await chmod(file, 0o644)
  await docker([
    'run',
    '--rm',
    '--network',
    'none',
    '--user',
    '99:99',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '-v',
    `${file}:/usr/local/etc/haproxy/haproxy.cfg:ro`,
    SERVICE_EGRESS_IMAGE,
    'haproxy',
    '-c',
    '-f',
    '/usr/local/etc/haproxy/haproxy.cfg',
  ])
  if (current) await docker(['rm', '--force', name])
  await docker([
    'create',
    '--name',
    name,
    '--label',
    `openstead.project=${ref}`,
    '--label',
    `openstead.egress-config=${revision}`,
    '--network',
    'name=openstead-service-egress,gw-priority=1',
    '--restart',
    'unless-stopped',
    '--memory',
    '64m',
    '--cpus',
    '0.15',
    '--pids-limit',
    '64',
    '--user',
    '99:99',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--sysctl',
    'net.ipv4.ip_unprivileged_port_start=0',
    '--log-opt',
    'max-size=10m',
    '--log-opt',
    'max-file=3',
    '-v',
    `${file}:/usr/local/etc/haproxy/haproxy.cfg:ro`,
    SERVICE_EGRESS_IMAGE,
  ])
  await docker([
    'network',
    'connect',
    ...[apiHost, r2Host, providers.smtp?.host]
      .filter((v): v is string => Boolean(v))
      .flatMap((host) => ['--alias', host]),
    `openstead-project-${ref}`,
    name,
  ])
  await docker(['start', name])
}

export async function removeProjectServiceEgress(ref: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  await rm(join(root(), ref), { recursive: true, force: true })
}
