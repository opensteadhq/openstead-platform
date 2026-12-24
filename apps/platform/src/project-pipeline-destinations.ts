import { request as httpsRequest } from 'node:https'
import { AwsClient } from 'aws4fetch'
import { config } from './config.ts'
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import { SignJWT } from 'jose'
import postgres from 'postgres'
import { HTTPException } from 'hono/http-exception'
import { resolveDrainTarget } from './audit-drain-delivery.ts'
import type { DestinationConfig } from './project-pipeline-config.ts'

export async function providerJson(url: string, init: RequestInit = {}) {
  const response = await fetch(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok)
    throw new HTTPException(400, {
      message: 'Destination authentication or resource access failed.',
    })
  const reader = response.body?.getReader()
  let text = ''
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (text.length + value.length > 1048576) {
          await reader.cancel()
          throw new Error('Destination response exceeded its limit.')
        }
        text += new TextDecoder().decode(value)
      }
    } finally {
      reader.releaseLock()
    }
  }
  if (text.length > 1048576)
    throw new HTTPException(400, { message: 'Destination response exceeded its limit.' })
  return JSON.parse(text)
}
export function serviceAccount(raw: string) {
  const value = JSON.parse(raw)
  if (
    value.type !== 'service_account' ||
    typeof value.client_email !== 'string' ||
    !value.client_email.endsWith('.iam.gserviceaccount.com') ||
    typeof value.private_key !== 'string'
  )
    throw new Error('Use a Google service-account JSON key.')
  return value as { client_email: string; private_key: string; private_key_id?: string }
}
export async function bigQueryToken(raw: string) {
  const key = serviceAccount(raw)
  const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/bigquery' })
    .setProtectedHeader({ alg: 'RS256', kid: key.private_key_id })
    .setIssuer(key.client_email)
    .setAudience('https://oauth2.googleapis.com/token')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(createPrivateKey(key.private_key))
  const result = await providerJson('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  })
  if (typeof result.access_token !== 'string')
    throw new Error('Google did not return an access token.')
  return result.access_token as string
}
export async function snowflakeToken(
  value: Extract<DestinationConfig, { snowflake: unknown }>['snowflake']
) {
  if (!value.private_key) throw new Error('A Snowflake private key is required.')
  const key = createPrivateKey({
    key: value.private_key,
    passphrase: value.private_key_passphrase ?? undefined,
  })
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)
    throw new Error('Use an RSA key of at least 2048 bits.')
  const fingerprint = createHash('sha256')
    .update(createPublicKey(key).export({ format: 'der', type: 'spki' }))
    .digest('base64')
  const subject = `${value.account_id.toUpperCase()}.${value.user.toUpperCase()}`
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(`${subject}.SHA256:${fingerprint}`)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key)
}
export async function validateWarehouse(value: DestinationConfig) {
  if ('big_query' in value) {
    const d = value.big_query
    if (!d.service_account_key) throw new Error('A service-account key is required.')
    const token = await bigQueryToken(d.service_account_key)
    await providerJson(
      `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(d.project_id)}/datasets/${encodeURIComponent(d.dataset_id)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    )
    return
  }
  if ('snowflake' in value) {
    const d = value.snowflake,
      token = await snowflakeToken(d)
    const result = await providerJson(
      `https://${d.account_id.toLowerCase()}.snowflakecomputing.com/api/v2/statements`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Snowflake-Authorization-Token-Type': 'KEYPAIR_JWT',
          'Content-Type': 'application/json',
          'User-Agent': 'Openstead/1.0',
        },
        body: JSON.stringify({
          statement: 'SELECT CURRENT_DATABASE(), CURRENT_SCHEMA()',
          database: d.database,
          schema: d.schema,
          ...(d.role ? { role: d.role } : {}),
          timeout: 5,
        }),
      }
    )
    if (!result.data) throw new Error('Snowflake validation did not finish synchronously.')
    return
  }
  if ('ducklake' in value) {
    const d = value.ducklake
    if (d.catalog || d.storage)
      throw new HTTPException(400, {
        message:
          'Use a direct DuckLake catalog URL and S3 destination. Managed catalog linking is not configured.',
      })
    if (!d.catalog_url || !d.data_path) throw new Error('Catalog URL and data path are required.')
    const url = new URL(d.catalog_url)
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      (url.searchParams.get('sslmode') !== 'verify-full' &&
        !(
          config.NODE_ENV !== 'production' &&
          process.env.OPENSTEAD_ETL_TEST_CATALOG === d.catalog_url
        ))
    )
      throw new Error('Use a PostgreSQL catalog URL with sslmode=verify-full.')
    const local =
      config.NODE_ENV !== 'production' && process.env.OPENSTEAD_ETL_TEST_CATALOG === d.catalog_url
    if (
      [...url.searchParams.keys()].some((key) => key !== 'sslmode') ||
      url.searchParams.getAll('sslmode').length > 1 ||
      url.hash
    )
      throw new Error('Catalog URLs only support the sslmode query parameter.')
    if (d.s3_endpoint && !/^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(d.s3_endpoint))
      throw new Error('Use an S3 endpoint hostname with an optional port.')
    const catalogTarget = local ? null : await resolveDrainTarget(`https://${url.hostname}`)
    if (!local && d.s3_use_ssl === false) throw new Error('S3 TLS is required.')
    if (d.s3_endpoint && !local) await resolveDrainTarget(`https://${d.s3_endpoint}`)
    if (!d.s3_access_key_id || !d.s3_secret_access_key)
      throw new Error('S3 credentials are required.')
    const data = new URL(d.data_path),
      region = d.s3_region ?? 'us-east-1'
    if (!/^[a-z0-9-]{1,63}$/.test(region)) throw new Error('Invalid S3 region.')
    const endpoint = d.s3_endpoint ?? `s3.${region}.amazonaws.com`
    const signed = await new AwsClient({
      accessKeyId: d.s3_access_key_id,
      secretAccessKey: d.s3_secret_access_key,
      service: 's3',
      region,
    }).sign(`${d.s3_use_ssl === false ? 'http' : 'https'}://${endpoint}/${data.hostname}`, {
      method: 'HEAD',
    })
    const signedUrl = new URL(signed.url)
    const storage = local
      ? await fetch(signed, { redirect: 'error', signal: AbortSignal.timeout(10000) })
      : await new Promise<{ ok: boolean }>((resolve, reject) => {
          void resolveDrainTarget(signedUrl.origin)
            .then((target) => {
              const req = httpsRequest(
                signedUrl,
                {
                  method: 'HEAD',
                  headers: Object.fromEntries(signed.headers),
                  lookup: (_h: any, _o: any, callback: any) => callback(null, target.address, 4),
                },
                (res) => {
                  res.resume()
                  resolve({ ok: (res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300 })
                }
              )
              req.setTimeout(10000, () => req.destroy(new Error('Storage validation timed out')))
              req.on('error', reject)
              req.end()
            })
            .catch(reject)
        })
    if (!storage.ok) throw new Error('S3 bucket access failed.')
    const db = postgres(d.catalog_url, {
      max: 1,
      connect_timeout: 5,
      ...(catalogTarget ? { host: catalogTarget.address } : {}),
      ssl: local ? false : { rejectUnauthorized: true, servername: url.hostname },
      connection: { statement_timeout: 5000 },
    })
    try {
      await db`select 1`
    } finally {
      await db.end()
    }
  }
}

export async function warehouseHostMappings(destination: DestinationConfig): Promise<string[]> {
  if (!('ducklake' in destination)) return []
  const d = destination.ducklake
  if (config.NODE_ENV !== 'production' && d.catalog_url === process.env.OPENSTEAD_ETL_TEST_CATALOG)
    return []
  const hosts = [
    new URL(d.catalog_url!).hostname,
    ...(d.s3_endpoint ? [new URL('https://' + d.s3_endpoint).hostname] : []),
  ]
  const args: string[] = []
  for (const host of hosts) {
    const target = await resolveDrainTarget('https://' + host)
    args.push('--add-host', host + ':' + target.address)
  }
  return args
}
