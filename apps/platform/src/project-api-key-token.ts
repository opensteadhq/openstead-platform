import { SignJWT } from 'jose'
import { sql } from './database.ts'
import { tokenHash } from './security.ts'
export async function runtimeApiKey(ref: string, role: 'anon' | 'service_role', secret: string) {
  const [project] = await sql<
    { created_at: Date }[]
  >`select created_at from openstead.projects where ref=${ref}`
  const issuedAt = Math.floor(new Date(project?.created_at ?? Date.now()).getTime() / 1000)
  return new SignJWT({ role, ref, iss: 'openstead-project' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 10 * 365 * 24 * 60 * 60)
    .sign(new TextEncoder().encode(secret))
}
export async function isLegacyProjectKey(
  ref: string,
  secret: string,
  values: readonly (string | undefined)[]
) {
  const supplied = values.filter((value): value is string => Boolean(value))
  if (!supplied.length) return false
  for (const role of ['anon', 'service_role'] as const) {
    const hash = tokenHash(await runtimeApiKey(ref, role, secret))
    if (supplied.some((value) => tokenHash(value) === hash)) return true
  }
  return false
}
const legacySockets = new Map<string, Set<() => void>>()
export function registerLegacyRealtime(ref: string, close: () => void) {
  let entries = legacySockets.get(ref)
  if (!entries) {
    entries = new Set()
    legacySockets.set(ref, entries)
  }
  entries.add(close)
  return () => {
    entries!.delete(close)
    if (!entries!.size) legacySockets.delete(ref)
  }
}
export function disconnectLegacyRealtime(ref: string) {
  for (const close of legacySockets.get(ref) ?? []) close()
  legacySockets.delete(ref)
}
const keySockets = new Map<string, Set<() => void>>()
export function registerProjectRealtimeKey(ref: string, id: string, close: () => void) {
  const name = ref + ':' + id
  let sockets = keySockets.get(name)
  if (!sockets) {
    sockets = new Set()
    keySockets.set(name, sockets)
  }
  sockets.add(close)
  return () => {
    sockets!.delete(close)
    if (!sockets!.size) keySockets.delete(name)
  }
}
export function disconnectProjectRealtimeKey(ref: string, id: string) {
  const name = ref + ':' + id
  for (const close of keySockets.get(name) ?? []) close()
  keySockets.delete(name)
}
