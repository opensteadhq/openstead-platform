# Openstead accounts — F001

This TypeScript service connects the original Studio account and organization components to Openstead-owned account data. It does not use the discarded dashboard backend or Supabase's hosted management API.

## Local development

Use Node 26, pnpm 12 and Docker Desktop. From the repository root:

```sh
pnpm install --frozen-lockfile --filter studio... --filter @openstead/platform...
pnpm --filter @openstead/platform run configure
pnpm --filter @openstead/platform run services:up
pnpm --filter @openstead/platform dev
```

In another terminal:

```sh
pnpm --filter studio dev
```

- Dashboard: http://localhost:8082/sign-in
- Account API: http://localhost:8083/health
- Account Auth: http://localhost:9999
- Local email inbox: http://localhost:8025

Create your account through the original signup form, then open its confirmation email in the local inbox. Mailpit captures confirmation, recovery and invitation emails locally; it does not deliver them to external recipients. There is no seeded account or default password.

`configure` creates ignored environment files with random credentials and preserves existing files. Account data persists in the `openstead-accounts` Docker volume. Do not remove that volume unless you intend to erase local accounts and organizations.

## Boundaries and permissions

The upstream Auth service owns account passwords, verification, refresh tokens and recovery. Openstead owns organizations, profiles, memberships, invitations and authorization. These accounts are separate from future customer project Auth instances.

Every protected request verifies its JWT and checks the live Auth session, verified email and MFA requirements. Organization endpoints enforce membership on the server. Owners manage the organization and members; administrators manage non-owner members; developers and read-only members cannot change organization settings or grant access. Members can leave, but an organization must retain an owner. Invitation tokens expire after seven days, are stored hashed, require the invited verified email and can be accepted once.

Original dashboard components, query contracts and role controls remain in use. Openstead logos, neutral icons, animated loader and preserved halftone artwork supply the branding.

## Verification

With the services running:

```sh
pnpm --filter @openstead/platform run typecheck
pnpm --filter @openstead/platform test
pnpm --filter studio exec tsc --noEmit
pnpm --filter studio exec vitest run components/interfaces/Organization/NewOrg/NewOrgForm.platform.test.tsx
```

Integration tests use real local Auth, Postgres and email delivery, create random disposable `@example.test` accounts, and remove those accounts afterward. They cover verification, isolation, invitations, role escalation prevention, last-owner protection, logout revocation and recovery-code replay prevention.

## Next steps

F002 configures external login providers. OAuth and SSO buttons stay disabled until their services and credentials exist. Project provisioning, billing and production deployment are separate inventory items; no projects or subscriptions are fabricated here. This Compose configuration is for local development. Public launch requires production account hosting, external email delivery, provider configuration, backups, abuse controls and operational verification.
