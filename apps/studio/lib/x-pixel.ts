import { hasConsented, useConsentState } from 'common'
import { useEffect } from 'react'

import { IS_PLATFORM } from '@/lib/constants'

type PixelWindow = Window & {
  twq?: (command: 'event', id: string, params: Record<string, unknown>) => void
}

const baseCode = `!function(e,t,n,s,u,a){e.twq||(s=e.twq=function(){s.exe?s.exe.apply(s,arguments):s.queue.push(arguments);
},s.version='1.1',s.queue=[],u=t.createElement(n),u.async=!0,u.src='https://static.ads-twitter.com/uwt.js',
a=t.getElementsByTagName(n)[0],a.parentNode.insertBefore(u,a))}(window,document,'script');
twq('config','qmxyf');`

function canTrack() {
  if (typeof window === 'undefined' || !accepted()) return false
  if ('globalPrivacyControl' in navigator && navigator.globalPrivacyControl) return false
  // X reads the page URL. Never initialise it on a credential-bearing link.
  const url = new URL(window.location.href)
  return (
    !url.hash.includes('=') &&
    !/\/(?:auth\/)?callback(?:\/|$)/i.test(url.pathname) &&
    !Array.from(url.searchParams.keys()).some((key) =>
      /token|secret|password|email|^code$|^auth_id$|^key$/i.test(key)
    )
  )
}

function send(id: string, params: Record<string, unknown>) {
  try {
    const pixel = (window as PixelWindow).twq
    if (!pixel || !canTrack()) return false
    pixel('event', id, { conversion_id: params.conversion_id ?? crypto.randomUUID(), ...params })
    return true
  } catch {
    // A blocked pixel must never interrupt the user's action.
    return false
  }
}

export function prepareXSignup() {
  const id = canTrack() && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : undefined
  return {
    id,
    confirmed() {
      if (id) send('tw-qmxyf-qmxyh', { status: 'success', conversion_id: id })
    },
  }
}

export function xPurchaseConsent() {
  return canTrack() ? { xAdsConsent: true } : {}
}

function accepted() {
  return IS_PLATFORM && hasConsented()
}

export function XPixel() {
  const { hasAccepted } = useConsentState()
  useEffect(() => {
    if (!hasAccepted || !canTrack() || document.getElementById('openstead-x-pixel')) return
    const script = document.createElement('script')
    script.id = 'openstead-x-pixel'
    script.textContent = baseCode
    document.head.appendChild(script)
  }, [hasAccepted])
  return null
}

const reported = new Set<string>()

// Openstead bills in USD. Never infer a charge from a plan choice or a preview.
export function trackXPurchase(id: string, cents: number, currency: string, product: string) {
  if (!id || !Number.isSafeInteger(cents) || cents <= 0 || currency !== 'usd' || reported.has(id))
    return
  if (
    send('tw-qmxyf-qmxyg', {
      conversion_id: id,
      value: cents / 100,
      currency: currency.toUpperCase(),
      contents: [{ content_name: product, num_items: 1 }],
    })
  )
    reported.add(id)
}

// Older API deployments and unpaid responses have no receipt.
export function trackXReceipt(response: unknown) {
  if (!response || typeof response !== 'object' || !('purchase' in response)) return
  const receipt = response.purchase
  if (!receipt || typeof receipt !== 'object') return
  if (
    'id' in receipt &&
    typeof receipt.id === 'string' &&
    'amount' in receipt &&
    typeof receipt.amount === 'number' &&
    'currency' in receipt &&
    typeof receipt.currency === 'string' &&
    'product' in receipt &&
    typeof receipt.product === 'string'
  ) {
    trackXPurchase(receipt.id, receipt.amount, receipt.currency, receipt.product)
  }
}
