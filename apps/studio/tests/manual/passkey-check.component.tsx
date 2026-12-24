import { useEffect, useState } from 'react'
import { Button } from 'ui'
import { Admonition } from 'ui-patterns/Admonition'
import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
  PageHeaderDescription,
} from 'ui-patterns/PageHeader'
import { z } from 'zod'

const configSchema = z.object({
  endpoint: z
    .string()
    .url()
    .refine((value) => /^http:\/\/localhost:8083\/project\/[a-f0-9]{20}\/auth\/v1$/.test(value)),
  anon: z.string().min(1),
  email: z.string().email(),
  password: z.string().min(1),
})
type Config = z.infer<typeof configSchema>
const sessionSchema = z.object({
  access_token: z.string(),
  user: z.object({ id: z.string(), email: z.string() }),
})
const verificationComplete =
  'Passkey enrollment and sign-in verified. This disposable test account can now be cleaned up.'
const enrollmentComplete =
  'Enrollment verified. Select Sign in with passkey and complete the next device prompt.'
const passkeysSchema = z.array(
  z.object({
    id: z.string().uuid(),
    last_used_at: z.string().datetime({ offset: true }).nullable().optional(),
  })
)
const challengeSchema = z.object({ challenge_id: z.string(), options: z.record(z.unknown()) })
const decode = (value: string) =>
  Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (value) =>
    value.charCodeAt(0)
  ).buffer
const encode = (value: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(value)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
async function request(
  config: Config,
  path: string,
  body: unknown,
  token?: string,
  method: 'GET' | 'POST' = 'POST'
) {
  const response = await fetch(config.endpoint + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      apikey: config.anon,
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(35000),
  })
  const result: unknown = await response.json()
  if (!response.ok) {
    const error = z
      .object({ msg: z.string().optional(), message: z.string().optional() })
      .parse(result)
    throw Error(error.msg ?? error.message ?? 'The request failed. Try again.')
  }
  return result
}
function serialize(credential: Credential | null) {
  if (!(credential instanceof PublicKeyCredential))
    throw Error('No credential was returned. Try again.')
  const common = {
    id: credential.id,
    rawId: encode(credential.rawId),
    type: 'public-key',
    clientExtensionResults: credential.getClientExtensionResults(),
    authenticatorAttachment: credential.authenticatorAttachment,
  }
  if (credential.response instanceof AuthenticatorAttestationResponse)
    return {
      ...common,
      response: {
        clientDataJSON: encode(credential.response.clientDataJSON),
        attestationObject: encode(credential.response.attestationObject),
        transports: credential.response.getTransports(),
      },
    }
  if (credential.response instanceof AuthenticatorAssertionResponse)
    return {
      ...common,
      response: {
        clientDataJSON: encode(credential.response.clientDataJSON),
        authenticatorData: encode(credential.response.authenticatorData),
        signature: encode(credential.response.signature),
        userHandle: credential.response.userHandle ? encode(credential.response.userHandle) : null,
      },
    }
  throw Error('Unsupported authenticator response. Use a current browser.')
}
const creationSchema = z.object({
  challenge: z.string(),
  rp: z.object({ id: z.string(), name: z.string() }),
  user: z.object({ id: z.string(), name: z.string(), displayName: z.string() }),
  pubKeyCredParams: z.array(z.object({ type: z.literal('public-key'), alg: z.number() })),
})
export function PasskeyCheck() {
  const [config, setConfig] = useState<Config>(),
    [token, setToken] = useState(''),
    [expectedUser, setExpectedUser] = useState(''),
    [busy, setBusy] = useState(false),
    [enrolled, setEnrolled] = useState(false),
    [verified, setVerified] = useState(false),
    [message, setMessage] = useState('Preparing a disposable application session…')
  useEffect(() => {
    let live = true
    void fetch('/__openstead-passkey-check/session', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok)
          throw Error(
            'The local verification session is missing. Prepare the disposable fixture first.'
          )
        const config = configSchema.parse(await response.json())
        const session = sessionSchema.parse(
          await request(config, '/token?grant_type=password', {
            email: config.email,
            password: config.password,
          })
        )
        const passkeys = passkeysSchema.parse(
          await request(config, '/passkeys/', undefined, session.access_token, 'GET')
        )
        const used = passkeys.some((passkey) => Boolean(passkey.last_used_at))
        if (live) {
          setEnrolled(passkeys.length > 0)
          setVerified(used)
          setConfig(config)
          setToken(session.access_token)
          setExpectedUser(session.user.id)
          setMessage(
            used
              ? verificationComplete
              : passkeys.length
                ? enrollmentComplete
                : 'Enroll a passkey, then sign in with it. Complete both browser or device prompts yourself.'
          )
        }
      })
      .catch((error) => {
        if (live)
          setMessage(
            error instanceof Error ? error.message : 'Session setup failed. Refresh to retry.'
          )
      })
    return () => {
      live = false
    }
  }, [])
  async function enroll() {
    if (!config) return
    setBusy(true)
    try {
      const challenge = challengeSchema.parse(
        await request(config, '/passkeys/registration/options', {}, token)
      )
      const options = creationSchema.parse(challenge.options)
      const credential = await navigator.credentials.create({
        publicKey: {
          challenge: decode(options.challenge),
          rp: options.rp,
          user: { ...options.user, id: decode(options.user.id) },
          pubKeyCredParams: options.pubKeyCredParams,
          authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
          attestation: 'none',
          timeout: 60000,
        },
      })
      await request(
        config,
        '/passkeys/registration/verify',
        { challenge_id: challenge.challenge_id, credential: serialize(credential) },
        token
      )
      setEnrolled(true)
      setMessage(enrollmentComplete)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Enrollment failed. Try again.')
    } finally {
      setBusy(false)
    }
  }
  async function signIn() {
    if (!config) return
    setBusy(true)
    try {
      const challenge = challengeSchema.parse(
        await request(config, '/passkeys/authentication/options', {})
      )
      const options = z.object({ challenge: z.string(), rpId: z.string() }).parse(challenge.options)
      const credential = await navigator.credentials.get({
        publicKey: {
          challenge: decode(options.challenge),
          rpId: options.rpId,
          userVerification: 'required',
          timeout: 60000,
        },
      })
      const session = sessionSchema.parse(
        await request(config, '/passkeys/authentication/verify', {
          challenge_id: challenge.challenge_id,
          credential: serialize(credential),
        })
      )
      if (session.user.id !== expectedUser)
        throw Error(
          'The credential belongs to a different test user. Select the newly enrolled passkey.'
        )
      setVerified(true)
      setMessage(verificationComplete)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Sign-in failed. Try again.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <PageHeader size="default">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <img src="/img/openstead/wordmark-white.svg" alt="Openstead" width="180" />
            <PageHeaderTitle>Passkey verification</PageHeaderTitle>
            <PageHeaderDescription>
              Disposable localhost application. No Openstead account credentials are used.
            </PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="default">
        <div className="flex flex-col gap-4">
          <Admonition type={verified ? 'success' : 'note'} title={message} />
          <div className="flex gap-2">
            <Button
              disabled={!token || busy || enrolled}
              loading={busy && !enrolled}
              onClick={() => void enroll()}
            >
              Enroll passkey
            </Button>
            <Button
              disabled={!enrolled || busy || verified}
              loading={busy && enrolled}
              onClick={() => void signIn()}
            >
              Sign in with passkey
            </Button>
          </div>
        </div>
      </PageContainer>
    </>
  )
}
