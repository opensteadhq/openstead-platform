import { legacyProjectBaseUrl } from './production-network.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { checkServerIdentity } from 'node:tls'
import { randomUUID } from 'node:crypto'
import { createLocalJWKSet, decodeJwt, jwtVerify, SignJWT, type JSONWebKeySet } from 'jose'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'

export const projectThirdPartyAuth = new Hono<Env>()
const publicKey = z
  .object({ kty: z.enum(['RSA', 'EC', 'OKP']), kid: z.string().optional() })
  .passthrough()
const jwks = z.object({
  keys: z
    .array(
      publicKey.refine(
        (key) => !['d', 'p', 'q', 'dp', 'dq', 'qi', 'k'].some((field) => field in key),
        'Only public keys are allowed.'
      )
    )
    .min(1)
    .max(20),
})
async function publicJson(input: string): Promise<unknown> {
  const url = new URL(input)
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443'))
    throw Error('Use an HTTPS URL on port 443.')
  const addresses = await lookup(url.hostname, { all: true, family: 4 })
  if (
    !addresses.length ||
    addresses.some(({ address }) => {
      const [a, b] = address.split('.').map(Number)
      return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        a >= 224 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 198 && [18, 19].includes(b))
      )
    })
  )
    throw Error('Use a publicly reachable HTTPS identity provider.')
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: addresses[0].address,
        port: 443,
        servername: url.hostname,
        checkServerIdentity: (_name, cert) => checkServerIdentity(url.hostname, cert),
        path: url.pathname + url.search,
        headers: { Host: url.host, Accept: 'application/json' },
        timeout: 5000,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          reject(Error('The identity provider returned an unsuccessful response.'))
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 65536) req.destroy(Error('The identity provider response is too large.'))
          else chunks.push(chunk)
        })
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch {
            reject(Error('The identity provider did not return JSON.'))
          }
        })
        res.on('error', reject)
      }
    )
    req.on('timeout', () => req.destroy(Error('The identity provider did not respond in time.')))
    req.on('error', reject)
    req.end()
  })
}
async function access(c: Parameters<typeof authenticate>[0], write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  return p
}
const root = '/v1/projects/:ref/config/auth/third-party-auth'
projectThirdPartyAuth.get(root, authenticate, async (c) => {
  const p = await access(c)
  return c.json(
    await sql`select id,type,oidc_issuer_url,jwks_url,custom_jwks,resolved_jwks,inserted_at,updated_at,resolved_at from openstead.project_third_party_auth where project_ref=${p.ref} order by inserted_at`
  )
})
projectThirdPartyAuth.post(root, authenticate, async (c) => {
  const p = await access(c, true)
  const body = z
    .object({
      oidc_issuer_url: z.string().url().optional(),
      jwks_url: z.string().url().optional(),
      custom_jwks: jwks.optional(),
    })
    .strict()
    .parse(await c.req.json())
  let resolved = body.custom_jwks,
    jwksUrl = body.jwks_url
  try {
    if (!resolved && !jwksUrl && body.oidc_issuer_url) {
      const discovery = z
        .object({ issuer: z.string(), jwks_uri: z.string().url() })
        .parse(
          await publicJson(
            body.oidc_issuer_url.replace(/\/$/, '') + '/.well-known/openid-configuration'
          )
        )
      if (discovery.issuer !== body.oidc_issuer_url)
        throw Error('The discovery issuer does not match the configured issuer.')
      jwksUrl = discovery.jwks_uri
    }
    if (!resolved && jwksUrl) resolved = jwks.parse(await publicJson(jwksUrl))
    if (!resolved) throw Error('Provide a public JWKS or identity provider issuer URL.')
    createLocalJWKSet(resolved as JSONWebKeySet)
  } catch {
    throw new HTTPException(400, {
      message:
        'Could not resolve public signing keys. Check the issuer URL and JWKS configuration.',
    })
  }
  const [row] =
    await sql`insert into openstead.project_third_party_auth(id,project_ref,type,oidc_issuer_url,jwks_url,custom_jwks,resolved_jwks,resolved_at) values(${randomUUID()},${p.ref},'custom',${body.oidc_issuer_url ?? null},${jwksUrl ?? null},${body.custom_jwks ? sql.json(body.custom_jwks) : null},${sql.json(resolved)},now()) returning id,type,oidc_issuer_url,jwks_url,custom_jwks,resolved_jwks,inserted_at,updated_at,resolved_at`
  return c.json(row, 201)
})
projectThirdPartyAuth.delete(root + '/:id', authenticate, async (c) => {
  const p = await access(c, true),
    id = z.string().uuid().parse(c.req.param('id'))
  const rows =
    await sql`delete from openstead.project_third_party_auth where project_ref=${p.ref} and id=${id} returning id`
  if (!rows.length) throw new HTTPException(404, { message: 'Integration not found.' })
  return c.json({})
})
export async function normalizeThirdPartyToken(ref: string, token: string, secret: string) {
  const untrusted = decodeJwt(token)
  if (!untrusted.iss) throw Error('An issuer is required.')
  const rows =
    await sql`select id,oidc_issuer_url,jwks_url,custom_jwks,resolved_jwks,resolved_at from openstead.project_third_party_auth where project_ref=${ref} and (oidc_issuer_url=${untrusted.iss} or oidc_issuer_url is null)`
  for (const row of rows) {
    try {
      let keys = row.resolved_jwks
      if (row.jwks_url && Date.now() - new Date(row.resolved_at).getTime() > 300000) {
        keys = jwks.parse(await publicJson(row.jwks_url))
        await sql`update openstead.project_third_party_auth set resolved_jwks=${sql.json(keys)},resolved_at=now() where id=${row.id}`
      }
      const { payload } = await jwtVerify(
        token,
        createLocalJWKSet(jwks.parse(keys) as JSONWebKeySet),
        {
          issuer: row.oidc_issuer_url ?? undefined,
          algorithms: ['RS256', 'ES256', 'EdDSA'],
          requiredClaims: ['sub', 'exp'],
        }
      )
      const claims = {
        ...payload,
        role: 'authenticated',
        aud: 'authenticated',
        iss: `${legacyProjectBaseUrl(ref)}/auth/v1`,
      }
      return await new SignJWT(claims)
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setIssuedAt()
        .setExpirationTime(Math.min(payload.exp!, Math.floor(Date.now() / 1000) + 3600))
        .sign(new TextEncoder().encode(secret))
    } catch {}
  }
  throw Error('The application token is not trusted by this project.')
}
