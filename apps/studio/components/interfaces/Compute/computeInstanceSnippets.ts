import { computeInstanceUrl, LISTENING_PORT, RUNTIMES } from './Compute.constants'
import type { ComputeInstanceAccess } from './Compute.types'
export interface ComputeInstanceSnippetInput {
  name: string
  endpoint: string | undefined
  protocol?: string
  runtime: string | undefined
  size: string
  access: ComputeInstanceAccess
  instances: number
}
export interface ComputeInstanceSnippets {
  aiPrompt: string
  configToml: string
  cli: string
  curl: string
  javascript: string
  python: string
}
const safeName = (name: string) =>
  /^[a-z][a-z0-9-]{0,62}$/.test(name.trim()) ? name.trim() : 'my-instance'
const CLI = 'node apps/platform/scripts/compute.ts'
export function buildComputeInstanceSnippets(
  input: ComputeInstanceSnippetInput
): ComputeInstanceSnippets {
  const name = safeName(input.name),
    runtime = input.runtime ?? 'node',
    cliSize = input.size.split('-')[0]
  const url =
    computeInstanceUrl({ endpoint: input.endpoint, protocol: input.protocol, name }) ??
    '[YOUR INSTANCE URL]'
  const cli = [
    `# From the repository root, set OPENSTEAD_PROJECT_REF and OPENSTEAD_ACCESS_TOKEN.`,
    `${CLI} new ${name} --runtime ${runtime} --size ${cliSize} --exposure ${input.access} --instances ${input.instances}`,
    `${CLI} push ${name}`,
  ].join('\n')
  const configToml = JSON.stringify(
    {
      runtime,
      size: input.size,
      exposure: input.access,
      instances: input.instances,
      secrets_scope: 'all',
    },
    null,
    2
  )
  const runtimeMeta = RUNTIMES[runtime] ?? RUNTIMES.node
  const source =
    runtime === 'dockerfile'
      ? 'a Dockerfile'
      : `a ${runtimeMeta.label} entrypoint (${runtime === 'deno' ? 'main.ts' : 'index.js'})`
  const behavior =
    input.access === 'public'
      ? `serves HTTP on port ${LISTENING_PORT} and responds with "Hello, world!". Public instances do not verify API keys, so add application authentication where needed.`
      : 'runs a background worker that remains active. Private instances have no published inbound endpoint.'
  const aiPrompt = [
    `Create an Openstead Compute instance named "${name}" with ${source} that ${behavior}`,
    `Run these commands from the repository root:`,
    cli,
    `Edit openstead/compute/${name}/instance.json to change its configuration:`,
    configToml,
    `Use bundled dependencies for Node.js and vendored dependencies for Dockerfile builds. Set OPENSTEAD_API_URL when the API uses a different address.`,
  ].join('\n\n')
  const curl = `curl --request POST '${url}' \\\n  --header 'Content-Type: application/json' \\\n  --data '{"name":"world"}'`
  const javascript = `const res = await fetch('${url}', {\n  method: 'POST',\n  headers: { 'Content-Type': 'application/json' },\n  body: JSON.stringify({ name: 'world' }),\n})\nconst data = await res.json()`
  const python = `import requests\n\nres = requests.post(\n    "${url}",\n    json={"name": "world"},\n)\nprint(res.json())`
  return { aiPrompt, configToml, cli, curl, javascript, python }
}
export interface ComputeInstanceCliCommand {
  comment: string
  command: string
}
export const computeLogsCommand = (name: string, kind?: 'app' | 'requests' | 'builds') =>
  `${CLI} logs ${safeName(name)}${kind ? ` --kind ${kind}` : ''}`
export function buildComputeInstanceCliCommands(name: string): ComputeInstanceCliCommand[] {
  const slug = safeName(name)
  return [
    { comment: 'Deploy a new version', command: `${CLI} push ${slug}` },
    { comment: 'View logs', command: computeLogsCommand(slug) },
    { comment: 'Delete the instance', command: `${CLI} delete ${slug}` },
  ]
}
