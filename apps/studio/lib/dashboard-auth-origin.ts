// Keep the browser's OAuth verifier and the return URL on the same origin.
export function dashboardAuthOrigin() {
  const configured = process.env.NEXT_PUBLIC_SITE_URL
  if (typeof window === 'undefined') return configured
  const current = window.location.origin
  if (process.env.NEXT_PUBLIC_VERCEL_ENV === 'preview') return current
  const dashboards = ['https://app.openstead.io', 'https://app.openstead.tech']
  return dashboards.includes(configured ?? '') && dashboards.includes(current) ? current : configured
}
