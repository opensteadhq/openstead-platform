import { createHash, randomBytes, generateKeyPairSync, sign } from 'node:crypto'

// Test-only authenticator using the same none-attestation flow as Auth's
// internal/api/passkey_virtual_authenticator_test.go. It is not a hardware acceptance test.
function cbor(value: unknown): Buffer {
  const head = (major: number, length: number) =>
    length < 24
      ? Buffer.from([major * 32 + length])
      : length < 256
        ? Buffer.from([major * 32 + 24, length])
        : Buffer.from([major * 32 + 25, length >> 8, length & 255])
  if (typeof value === 'number') return value < 0 ? head(1, -1 - value) : head(0, value)
  if (typeof value === 'string') {
    const bytes = Buffer.from(value)
    return Buffer.concat([head(3, bytes.length), bytes])
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value])
  if (value instanceof Map)
    return Buffer.concat([
      head(5, value.size),
      ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)]),
    ])
  throw Error('Unsupported test CBOR value')
}
const b64 = (value: Buffer) => value.toString('base64url')
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest()
export class PasskeyAuthenticator {
  readonly key = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  readonly id = randomBytes(32)
  handle = ''
  counter = 0
  readonly rp: string
  readonly origin: string
  constructor(rp: string, origin: string) {
    this.rp = rp
    this.origin = origin
  }
  registration(options: { challenge: string; user: { id: string } }) {
    this.handle = options.user.id
    const clientData = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: options.challenge,
        origin: this.origin,
        crossOrigin: false,
      })
    )
    const publicKey = this.key.publicKey.export({ format: 'jwk' })
    const cose = new Map<unknown, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(publicKey.x!, 'base64url')],
      [-3, Buffer.from(publicKey.y!, 'base64url')],
    ])
    const length = Buffer.alloc(2)
    length.writeUInt16BE(this.id.length)
    const authData = Buffer.concat([
      hash(this.rp),
      Buffer.from([0x45]),
      Buffer.alloc(4),
      Buffer.alloc(16),
      length,
      this.id,
      cbor(cose),
    ])
    const attestation = cbor(
      new Map<unknown, unknown>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ])
    )
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientData),
        attestationObject: b64(attestation),
        transports: ['internal'],
      },
    }
  }
  assertion(options: { challenge: string }, origin = this.origin) {
    const clientData = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: options.challenge,
        origin,
        crossOrigin: false,
      })
    )
    const count = Buffer.alloc(4)
    count.writeUInt32BE(++this.counter)
    const authData = Buffer.concat([hash(this.rp), Buffer.from([0x05]), count])
    const signature = sign(
      'sha256',
      Buffer.concat([authData, hash(clientData)]),
      this.key.privateKey
    )
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientData),
        authenticatorData: b64(authData),
        signature: b64(signature),
        userHandle: this.handle,
      },
    }
  }
}
