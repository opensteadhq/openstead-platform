import { QueryClient } from '@tanstack/react-query'
import { createRootRoute, createRoute } from '@tanstack/react-router'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { platformComponents } from 'api-types'
import { HttpResponse } from 'msw'
import { beforeEach, expect, test } from 'vitest'

import { SecuritySettings } from './SecuritySettings'
import { createMockOrganizationResponse } from '@/tests/helpers'
import { createMockAuthContext } from '@/tests/lib/auth-helpers'
import { addAPIMock, type APIErrorBody } from '@/tests/lib/msw'
import { mockPermissions } from '@/tests/lib/msw-permissions'
import { allPermissionsFor } from '@/tests/lib/permissions-fixtures'
import { createMockProfileContext } from '@/tests/lib/profile-helpers'
import { renderRoute } from '@/tests/lib/route-render'

const slug = 'security-org'
let enforced = false
let hasMfa = true
let rejectSave = false
let failEntitlements = false
let writes = 0

beforeEach(() => {
  enforced = false
  hasMfa = true
  rejectSave = false
  failEntitlements = false
  writes = 0
  mockPermissions(allPermissionsFor([slug]))
  addAPIMock({
    method: 'get',
    path: '/platform/organizations',
    response: () =>
      HttpResponse.json<platformComponents['schemas']['OrganizationResponse_Output'][]>([
        createMockOrganizationResponse({ slug }),
      ]),
  })
  addAPIMock({
    method: 'get',
    path: '/platform/organizations/:slug/members/invitations',
    response: () =>
      HttpResponse.json<platformComponents['schemas']['InvitationResponse_Output']>({
        invitations: [],
      }),
  })
  addAPIMock({
    method: 'get',
    path: '/platform/organizations/:slug',
    response: () =>
      HttpResponse.json<platformComponents['schemas']['OrganizationSlugResponse_Output']>({
        ...createMockOrganizationResponse({ slug }),
        organization_contacts: { security: null, abuse: null },
        created_at: new Date().toISOString(),
        has_oriole_project: false,
        is_trusted_partner: false,
      }),
  })
  addAPIMock({
    method: 'get',
    path: '/platform/organizations/:slug/entitlements',
    response: () =>
      failEntitlements
        ? HttpResponse.json<APIErrorBody>(
            { message: 'Security access could not be loaded' },
            { status: 403 }
          )
        : HttpResponse.json<platformComponents['schemas']['ListEntitlementsResponse_Output']>({
            entitlements: [
              {
                feature: { key: 'security.enforce_mfa', type: 'boolean' },
                type: 'boolean',
                hasAccess: true,
                config: { enabled: true },
              },
            ],
          }),
  })
  addAPIMock({
    method: 'get',
    path: '/platform/organizations/:slug/members',
    response: () =>
      HttpResponse.json<platformComponents['schemas']['Member_Output'][]>([
        {
          gotrue_id: 'owner',
          primary_email: 'test@example.com',
          username: 'test',
          role_ids: [1],
          mfa_enabled: hasMfa,
          is_sso_user: false,
          metadata: {},
          avatar_url: null,
        },
      ]),
  })
  addAPIMock({
    method: 'get',
    path: '/platform/organizations/:slug/members/mfa/enforcement',
    response: () =>
      HttpResponse.json<platformComponents['schemas']['MfaStatusResponse_Output']>({ enforced }),
  })
  addAPIMock({
    method: 'patch',
    path: '/platform/organizations/:slug/members/mfa/enforcement',
    response: async ({ request }) => {
      writes++
      if (rejectSave) return HttpResponse.json({ message: 'Save rejected' }, { status: 403 })
      const body = (await request.json()) as { enforced: boolean }
      enforced = body.enforced
      return HttpResponse.json<platformComponents['schemas']['MfaStatusResponse_Output']>({
        enforced,
      })
    },
  })
})

async function renderSecurity() {
  const route = createRoute({
    getParentRoute: () => createRootRoute(),
    path: 'security',
    component: SecuritySettings,
  })
  return renderRoute(route, {
    routeId: '/org/$slug/security',
    url: `/org/${slug}/security`,
    authContext: createMockAuthContext(),
    profileContext: createMockProfileContext(),
    queryClient: new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    }),
  })
}

test('save and cancel use persisted policy and successful save clears dirty state', async () => {
  await renderSecurity()
  const control = await screen.findByRole('switch', { name: 'Require MFA to access organization' })
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  fireEvent.click(control)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(control).not.toBeChecked()
  fireEvent.click(control)
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(writes).toBe(1))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled())
  expect(control).toBeChecked()
  expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
})

test('rejected save restores saved switch value', async () => {
  rejectSave = true
  await renderSecurity()
  const control = await screen.findByRole('switch')
  fireEvent.click(control)
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(writes).toBe(1))
  await waitFor(() => expect(control).not.toBeChecked())
  expect(enforced).toBe(false)
})

test('owner without personal MFA receives original setup action instead of a policy switch', async () => {
  hasMfa = false
  await renderSecurity()
  expect(await screen.findByRole('link', { name: 'Set up MFA' })).toHaveAttribute(
    'href',
    '/account/security'
  )
  expect(screen.queryByRole('switch')).not.toBeInTheDocument()
})

test('failed entitlements show an error rather than an upgrade notice', async () => {
  failEntitlements = true
  await renderSecurity()
  expect(await screen.findByText('Failed to retrieve security access')).toBeInTheDocument()
  expect(
    screen.queryByText('Organization MFA enforcement is not available on Free Plan')
  ).not.toBeInTheDocument()
})

test('missing read permission does not leave a disabled query loading indefinitely', async () => {
  mockPermissions({ organizations: [{ slug, role: 'readonly', permissions: [], projects: [] }] })
  await renderSecurity()
  expect(
    await screen.findByText(
      'You need additional permissions to view organization security settings'
    )
  ).toBeInTheDocument()
  expect(screen.queryByRole('switch')).not.toBeInTheDocument()
})

test('read-only permission permits inspecting policy but never changing it', async () => {
  mockPermissions({
    organizations: [
      { slug, role: 'readonly', permissions: ['organization_config_read'], projects: [] },
    ],
  })
  await renderSecurity()
  expect(await screen.findByRole('switch')).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  expect(writes).toBe(0)
})
