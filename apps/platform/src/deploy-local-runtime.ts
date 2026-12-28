import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

const execute = promisify(execFile)
const settings = z
  .object({
    OPENSTEAD_DEPLOY_RAILPACK: z.string().min(1),
    OPENSTEAD_DEPLOY_K3D: z.string().min(1),
    OPENSTEAD_DEPLOY_KUBECONFIG: z.string().min(1),
  })
  .parse(process.env)

export async function deployCommand(command: string, args: string[], env?: NodeJS.ProcessEnv) {
  return execute(command, args, { timeout: 10 * 60 * 1000, maxBuffer: 8 * 1024 * 1024, env })
}

const kube = (args: string[]) =>
  deployCommand('kubectl', ['--kubeconfig', settings.OPENSTEAD_DEPLOY_KUBECONFIG, ...args])

export async function buildAndReleaseLocal(
  source: string,
  releaseId: string,
  appId: string,
  build: string,
  start: string,
  dockerfile: boolean
) {
  const safeId = z.string().uuid()
  const release = safeId.parse(releaseId).replaceAll('-', '')
  const application = safeId.parse(appId).replaceAll('-', '')
  const namespace = 'deploy-' + application
  const name = 'release-' + release.slice(0, 20)
  const image = 'openstead-deploy:' + release
  const context = await kube(['config', 'current-context'])
  if (context.stdout.trim() !== 'k3d-openstead-deploy')
    throw Error('Use the dedicated local Deploy cluster.')
  await kube(['get', 'runtimeclass', 'gvisor'])
  const work = await mkdtemp(join(tmpdir(), 'openstead-deploy-plan-'))
  const plan = join(work, 'plan.json')
  const args = [
    'buildx',
    'build',
    '--builder',
    'openstead-deploy-builder',
    '--load',
    '--tag',
    image,
  ]
  if (!dockerfile) {
    await deployCommand(settings.OPENSTEAD_DEPLOY_RAILPACK, [
      'prepare',
      '--plan-out',
      plan,
      '--info-out',
      join(work, 'info.json'),
      '--error-missing-start',
      ...(build ? ['--build-cmd', build] : []),
      ...(start ? ['--start-cmd', start] : []),
      source,
    ])
    args.push(
      '--build-arg',
      'BUILDKIT_SYNTAX=ghcr.io/railwayapp/railpack-frontend:v0.46.2',
      '--build-arg',
      'cache-key=' + application,
      '-f',
      plan
    )
  }
  await deployCommand('docker', [...args, source])
  await deployCommand(settings.OPENSTEAD_DEPLOY_K3D, [
    'image',
    'import',
    image,
    '-c',
    'openstead-deploy',
  ])
  const resources = {
    apiVersion: 'v1',
    kind: 'List',
    items: [
      { apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace } },
      {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: { name, namespace },
        spec: {
          replicas: 1,
          selector: { matchLabels: { release } },
          template: {
            metadata: { labels: { release } },
            spec: {
              runtimeClassName: 'gvisor',
              automountServiceAccountToken: false,
              containers: [
                {
                  name: 'application',
                  image,
                  imagePullPolicy: 'Never',
                  env: [{ name: 'PORT', value: '8080' }],
                  ports: [{ containerPort: 8080 }],
                  resources: {
                    requests: { cpu: '100m', memory: '128Mi' },
                    limits: { cpu: '1', memory: '512Mi' },
                  },
                  securityContext: {
                    allowPrivilegeEscalation: false,
                    capabilities: { drop: ['ALL'] },
                    seccompProfile: { type: 'RuntimeDefault' },
                  },
                  readinessProbe: {
                    httpGet: { path: '/', port: 8080 },
                    periodSeconds: 3,
                    failureThreshold: 20,
                  },
                },
              ],
            },
          },
        },
      },
    ],
  }
  const stage = join(work, 'stage.json')
  await writeFile(stage, JSON.stringify(resources))
  await kube(['apply', '-f', stage])
  await kube(['-n', namespace, 'rollout', 'status', 'deployment/' + name, '--timeout=180s'])
  const service = join(work, 'service.json')
  await writeFile(
    service,
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name: 'application', namespace },
      spec: { selector: { release }, ports: [{ port: 8080, targetPort: 8080 }] },
    })
  )
  await kube(['apply', '-f', service])
  return { namespace, image, host: 'app-' + application + '.localhost' }
}

export async function fetchLocalSource(repository: string, sha: string, token: string) {
  const name = z
    .string()
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
    .parse(repository)
  z.string()
    .regex(/^[a-f0-9]{40}$/)
    .parse(sha)
  const work = await mkdtemp(join(tmpdir(), 'openstead-deploy-source-'))
  const repo = join(work, 'repository')
  const source = join(work, 'source')
  await mkdir(source)
  await deployCommand('git', ['init', repo])
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0:
      'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64'),
  }
  await deployCommand(
    'git',
    ['-C', repo, 'fetch', '--depth=1', '--no-tags', 'https://github.com/' + name + '.git', sha],
    env
  )
  const actual = await deployCommand('git', ['-C', repo, 'rev-parse', 'FETCH_HEAD'])
  if (actual.stdout.trim() !== sha) throw Error('Fetched commit does not match release.')
  const archive = join(work, 'source.tar')
  await deployCommand('git', ['-C', repo, 'archive', '--format=tar', '--output=' + archive, sha])
  await deployCommand('tar', ['-xf', archive, '-C', source])
  return source
}
