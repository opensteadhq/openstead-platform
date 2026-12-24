export const LOCAL_BILLING_VERIFICATION =
  process.env.NODE_ENV === 'development' &&
  process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true'
