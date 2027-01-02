import { spawn } from 'node:child_process'
import { hostname } from 'node:os'
import { createDecipheriv, createECDH, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'

export const hostedApi = 'https://api.openstead.io'
const dashboard = 'https://app.openstead.io'
const credentialsDirectory = join(homedir(), '.openstead')
const credentialsFile = join(credentialsDirectory, 'cli-token')

function validatePrivateFile(info: { mode: number; uid: number }) {
  if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
    throw Error('Openstead CLI credentials must be accessible only to your user.')
}

export async function accessToken(origin: string) {
  if (process.env.OPENSTEAD_ACCESS_TOKEN) return process.env.OPENSTEAD_ACCESS_TOKEN
  if (origin !== hostedApi) throw Error('Set OPENSTEAD_ACCESS_TOKEN for this API origin.')

  try {
    const file = await open(credentialsFile, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const info = await file.stat()
      validatePrivateFile(info)
      if (!info.isFile() || info.size > 1024) throw Error('Invalid Openstead CLI credentials.')
      const token = (await file.readFile('utf8')).trim()
      if (/^openstead_cli_[a-zA-Z0-9_-]+$/.test(token)) return token
    } finally {
      await file.close()
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  throw Error('Run openstead login or set OPENSTEAD_ACCESS_TOKEN.')
}

export async function login(openBrowser = true) {
  if (process.env.OPENSTEAD_ACCESS_TOKEN)
    throw Error('Unset OPENSTEAD_ACCESS_TOKEN to use an organization binding.')
  if (!process.stdin.isTTY)
    throw Error('Run openstead login in an interactive terminal or set OPENSTEAD_ACCESS_TOKEN.')

  const sessionId = randomUUID()
  const key = createECDH('prime256v1')
  const url = new URL('/cli/login', dashboard)
  url.search = new URLSearchParams({
    session_id: sessionId,
    public_key: key.generateKeys('hex', 'uncompressed'),
    token_name: 'Openstead CLI on ' + hostname().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 70),
  }).toString()

  console.log('Match request ' + sessionId.slice(0, 8) + ' in the browser, choose your organization and approve access.')
  console.log('If the browser does not open, visit this link yourself. Do not share it.\n' + url.href)
  if (openBrowser) {
    const [command, ...args] = process.platform === 'darwin' ? ['/usr/bin/open'] :
      process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler'] : ['xdg-open']
    const browser = spawn(command, [...args, url.href], { detached: true, stdio: 'ignore' })
    browser.on('error', () => console.error('Open the link shown above to continue.'))
    browser.unref()
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  let code: string
  try {
    code = (await terminal.question('Verification code: ')).trim().toLowerCase()
  } finally {
    terminal.close()
  }
  if (!/^[0-9a-f]{8}$/.test(code))
    throw Error('Enter the eight-character code from the dashboard. Run openstead login again.')

  const request = new URL('/platform/cli/login/' + sessionId, hostedApi)
  const response = await fetch(request, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device_code: code }), redirect: 'error', signal: AbortSignal.timeout(15000) })
  if (response.status === 403)
    throw Error('The verification code is invalid or expired. Run openstead login again.')
  if (!response.ok) throw Error('Openstead could not complete CLI sign-in. Try again.')

  const result = (await response.json()) as {
    organization?: unknown
    permissions?: unknown
    access_token?: unknown
    nonce?: unknown
    public_key?: unknown
  } | null
  if (
    typeof result?.organization !== 'string' ||
    !/^[a-zA-Z0-9_-]+$/.test(result.organization) ||
    !Array.isArray(result.permissions) ||
    !result.permissions.every(p => typeof p === 'string' && /^[a-z_]+$/.test(p)) ||
    typeof result.access_token !== 'string' ||
    !/^(?:[a-f0-9]{2}){17,512}$/i.test(result.access_token) ||
    typeof result.nonce !== 'string' ||
    !/^[a-f0-9]{24}$/i.test(result.nonce) ||
    typeof result.public_key !== 'string' ||
    !/^04[a-f0-9]{128}$/i.test(result.public_key)
  )
    throw Error('Openstead returned an invalid sign-in response.')

  const encrypted = Buffer.from(result.access_token, 'hex')
  const secret = key.computeSecret(Buffer.from(result.public_key, 'hex'))
  const decipher = createDecipheriv('aes-256-gcm', secret, Buffer.from(result.nonce, 'hex'))
  decipher.setAuthTag(encrypted.subarray(-16))
  const token = Buffer.concat([
    decipher.update(encrypted.subarray(0, -16)),
    decipher.final(),
  ]).toString('utf8')
  if (!/^openstead_cli_[a-zA-Z0-9_-]+$/.test(token))
    throw Error('Openstead returned an invalid CLI token.')

  await mkdir(credentialsDirectory, { mode: 0o700, recursive: true })
  const info = await lstat(credentialsDirectory)
  if (!info.isDirectory()) throw Error('Openstead CLI credentials require a private directory.')
  validatePrivateFile(info)
  const temporaryFile = join(credentialsDirectory, '.cli-token-' + randomUUID())
  await writeFile(temporaryFile, token + '\n', { flag: 'wx', mode: 0o600 })
  try {
    await rename(temporaryFile, credentialsFile)
  } finally {
    await rm(temporaryFile, { force: true })
  }
  console.log('Connected to ' + result.organization + ' for this OS user.\nPermissions: ' + result.permissions.join(', '))
}
