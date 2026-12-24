const ENV_VAR_KEYS = {
  NEXT_PUBLIC_OPENSTEAD_URL: { key: 'NEXT_PUBLIC_OPENSTEAD_URL', type: 'plain' },
  NEXT_PUBLIC_OPENSTEAD_PUBLISHABLE_KEY: { key: 'NEXT_PUBLIC_OPENSTEAD_PUBLISHABLE_KEY', type: 'plain' },
} as const

export const ENV_VAR_RAW_KEYS = Object.values(ENV_VAR_KEYS).map((x) => x.key)
