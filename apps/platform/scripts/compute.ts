import { parseArgs } from 'node:util'
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { z } from 'zod'
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    runtime: { type: 'string', default: 'deno' },
    size: { type: 'string', default: '2gb' },
    exposure: { type: 'string', default: 'private' },
    instances: { type: 'string', default: '1' },
    kind: { type: 'string', default: 'output' },
  },
})
const [action, name] = positionals
const nameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/)
const endpoint = z
  .string()
  .url()
  .parse(process.env.OPENSTEAD_API_URL ?? 'http://localhost:8083')
if (!['http:', 'https:'].includes(new URL(endpoint).protocol))
  throw Error('Use an HTTP API endpoint.')
if (
  new URL(endpoint).protocol !== 'https:' &&
  !['localhost', '127.0.0.1'].includes(new URL(endpoint).hostname)
)
  throw Error('Remote Compute requires HTTPS.')
const directory = name ? join(process.cwd(), 'openstead', 'compute', nameSchema.parse(name)) : ''
if (action === 'new') {
  const runtime = z.enum(['deno', 'node', 'dockerfile']).parse(values.runtime)
  const size = z.enum(['2gb', '4gb']).parse(values.size)
  const spec = {
    runtime,
    size: size === '2gb' ? '2gb-1vcpu' : '4gb-2vcpu',
    exposure: z.enum(['public', 'private']).parse(values.exposure),
    instances: z.coerce.number().int().min(1).max(4).parse(values.instances),
    secrets_scope: 'all',
  }
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'instance.json'), JSON.stringify(spec, null, 2) + '\n', {
    flag: 'wx',
  })
  const source =
    runtime === 'node'
      ? `import http from 'node:http';\nhttp.createServer((req,res)=>{console.log('Compute request');res.setHeader('content-type','application/json');res.end(JSON.stringify({hello:'Openstead'}));}).listen(Number(process.env.PORT??8080),'0.0.0.0');\n`
      : runtime === 'deno'
        ? `Deno.serve(()=>{console.log('Compute request');return Response.json({hello:'Openstead'});});\n`
        : 'FROM node:24-slim\nWORKDIR /app\nCOPY index.js ./index.js\nCMD ["node","index.js"]\n'
  await writeFile(
    join(
      directory,
      runtime === 'deno' ? 'main.ts' : runtime === 'node' ? 'index.js' : 'Dockerfile'
    ),
    source,
    { flag: 'wx' }
  )
  if (runtime === 'dockerfile')
    await writeFile(
      join(directory, 'index.js'),
      `require('node:http').createServer((req,res)=>res.end('Openstead')).listen(8080,'0.0.0.0')\n`,
      { flag: 'wx' }
    )
  console.log('Created ' + relative(process.cwd(), directory))
  process.exit(0)
}
const project = z
    .string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(process.env.OPENSTEAD_PROJECT_REF),
  token = z.string().min(1).parse(process.env.OPENSTEAD_ACCESS_TOKEN)
async function request(path: string, method = 'GET', body?: unknown) {
  const response = await fetch(endpoint + path, {
    method,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(120000),
  })
  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: 'Compute request failed.' }))
    throw Error(error.message)
  }
  return response.status === 204 || (response.status === 202 && method === 'DELETE')
    ? null
    : response.json()
}
const root = `/v2/projects/${project}/compute`
if (action === 'list') {
  console.log(JSON.stringify(await request(root), null, 2))
  process.exit(0)
}
nameSchema.parse(name)
if (action === 'push') {
  const files: { name: string; content: string }[] = []
  async function walk(path: string) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (
        entry.name === '.env' ||
        entry.name.startsWith('.env.') ||
        ['node_modules', '.git', 'instance.json'].includes(entry.name)
      )
        continue
      const target = join(path, entry.name)
      if (entry.isSymbolicLink()) throw Error('Compute source cannot contain symlinks.')
      if (entry.isDirectory()) await walk(target)
      else if (entry.isFile())
        files.push({ name: relative(directory, target), content: await readFile(target, 'utf8') })
    }
  }
  await walk(directory)
  const uploaded = await request(root + '/' + name + '/uploads', 'POST'),
    url = new URL(uploaded.data.attributes.url)
  if (url.origin !== new URL(endpoint).origin) throw Error('Unexpected upload destination.')
  const response = await fetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ files }),
    redirect: 'error',
  })
  if (!response.ok) throw Error('Compute source upload failed.')
  const spec = JSON.parse(await readFile(join(directory, 'instance.json'), 'utf8'))
  console.log(
    JSON.stringify(
      await request(root + '/' + name + '/deploy', 'POST', {
        data: {
          type: 'project_compute_instance',
          attributes: { spec, context_upload_id: uploaded.data.id },
        },
      }),
      null,
      2
    )
  )
} else if (action === 'delete') {
  await request(root + '/' + name, 'DELETE')
  console.log('Deletion queued.')
} else if (action === 'logs') {
  const kind = values.kind === 'app' ? 'output' : values.kind
  z.enum(['requests', 'output', 'builds']).parse(kind)
  console.log(
    JSON.stringify(
      await request(
        root +
          '/' +
          name +
          '/logs?' +
          new URLSearchParams({
            stream: kind,
            start: new Date(Date.now() - 86400000).toISOString(),
            end: new Date().toISOString(),
          })
      ),
      null,
      2
    )
  )
} else if (action === 'get') console.log(JSON.stringify(await request(root + '/' + name), null, 2))
else throw Error('Usage: compute.ts new|push|list|get|delete|logs [name]')
