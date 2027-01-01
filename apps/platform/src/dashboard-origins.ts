// Only enable the second production host while both domains are under our control.
export function dashboardOrigins(site: string, dualDomain = false): string[] {
  const origin = new URL(site).origin
  const pair = ['https://app.openstead.tech', 'https://app.openstead.io']
  return dualDomain && pair.includes(origin) ? pair : [origin]
}
