import { z } from 'zod'

const text = z
  .string()
  .max(8192)
  .refine((v) => !/[\r\n\0]/.test(v), 'Use a single line.')
const integer = z.number().int().min(0).max(31536000)
export const authConfigSchema = z
  .object({
    OAUTH_SERVER_ENABLED: z.boolean().default(false),
    OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION: z.boolean().default(false),
    OAUTH_SERVER_AUTHORIZATION_PATH: text.default('/oauth/consent'),
    PASSKEY_ENABLED: z.boolean().default(false),
    WEBAUTHN_RP_ID: text.default(''),
    WEBAUTHN_RP_DISPLAY_NAME: text.default(''),
    WEBAUTHN_RP_ORIGINS: text.default(''),
    AUDIT_LOG_DISABLE_POSTGRES: z.boolean().default(false),
    API_MAX_REQUEST_DURATION: z.number().int().min(5).max(30).default(10),
    DB_MAX_POOL_SIZE: z.number().int().min(1).max(100).default(5),
    DB_MAX_POOL_SIZE_UNIT: z.enum(['connections', 'percent']).default('connections'),
    HOOK_MFA_VERIFICATION_ATTEMPT_ENABLED: z.boolean().default(false),
    HOOK_MFA_VERIFICATION_ATTEMPT_URI: text.default(''),
    HOOK_MFA_VERIFICATION_ATTEMPT_SECRETS: text.default(''),
    HOOK_PASSWORD_VERIFICATION_ATTEMPT_ENABLED: z.boolean().default(false),
    HOOK_PASSWORD_VERIFICATION_ATTEMPT_URI: text.default(''),
    HOOK_PASSWORD_VERIFICATION_ATTEMPT_SECRETS: text.default(''),
    HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: z.boolean().default(false),
    HOOK_CUSTOM_ACCESS_TOKEN_URI: text.default(''),
    HOOK_CUSTOM_ACCESS_TOKEN_SECRETS: text.default(''),
    HOOK_SEND_SMS_ENABLED: z.boolean().default(false),
    HOOK_SEND_SMS_URI: text.default(''),
    HOOK_SEND_SMS_SECRETS: text.default(''),
    HOOK_SEND_EMAIL_ENABLED: z.boolean().default(false),
    HOOK_SEND_EMAIL_URI: text.default(''),
    HOOK_SEND_EMAIL_SECRETS: text.default(''),
    HOOK_BEFORE_USER_CREATED_ENABLED: z.boolean().default(false),
    HOOK_BEFORE_USER_CREATED_URI: text.default(''),
    HOOK_BEFORE_USER_CREATED_SECRETS: text.default(''),
    HOOK_AFTER_USER_CREATED_ENABLED: z.boolean().default(false),
    HOOK_AFTER_USER_CREATED_URI: text.default(''),
    HOOK_AFTER_USER_CREATED_SECRETS: text.default(''),
    CUSTOM_OAUTH_ENABLED: z.boolean().default(true),
    CUSTOM_OAUTH_MAX_PROVIDERS: z.number().int().min(0).max(20).default(10),
    INDEX_WORKER_ENSURE_USER_SEARCH_INDEXES_EXIST: z.boolean().default(false),
    EXTERNAL_X_ENABLED: z.boolean().default(false),
    EXTERNAL_X_CLIENT_ID: text.default(''),
    EXTERNAL_X_SECRET: text.default(''),
    EXTERNAL_X_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_WORKOS_ENABLED: z.boolean().default(false),
    EXTERNAL_WORKOS_CLIENT_ID: text.default(''),
    EXTERNAL_WORKOS_SECRET: text.default(''),
    EXTERNAL_WORKOS_URL: text.default(''),
    EXTERNAL_EMAIL_MAGIC_LINK_DISABLED: z.boolean().default(false),
    EXTERNAL_WEB3_SOLANA_ENABLED: z.boolean().default(false),
    EXTERNAL_WEB3_ETHEREUM_ENABLED: z.boolean().default(false),
    MFA_ALLOW_LOW_AAL: z.boolean().default(true),
    DISABLE_SIGNUP: z.boolean().default(false),
    MAILER_AUTOCONFIRM: z.boolean().default(false),
    MAILER_ALLOW_UNVERIFIED_EMAIL_SIGN_INS: z.boolean().default(false),
    EXTERNAL_ANONYMOUS_USERS_ENABLED: z.boolean().default(false),
    EXTERNAL_EMAIL_ENABLED: z.boolean().default(true),
    EXTERNAL_PHONE_ENABLED: z.boolean().default(false),
    SECURITY_CAPTCHA_ENABLED: z.boolean().default(false),
    SESSIONS_SINGLE_PER_USER: z.boolean().default(false),
    MAILER_SECURE_EMAIL_CHANGE_ENABLED: z.boolean().default(true),
    REFRESH_TOKEN_ROTATION_ENABLED: z.boolean().default(true),
    PASSWORD_HIBP_ENABLED: z.boolean().default(false),
    SECURITY_MANUAL_LINKING_ENABLED: z.boolean().default(false),
    SECURITY_UPDATE_PASSWORD_REQUIRE_REAUTHENTICATION: z.boolean().default(false),
    SECURITY_UPDATE_PASSWORD_REQUIRE_CURRENT_PASSWORD: z.boolean().default(false),
    MFA_TOTP_ENROLL_ENABLED: z.boolean().default(true),
    MFA_TOTP_VERIFY_ENABLED: z.boolean().default(true),
    MFA_PHONE_ENROLL_ENABLED: z.boolean().default(false),
    MFA_PHONE_VERIFY_ENABLED: z.boolean().default(false),
    SMS_AUTOCONFIRM: z.boolean().default(false),
    EXTERNAL_APPLE_ENABLED: z.boolean().default(false),
    EXTERNAL_APPLE_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_AZURE_ENABLED: z.boolean().default(false),
    EXTERNAL_AZURE_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_BITBUCKET_ENABLED: z.boolean().default(false),
    EXTERNAL_BITBUCKET_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_DISCORD_ENABLED: z.boolean().default(false),
    EXTERNAL_DISCORD_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_FACEBOOK_ENABLED: z.boolean().default(false),
    EXTERNAL_FACEBOOK_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_FIGMA_ENABLED: z.boolean().default(false),
    EXTERNAL_FIGMA_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_GITHUB_ENABLED: z.boolean().default(false),
    EXTERNAL_GITHUB_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_GITLAB_ENABLED: z.boolean().default(false),
    EXTERNAL_GITLAB_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_GOOGLE_ENABLED: z.boolean().default(false),
    EXTERNAL_GOOGLE_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_KAKAO_ENABLED: z.boolean().default(false),
    EXTERNAL_KAKAO_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_KEYCLOAK_ENABLED: z.boolean().default(false),
    EXTERNAL_KEYCLOAK_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_LINKEDIN_OIDC_ENABLED: z.boolean().default(false),
    EXTERNAL_LINKEDIN_OIDC_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_SLACK_OIDC_ENABLED: z.boolean().default(false),
    EXTERNAL_SLACK_OIDC_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_NOTION_ENABLED: z.boolean().default(false),
    EXTERNAL_NOTION_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_SLACK_ENABLED: z.boolean().default(false),
    EXTERNAL_SLACK_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_SPOTIFY_ENABLED: z.boolean().default(false),
    EXTERNAL_SPOTIFY_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_TWITCH_ENABLED: z.boolean().default(false),
    EXTERNAL_TWITCH_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_TWITTER_ENABLED: z.boolean().default(false),
    EXTERNAL_TWITTER_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_ZOOM_ENABLED: z.boolean().default(false),
    EXTERNAL_ZOOM_EMAIL_OPTIONAL: z.boolean().default(false),
    EXTERNAL_GOOGLE_SKIP_NONCE_CHECK: z.boolean().default(false),
    MAILER_NOTIFICATIONS_PASSWORD_CHANGED_ENABLED: z.boolean().default(false),
    MAILER_NOTIFICATIONS_EMAIL_CHANGED_ENABLED: z.boolean().default(false),
    MAILER_NOTIFICATIONS_PHONE_CHANGED_ENABLED: z.boolean().default(false),
    MAILER_NOTIFICATIONS_MFA_FACTOR_ENROLLED_ENABLED: z.boolean().default(false),
    MAILER_NOTIFICATIONS_MFA_FACTOR_UNENROLLED_ENABLED: z.boolean().default(false),
    MAILER_NOTIFICATIONS_IDENTITY_LINKED_ENABLED: z.boolean().default(false),
    MAILER_NOTIFICATIONS_IDENTITY_UNLINKED_ENABLED: z.boolean().default(false),
    JWT_EXP: z.number().int().min(300).max(604800).default(3600),
    SMTP_MAX_FREQUENCY: integer.default(60),
    SESSIONS_TIMEBOX: z.number().int().min(0).max(8760).default(0),
    SESSIONS_INACTIVITY_TIMEOUT: z.number().int().min(0).max(8760).default(0),
    RATE_LIMIT_WEB3: integer.default(30),
    SECURITY_SB_FORWARDED_FOR_ENABLED: z.boolean().default(false),
    RATE_LIMIT_ANONYMOUS_USERS: integer.default(30),
    RATE_LIMIT_EMAIL_SENT: integer.default(30),
    RATE_LIMIT_SMS_SENT: integer.default(30),
    RATE_LIMIT_VERIFY: integer.default(30),
    RATE_LIMIT_OTP: integer.default(30),
    RATE_LIMIT_TOKEN_REFRESH: integer.default(150),
    PASSWORD_MIN_LENGTH: z.number().int().min(6).max(128).default(8),
    SECURITY_REFRESH_TOKEN_REUSE_INTERVAL: integer.default(10),
    MAILER_OTP_EXP: integer.default(3600),
    MAILER_OTP_LENGTH: z.number().int().min(6).max(10).default(6),
    MFA_MAX_ENROLLED_FACTORS: integer.default(10),
    MFA_PHONE_MAX_FREQUENCY: integer.default(60),
    MFA_PHONE_OTP_LENGTH: z.number().int().min(6).max(10).default(6),
    SMS_MAX_FREQUENCY: integer.default(60),
    SMS_OTP_EXP: integer.default(60),
    SMS_OTP_LENGTH: z.number().int().min(6).max(10).default(6),
    SITE_URL: text.default('http://localhost:3000'),
    URI_ALLOW_LIST: text.default(''),
    SMTP_ADMIN_EMAIL: text.default('noreply@openstead.local'),
    SMTP_HOST: text.default(''),
    SMTP_PORT: text.default('1025'),
    SMTP_USER: text.default(''),
    SMTP_PASS: text.default(''),
    SMTP_SENDER_NAME: text.default('Openstead'),
    SECURITY_CAPTCHA_PROVIDER: text.default('hcaptcha'),
    SECURITY_CAPTCHA_SECRET: text.default(''),
    PASSWORD_REQUIRED_CHARACTERS: text.default(''),
    SESSIONS_TAGS: text.default(''),
    MFA_PHONE_TEMPLATE: text.default('Your code is {{ .Code }}'),
    SMS_PROVIDER: text.default(''),
    SMS_TEMPLATE: text.default('Your code is {{ .Code }}'),
    SMS_TEST_OTP: text.default(''),
    SMS_TEST_OTP_VALID_UNTIL: text.default(''),
    SMS_TWILIO_ACCOUNT_SID: text.default(''),
    SMS_TWILIO_AUTH_TOKEN: text.default(''),
    SMS_TWILIO_MESSAGE_SERVICE_SID: text.default(''),
    SMS_TWILIO_CONTENT_SID: text.default(''),
    SMS_TWILIO_VERIFY_ACCOUNT_SID: text.default(''),
    SMS_TWILIO_VERIFY_AUTH_TOKEN: text.default(''),
    SMS_TWILIO_VERIFY_MESSAGE_SERVICE_SID: text.default(''),
    SMS_VONAGE_API_KEY: text.default(''),
    SMS_VONAGE_API_SECRET: text.default(''),
    SMS_VONAGE_FROM: text.default(''),
    SMS_MESSAGEBIRD_ACCESS_KEY: text.default(''),
    SMS_MESSAGEBIRD_ORIGINATOR: text.default(''),
    SMS_TEXTLOCAL_API_KEY: text.default(''),
    SMS_TEXTLOCAL_SENDER: text.default(''),
    EXTERNAL_APPLE_CLIENT_ID: text.default(''),
    EXTERNAL_APPLE_SECRET: text.default(''),
    EXTERNAL_AZURE_CLIENT_ID: text.default(''),
    EXTERNAL_AZURE_SECRET: text.default(''),
    EXTERNAL_BITBUCKET_CLIENT_ID: text.default(''),
    EXTERNAL_BITBUCKET_SECRET: text.default(''),
    EXTERNAL_DISCORD_CLIENT_ID: text.default(''),
    EXTERNAL_DISCORD_SECRET: text.default(''),
    EXTERNAL_FACEBOOK_CLIENT_ID: text.default(''),
    EXTERNAL_FACEBOOK_SECRET: text.default(''),
    EXTERNAL_FIGMA_CLIENT_ID: text.default(''),
    EXTERNAL_FIGMA_SECRET: text.default(''),
    EXTERNAL_GITHUB_CLIENT_ID: text.default(''),
    EXTERNAL_GITHUB_SECRET: text.default(''),
    EXTERNAL_GITLAB_CLIENT_ID: text.default(''),
    EXTERNAL_GITLAB_SECRET: text.default(''),
    EXTERNAL_GOOGLE_CLIENT_ID: text.default(''),
    EXTERNAL_GOOGLE_SECRET: text.default(''),
    EXTERNAL_KAKAO_CLIENT_ID: text.default(''),
    EXTERNAL_KAKAO_SECRET: text.default(''),
    EXTERNAL_KEYCLOAK_CLIENT_ID: text.default(''),
    EXTERNAL_KEYCLOAK_SECRET: text.default(''),
    EXTERNAL_LINKEDIN_OIDC_CLIENT_ID: text.default(''),
    EXTERNAL_LINKEDIN_OIDC_SECRET: text.default(''),
    EXTERNAL_SLACK_OIDC_CLIENT_ID: text.default(''),
    EXTERNAL_SLACK_OIDC_SECRET: text.default(''),
    EXTERNAL_NOTION_CLIENT_ID: text.default(''),
    EXTERNAL_NOTION_SECRET: text.default(''),
    EXTERNAL_SLACK_CLIENT_ID: text.default(''),
    EXTERNAL_SLACK_SECRET: text.default(''),
    EXTERNAL_SPOTIFY_CLIENT_ID: text.default(''),
    EXTERNAL_SPOTIFY_SECRET: text.default(''),
    EXTERNAL_TWITCH_CLIENT_ID: text.default(''),
    EXTERNAL_TWITCH_SECRET: text.default(''),
    EXTERNAL_TWITTER_CLIENT_ID: text.default(''),
    EXTERNAL_TWITTER_SECRET: text.default(''),
    EXTERNAL_ZOOM_CLIENT_ID: text.default(''),
    EXTERNAL_ZOOM_SECRET: text.default(''),
    EXTERNAL_AZURE_URL: text.default(''),
    EXTERNAL_GITLAB_URL: text.default(''),
    EXTERNAL_KEYCLOAK_URL: text.default(''),
    EXTERNAL_APPLE_ADDITIONAL_CLIENT_IDS: text.default(''),
    EXTERNAL_GOOGLE_ADDITIONAL_CLIENT_IDS: text.default(''),
    MAILER_SUBJECTS_INVITE: text.default(''),
    MAILER_TEMPLATES_INVITE_CONTENT: z.string().max(65536).default(''),
    MAILER_SUBJECTS_CONFIRMATION: text.default(''),
    MAILER_TEMPLATES_CONFIRMATION_CONTENT: z.string().max(65536).default(''),
    MAILER_SUBJECTS_RECOVERY: text.default(''),
    MAILER_TEMPLATES_RECOVERY_CONTENT: z.string().max(65536).default(''),
    MAILER_SUBJECTS_EMAIL_CHANGE: text.default(''),
    MAILER_TEMPLATES_EMAIL_CHANGE_CONTENT: z.string().max(65536).default(''),
    MAILER_SUBJECTS_MAGIC_LINK: text.default(''),
    MAILER_TEMPLATES_MAGIC_LINK_CONTENT: z.string().max(65536).default(''),
    MAILER_SUBJECTS_REAUTHENTICATION: text.default(''),
    MAILER_TEMPLATES_REAUTHENTICATION_CONTENT: z.string().max(65536).default(''),
    MAILER_SUBJECTS_PASSWORD_CHANGED_NOTIFICATION: text.default(''),
    MAILER_TEMPLATES_PASSWORD_CHANGED_NOTIFICATION_CONTENT: z.string().max(65536).default(''),
    MAILER_SUBJECTS_EMAIL_CHANGED_NOTIFICATION: text.default(''),
    MAILER_TEMPLATES_EMAIL_CHANGED_NOTIFICATION_CONTENT: z.string().max(65536).default(''),
    MAILER_SUBJECTS_PHONE_CHANGED_NOTIFICATION: text.default(''),
    MAILER_TEMPLATES_PHONE_CHANGED_NOTIFICATION_CONTENT: z.string().max(65536).default(''),
    MAILER_SUBJECTS_MFA_FACTOR_ENROLLED_NOTIFICATION: text.default(''),
    MAILER_TEMPLATES_MFA_FACTOR_ENROLLED_NOTIFICATION_CONTENT: z.string().max(65536).default(''),
    MAILER_SUBJECTS_MFA_FACTOR_UNENROLLED_NOTIFICATION: text.default(''),
    MAILER_TEMPLATES_MFA_FACTOR_UNENROLLED_NOTIFICATION_CONTENT: z.string().max(65536).default(''),
    MAILER_SUBJECTS_IDENTITY_LINKED_NOTIFICATION: text.default(''),
    MAILER_TEMPLATES_IDENTITY_LINKED_NOTIFICATION_CONTENT: z.string().max(65536).default(''),
    MAILER_SUBJECTS_IDENTITY_UNLINKED_NOTIFICATION: text.default(''),
    MAILER_TEMPLATES_IDENTITY_UNLINKED_NOTIFICATION_CONTENT: z.string().max(65536).default(''),
  })
  .strict()
export type ProjectAuthConfig = z.infer<typeof authConfigSchema>
export const EMAIL_TYPES = [
  'INVITE',
  'CONFIRMATION',
  'RECOVERY',
  'EMAIL_CHANGE',
  'MAGIC_LINK',
  'REAUTHENTICATION',
  'PASSWORD_CHANGED_NOTIFICATION',
  'EMAIL_CHANGED_NOTIFICATION',
  'PHONE_CHANGED_NOTIFICATION',
  'MFA_FACTOR_ENROLLED_NOTIFICATION',
  'MFA_FACTOR_UNENROLLED_NOTIFICATION',
  'IDENTITY_LINKED_NOTIFICATION',
  'IDENTITY_UNLINKED_NOTIFICATION',
] as const
export type EmailType = (typeof EMAIL_TYPES)[number]
export function parseAuthConfigPatch(input: unknown) {
  const fields = z.record(z.unknown()).parse(input)
  const defaults = authConfigSchema.parse({})
  for (const key of Object.keys(fields))
    if (
      (key.startsWith('HOOK_') ||
        key.startsWith('WEBAUTHN_') ||
        key === 'OAUTH_SERVER_AUTHORIZATION_PATH') &&
      fields[key] === null
    )
      fields[key] = ''
  for (const key of [
    'SMTP_ADMIN_EMAIL',
    'SMTP_SENDER_NAME',
    'SMTP_HOST',
    'SMTP_USER',
    'SMTP_PASS',
    'SMTP_PORT',
  ] as const)
    if (fields[key] === null) fields[key] = defaults[key]
  return authConfigSchema.partial().parse(fields)
}
export function validateAuthConfig(value: unknown) {
  const parsed = authConfigSchema.parse(value)
  if (
    parsed.OAUTH_SERVER_ENABLED &&
    (!parsed.OAUTH_SERVER_AUTHORIZATION_PATH.startsWith('/') ||
      parsed.OAUTH_SERVER_AUTHORIZATION_PATH.startsWith('//') ||
      /[?#\\]/.test(parsed.OAUTH_SERVER_AUTHORIZATION_PATH))
  )
    throw Error('Use an absolute consent page path on your application site.')
  if (parsed.PASSKEY_ENABLED) {
    const rp = parsed.WEBAUTHN_RP_ID.toLowerCase()
    if (!rp || new URL('https://' + rp).hostname !== rp || !parsed.WEBAUTHN_RP_DISPLAY_NAME)
      throw Error('Provide a relying party domain and display name.')
    const origins = parsed.WEBAUTHN_RP_ORIGINS.split(',')
      .map((v) => v.trim())
      .filter(Boolean)
    if (!origins.length || origins.length > 10)
      throw Error('Provide between one and ten relying party origins.')
    for (const value of origins) {
      if (/^android:apk-key-hash:[A-Za-z0-9_-]+$/.test(value)) continue
      const origin = new URL(value)
      if (
        (origin.protocol !== 'https:' &&
          !(
            origin.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
          )) ||
        origin.href !== origin.origin + '/' ||
        !(origin.hostname === rp || origin.hostname.endsWith('.' + rp))
      )
        throw Error(
          'Use HTTPS origins that match the relying party domain. Localhost may use HTTP.'
        )
    }
  }
  if (parsed.DB_MAX_POOL_SIZE_UNIT === 'percent' && parsed.DB_MAX_POOL_SIZE > 50)
    throw Error(
      'Reserve half the database connections for other project services. Use up to fifty percent for Auth.'
    )
  if (parsed.DB_MAX_POOL_SIZE_UNIT === 'connections' && parsed.DB_MAX_POOL_SIZE > 20)
    throw Error(
      'Reserve at least twenty database connections for project services. Use up to twenty Auth connections.'
    )
  const site = new URL(parsed.SITE_URL)
  if (
    !['http:', 'https:'].includes(site.protocol) ||
    site.username ||
    site.password ||
    site.hostname.includes('*')
  )
    throw Error('Use an HTTP or HTTPS site URL without credentials.')
  if (parsed.MAILER_AUTOCONFIRM && parsed.MAILER_ALLOW_UNVERIFIED_EMAIL_SIGN_INS)
    throw Error('Choose either automatic confirmation or unverified email sign-ins.')
  if (parsed.SECURITY_CAPTCHA_ENABLED && !parsed.SECURITY_CAPTCHA_SECRET)
    throw Error('A CAPTCHA secret is required.')
  if (!['hcaptcha', 'turnstile'].includes(parsed.SECURITY_CAPTCHA_PROVIDER))
    throw Error('Choose hCaptcha or Turnstile.')
  if (
    (parsed.EXTERNAL_PHONE_ENABLED ||
      parsed.MFA_PHONE_ENROLL_ENABLED ||
      parsed.MFA_PHONE_VERIFY_ENABLED) &&
    !parsed.SMS_PROVIDER
  )
    throw Error('Configure an SMS provider before enabling phone authentication or phone MFA.')
  if (
    !/^\d{1,5}$/.test(parsed.SMTP_PORT) ||
    Number(parsed.SMTP_PORT) < 1 ||
    Number(parsed.SMTP_PORT) > 65535
  )
    throw Error('Use an SMTP port between 1 and 65535.')
  for (const name of PROVIDERS) {
    if (
      parsed[`EXTERNAL_${name}_ENABLED`] &&
      (!parsed[`EXTERNAL_${name}_CLIENT_ID`] || !parsed[`EXTERNAL_${name}_SECRET`])
    )
      throw Error('An enabled provider requires a client ID and secret.')
  }
  return parsed
}
const PROVIDERS = [
  'X',
  'WORKOS',
  'APPLE',
  'AZURE',
  'BITBUCKET',
  'DISCORD',
  'FACEBOOK',
  'FIGMA',
  'GITHUB',
  'GITLAB',
  'GOOGLE',
  'KAKAO',
  'KEYCLOAK',
  'LINKEDIN_OIDC',
  'SLACK_OIDC',
  'NOTION',
  'SLACK',
  'SPOTIFY',
  'TWITCH',
  'TWITTER',
  'ZOOM',
] as const
export function authEnvironment(config: ProjectAuthConfig, templateBase: string) {
  const env: Record<string, string> = {}
  const durations = new Set([
    'SMTP_MAX_FREQUENCY',
    'SMS_MAX_FREQUENCY',
    'MFA_PHONE_MAX_FREQUENCY',
    'SESSIONS_TIMEBOX',
    'SESSIONS_INACTIVITY_TIMEOUT',
  ])
  for (const [name, value] of Object.entries(config)) {
    if (name === 'DB_MAX_POOL_SIZE_UNIT') continue
    if (name === 'DB_MAX_POOL_SIZE') {
      env.GOTRUE_DB_MAX_POOL_SIZE =
        config.DB_MAX_POOL_SIZE_UNIT === 'connections' ? String(value) : '0'
      env.GOTRUE_DB_CONN_PERCENTAGE =
        config.DB_MAX_POOL_SIZE_UNIT === 'percent' ? String(value) : '0'
      continue
    }
    if (name === 'API_MAX_REQUEST_DURATION') {
      env.GOTRUE_API_MAX_REQUEST_DURATION = `${value}s`
      continue
    }
    if (name === 'MFA_ALLOW_LOW_AAL') {
      if (!value) env.GOTRUE_SESSIONS_ALLOW_LOW_AAL = '15m'
      continue
    }
    if (name === 'EXTERNAL_EMAIL_MAGIC_LINK_DISABLED') {
      env.GOTRUE_EXTERNAL_EMAIL_MAGIC_LINK_ENABLED = String(!value)
      continue
    }
    if (name.endsWith('_CONTENT') || name.includes('_ADDITIONAL_CLIENT_IDS')) continue
    if (name === 'REFRESH_TOKEN_ROTATION_ENABLED') {
      env.GOTRUE_SECURITY_REFRESH_TOKEN_ROTATION_ENABLED = String(value)
      continue
    }
    if (durations.has(name)) {
      if (Number(value) > 0)
        env[`GOTRUE_${name}`] = `${value}${name.startsWith('SESSIONS_') ? 'h' : 's'}`
    } else env[`GOTRUE_${name}`] = String(value)
  }
  for (const name of ['APPLE', 'GOOGLE'] as const) {
    const extra = config[`EXTERNAL_${name}_ADDITIONAL_CLIENT_IDS`]
    if (extra) env[`GOTRUE_EXTERNAL_${name}_CLIENT_ID`] += ',' + extra
  }
  for (const type of EMAIL_TYPES) {
    if (config[`MAILER_TEMPLATES_${type}_CONTENT`])
      env[`GOTRUE_MAILER_TEMPLATES_${type}`] = `${templateBase}/${type.toLowerCase()}`
  }
  return env
}
export function defaultEmailContent(type: EmailType) {
  return type.endsWith('_NOTIFICATION')
    ? '<h2>Openstead account notification</h2><p>A change was made to your account.</p>'
    : type === 'REAUTHENTICATION'
      ? '<h2>Confirm your identity</h2><p>Your code is {{ .Token }}.</p>'
      : '<h2>Openstead</h2><p><a href="{{ .ConfirmationURL }}">Continue to your application</a></p>'
}
export function authConfigResponse(config: ProjectAuthConfig) {
  return {
    ...config,
    ...Object.fromEntries(
      EMAIL_TYPES.flatMap((type) => [
        [
          `MAILER_TEMPLATES_${type}_CONTENT`,
          config[`MAILER_TEMPLATES_${type}_CONTENT`] || defaultEmailContent(type),
        ],
        [
          `MAILER_SUBJECTS_${type}`,
          config[`MAILER_SUBJECTS_${type}`] ||
            'Openstead account ' + type.toLowerCase().replaceAll('_', ' '),
        ],
      ])
    ),
    SAML_ENABLED: false,
    SAML_EXTERNAL_URL: '',
    SAML_ALLOW_ENCRYPTED_ASSERTIONS: false,

    MFA_WEB_AUTHN_ENROLL_ENABLED: false,
    MFA_WEB_AUTHN_VERIFY_ENABLED: false,

    MAILER_SUBJECTS_CUSTOM_CONTENTS: Object.fromEntries(
      EMAIL_TYPES.map((t) => [`MAILER_SUBJECTS_${t}`, Boolean(config[`MAILER_SUBJECTS_${t}`])])
    ),
    MAILER_TEMPLATES_CUSTOM_CONTENTS: Object.fromEntries(
      EMAIL_TYPES.map((t) => [
        `MAILER_TEMPLATES_${t}_CONTENT`,
        Boolean(config[`MAILER_TEMPLATES_${t}_CONTENT`]),
      ])
    ),
  }
}
