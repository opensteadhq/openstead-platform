import { LOCAL_STORAGE_KEYS, safeLocalStorage } from 'common'
import { toast } from 'sonner'

import { get, handleError } from '@/data/fetchers'

const GITHUB_INTEGRATION_APP_NAME =
  process.env.NEXT_PUBLIC_GITHUB_INTEGRATION_APP_NAME || 'openstead-cloud'
export const GITHUB_INTEGRATION_INSTALLATION_URL = `https://github.com/apps/${GITHUB_INTEGRATION_APP_NAME}/installations/new`
export const GITHUB_INTEGRATION_REVOKE_AUTHORIZATION_URL =
  'https://github.com/settings/installations'

export function openInstallGitHubIntegrationWindow(
  type: 'install' | 'authorize',
  closeCallback?: () => void
) {
  const w = 600
  const h = 800

  const dualScreenLeft = window.screenLeft !== undefined ? window.screenLeft : window.screenX
  const dualScreenTop = window.screenTop !== undefined ? window.screenTop : window.screenY

  const width = window.innerWidth
    ? window.innerWidth
    : document.documentElement.clientWidth
      ? document.documentElement.clientWidth
      : screen.width
  const height = window.innerHeight
    ? window.innerHeight
    : document.documentElement.clientHeight
      ? document.documentElement.clientHeight
      : screen.height

  const windowUrl = type === 'install' ? GITHUB_INTEGRATION_INSTALLATION_URL : 'about:blank'

  const systemZoom = width / window.screen.availWidth
  const left = (width - w) / 2 / systemZoom + dualScreenLeft
  const top = (height - h) / 2 / systemZoom + dualScreenTop
  const newWindow = window.open(
    windowUrl,
    'GitHub',
    `scrollbars=yes,resizable=no,status=no,location=no,toolbar=no,menubar=no,
     width=${w / systemZoom}, 
     height=${h / systemZoom}, 
     top=${top}, 
     left=${left}
     `
  )
  if (!newWindow) {
    toast.error('Allow pop-ups to connect your GitHub account.')
    return
  }
  if (newWindow) {
    if (type === 'authorize') {
      void get('/platform/integrations/github/configuration', { params: { path: {} } })
        .then(({ data, error }) => {
          if (error) handleError(error)
          if (!data) throw new Error('GitHub integration is not configured.')
          safeLocalStorage.setItem(LOCAL_STORAGE_KEYS.GITHUB_AUTHORIZATION_STATE, data.state)
          newWindow.location.href = data.authorize_url
        })
        .catch((error: unknown) => {
          newWindow.close()
          toast.error(
            error instanceof Error ? error.message : 'GitHub authorization could not start.'
          )
        })
    }
    if (closeCallback) {
      // Poll to check if window is closed
      const checkClosed = setInterval(() => {
        if (newWindow.closed) {
          clearInterval(checkClosed)
          closeCallback()
        }
      }, 500) // Check every 500ms

      // Add a timeout to prevent infinite polling
      setTimeout(() => {
        clearInterval(checkClosed)
      }, 300000) // 5 minutes timeout
    }
    newWindow.focus()
  }
}

export const getGitHubProfileImgUrl = (username: string) => {
  return `https://github.com/${username}.png?size=96`
}
