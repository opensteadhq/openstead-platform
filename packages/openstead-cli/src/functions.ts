import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { accessToken } from './login.js'

type Project = { projectRef: string; apiUrl: string }
const slugPattern = /^[a-z][a-z0-9_-]{0,62}$/
const secretPattern = /^(?!SUPABASE_|OPENSTEAD_|FUNCTION_|DENO_|SB_|PATH$|HOME$|LD_PRELOAD$|NODE_OPTIONS$)[A-Za-z_][A-Za-z0-9_]{0,127}$/i
const functionDirectory = () => resolve('openstead/functions')

function slug(value: string | undefined) {
  if (!value || !slugPattern.test(value)) throw Error('Provide a valid function name.')
  return value
}

async function request(project: Project, path: string, init: RequestInit = {}) {
  const response = await fetch(`${project.apiUrl}/v1/projects/${project.projectRef}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${await accessToken(project.apiUrl)}`, ...init.headers },
    redirect: 'error',
    signal: AbortSignal.timeout(60000),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { message?: unknown } | null
    throw Error(typeof body?.message === 'string' ? body.message : `Openstead API returned ${response.status}.`)
  }
  return response
}

function validFileName(name: string) {
  return name.length > 0 && name.length <= 255 && !name.includes('\\') &&
    name.split('/').every((part) => part !== '.' && part !== '..' && /^[a-zA-Z0-9_@. -]+$/.test(part))
}

async function sourceFiles(directory: string) {
  const files: { name: string; content: string }[] = []
  async function visit(path: string) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const full = join(path, entry.name)
      if (entry.isDirectory()) await visit(full)
      else if (entry.isFile()) {
        const name = relative(directory, full).split(sep).join('/')
        if (!validFileName(name)) throw Error(`Invalid function path: ${name}`)
        files.push({ name, content: await readFile(full, 'utf8') })
      } else throw Error('Function source cannot contain links or special files.')
      if (files.length > 100) throw Error('A function can contain at most 100 files.')
    }
  }
  await visit(directory)
  if (Buffer.byteLength(JSON.stringify(files)) > 8 * 1024 * 1024)
    throw Error('Function source exceeds the 8 MB deployment limit.')
  return files
}

export async function runFunctionCommand(args: string[], project: () => Promise<Project>) {
  const command = args.slice(0, 2).join(' ')
  if (command === 'functions new' && args.length === 3) {
    const name = slug(args[2])
    const directory = join(functionDirectory(), name)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'index.ts'),
      `export default {
  async fetch(request: Request) {
    const body = await request.json().catch(() => null)
    const name = typeof body?.name === 'string' ? body.name.trim() : ''
    return Response.json({ message: 'Hello ' + (name || 'from Openstead') + '!' })
  },
}
`, { flag: 'wx' })
    console.log(`Created openstead/functions/${name}/index.ts`)
    return true
  }
  if (command === 'functions deploy' && args.length === 3) {
    const name = slug(args[2])
    const files = await sourceFiles(join(functionDirectory(), name))
    if (!files.some((file) => file.name === 'index.ts'))
      throw Error('Add openstead/functions/' + name + '/index.ts before deploying.')
    const form = new FormData()
    form.set('metadata', JSON.stringify({ entrypoint_path: 'index.ts' }))
    for (const file of files) form.append('file', new Blob([file.content]), file.name)
    await request(await project(), `/functions/deploy?slug=${encodeURIComponent(name)}`, {
      method: 'POST', body: form,
    })
    console.log(`Deployed ${name}.`)
    return true
  }
  if (command === 'functions download' && args.length === 3) {
    const name = slug(args[2])
    const response = await request(await project(), `/functions/${name}/body`)
    const form = await response.formData()
    const directory = join(functionDirectory(), name)
    for (const item of form.getAll('file')) {
      if (typeof item === 'string' || !validFileName(item.name)) throw Error('Invalid source in download.')
      const target = resolve(directory, item.name)
      if (!target.startsWith(directory + sep)) throw Error('Invalid source path in download.')
      await mkdir(resolve(target, '..'), { recursive: true })
      await writeFile(target, await item.text(), { flag: 'wx' })
    }
    console.log(`Downloaded ${name} to openstead/functions/${name}.`)
    return true
  }
  if (command === 'functions delete' && args.length === 3) {
    const name = slug(args[2])
    await request(await project(), `/functions/${name}`, { method: 'DELETE' })
    console.log(`Deleted ${name}.`)
    return true
  }
  if (command === 'secrets list' && args.length === 2) {
    const rows = await (await request(await project(), '/secrets')).json() as { name: string }[]
    for (const row of rows) console.log(row.name)
    return true
  }
  if (command === 'secrets set' && args.length > 2) {
    const items = args.slice(2).map((entry) => {
      const position = entry.indexOf('=')
      const name = entry.slice(0, position)
      if (position < 1 || !secretPattern.test(name)) throw Error('Use NAME=VALUE with a valid secret name.')
      return { name, value: entry.slice(position + 1) }
    })
    await request(await project(), '/secrets', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(items),
    })
    console.log(`Set ${items.length} secret(s).`)
    return true
  }
  if (command === 'secrets unset' && args.length > 2) {
    const names = args.slice(2)
    if (names.some((name) => !secretPattern.test(name))) throw Error('Provide valid secret names.')
    await request(await project(), '/secrets', {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(names),
    })
    console.log(`Unset ${names.length} secret(s).`)
    return true
  }
  return false
}
