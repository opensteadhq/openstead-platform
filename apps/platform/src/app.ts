import { advancedMetrics } from './project-addon-pricing.ts'
import { cloudflareCachedEgress } from './cloudflare-cached-egress.ts'
import { captureException, startSpan } from '@instatus/otel/node'
import { context, metrics, propagation, SpanStatusCode, trace } from '@opentelemetry/api'
import { attachCliCompatibility } from './cli-compatibility.ts'
import { runtimeRouting } from './runtime-routing.ts'
import { experienceStatus } from './experience-status.ts'
import { support } from './support.ts'
import { notifications } from './notifications.ts'
import { quotaUsageApi } from './quota-usage-api.ts'
import { enforceGatewayQuota } from './quota-worker.ts'
import Stripe from 'stripe'
import { billingWebhooks } from './billing-webhooks.ts'
import { billingApi } from './billing-api.ts'
import './billing-subscriptions.ts'
import './billing-invoices.ts'
import './billing-credits.ts'
import './billing-new-organizations.ts'
import { pipelineUsageApi } from './project-pipeline-usage-api.ts'
import { productionPipelineReady } from './project-pipeline-metering.ts'
import { projectPipelines } from './project-pipelines.ts'
import { projectHealthAdvisors } from './project-health-advisors.ts'
import { projectReportAnalytics } from './project-report-analytics.ts'
import { projectBranches } from './project-branches.ts'
import { projectLogDrains } from './project-log-drains.ts'
import { projectAdvisors } from './project-advisors.ts'
import { marketplace } from './marketplace.ts'
import { projectSigningKeys } from './project-signing-keys.ts'
import { projectServiceLogs, captureGatewayLog } from './project-service-logs.ts'
import { vercelIntegration } from './vercel-integration.ts'
import { projectApiKeys, normalizeProjectKeys } from './project-api-keys.ts'
import { standaloneCompute, standaloneComputeGateway } from './standalone-compute.ts'
import { githubIntegration } from './github-integration.ts'
import { projectDatabaseWebhooks } from './project-database-webhooks.ts'
import { projectEdgeTelemetry } from './project-edge-telemetry.ts'
import { projectEdgeSecrets } from './project-edge-secrets.ts'
import { projectEdgeGateway } from './project-edge-gateway.ts'
import { projectStorageAdvanced } from './project-storage-advanced.ts'
import { projectEdge } from './project-edge.ts'
import { projectRealtime } from './project-realtime.ts'
import { projectRealtimeGateway } from './project-realtime-gateway.ts'
import { projectStorageGateway } from './project-storage-gateway.ts'
import { projectStorage } from './project-storage.ts'
import { projectAuthAnalytics } from './project-auth-analytics.ts'
import { projectGraphql } from './project-graphql.ts'
import { projectAuth } from './project-auth.ts'
import { projectPitr } from './project-pitr.ts'
import { projectBackups } from './project-backups.ts'
import { projectMigrations } from './project-migrations.ts'
import { projectUpgrade } from './project-upgrade.ts'
import { projectConnectionApi } from './project-connection-api.ts'
import { sqlContent } from './sql-content.ts'
import { projectDatabaseConfig } from './project-database-config.ts'
import { projectHa } from './project-ha.ts'
import { projectReplicas } from './project-replicas.ts'
import { projectDisk } from './project-disk.ts'
import { projectCompute } from './project-compute.ts'
import { projectApiConfig } from './project-api-config.ts'
import { projectMcp } from './project-mcp.ts'
import { projectOverview } from './project-overview.ts'
import { projectLifecycle } from './project-lifecycle.ts'
import { projectGateway } from './project-gateway.ts'
import { projects } from './projects.ts'
import { webhooks } from './webhooks.ts'
import { tokens } from './tokens.ts'
import { projectThirdPartyAuth } from './project-third-party-auth.ts'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { ZodError } from 'zod'
import { allowedDashboardOrigins, config } from './config.ts'
import { cli } from './cli.ts'
import { auditDrains } from './audit-drains.ts'
import { organizationAudit } from './audit.ts'
import { accountAudit } from './account-audit.ts'
import { accountDeletion } from './account-deletion.ts'
import { accounts } from './accounts.ts'
import { templates } from './templates.ts'
import { organizations } from './organizations.ts'
import { members } from './members.ts'
import { organizationSecurity } from './organization-security.ts'
import { oauthApps } from './oauth-apps.ts'
import { oauthSecrets } from './oauth-secrets.ts'
import { oauthConsent } from './oauth-consent.ts'
import { oauthProtocol } from './oauth-protocol.ts'
import { permissionRoutes } from './permissions.ts'
import { authenticate, membership, type Env } from './security.ts'
import { sql } from './database.ts'

export const app = new Hono<Env>()
const meter = metrics.getMeter('openstead-platform')
const requestCount = meter.createCounter('http.server.requests')
const requestDuration = meter.createHistogram('http.server.request.duration', { unit: 's' })

app.use('*', (c, next) => {
  const parent = propagation.extract(context.active(), c.req.raw.headers, {
    keys: (headers) => [...headers.keys()],
    get: (headers, key) => headers.get(key) ?? undefined,
  })

  return context.with(parent, () =>
    startSpan({ name: `platform ${c.req.method}` }, async (span) => {
      const started = performance.now()
      try {
        await next()
      } finally {
        const attributes = {
          'http.request.method': c.req.method,
          'http.response.status_code': c.res.status,
        }
        span.setAttributes(attributes)
        if (c.res.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR })
        requestCount.add(1, attributes)
        requestDuration.record((performance.now() - started) / 1000, attributes)
      }
    })
  )
})
app.use('*', (c, next) =>
  bodyLimit({
    maxSize:
      c.req.path === '/platform/internal/cloudflare/cached-egress'
        ? 8 * 1024 * 1024
        : c.req.path === '/integrations/github/webhook'
          ? 1024 * 1024
        : c.req.path.startsWith('/v2/compute-uploads/')
          ? 6 * 1024 * 1024
          : c.req.path.match(/^\/v1\/projects\/[a-f0-9]{20}\/functions\/deploy$/)
            ? 9 * 1024 * 1024
            : c.req.path.match(/^\/project\/[a-f0-9]{20}\/storage\/v1(?:\/|$)/)
              ? 53 * 1024 * 1024
              : c.req.path.startsWith('/platform/pg-meta/') ||
                  c.req.path.match(/^\/platform\/projects\/[^/]+\/content/) ||
                  c.req.path.match(/^\/v1\/projects\/[^/]+\/database\/migrations/)
                ? 2 * 1024 * 1024
                : 64 * 1024,
    onError: (c) => c.json({ message: 'Request is too large.' }, 413),
  })(c, next)
)
const dashboardCors = cors({
  origin: allowedDashboardOrigins,
  allowHeaders: [
    'Authorization',
    'Content-Type',
    'Version',
    'Idempotency-Key',
    'X-Request-Id',
    'traceparent',
    'tracestate',
    'X-Client-Info',
    'x-openstead-query-id',
    'X-Openstead-Monthly-Cents',
    'X-Pg-Application-Name',
    'X-Connection-Encrypted',
    'x-graphql-authorization',
    'X-Supabase-Client-Platform',
    'X-Supabase-Client-Platform-Version',
  ],
  allowMethods: ['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  exposeHeaders: ['X-Total-Count'],
  credentials: true,
})
const dataCors = cors({
  origin: '*',
  allowHeaders: [
    'apikey',
    'authorization',
    'content-type',
    'prefer',
    'range',
    'range-unit',
    'accept-profile',
    'content-profile',
    'x-client-info',
    'x-supabase-api-version',
    'if-match',
    'if-none-match',
    'x-source',
    'x-upsert',
    'cache-control',
    'tus-resumable',
    'upload-length',
    'upload-metadata',
    'upload-offset',
    'upload-concat',
    'x-signature',
  ],
  exposeHeaders: [
    'content-range',
    'range-unit',
    'preference-applied',
    'content-profile',
    'location',
    'etag',
    'upload-offset',
    'upload-length',
    'tus-resumable',
    'tus-version',
    'tus-extension',
    'tus-max-size',
    'cache-control',
  ],
  allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
})
app.use('*', (c, next) =>
  /^\/project\/[a-f0-9]{20}(?:\/replicas\/[a-f0-9]{20})?\/(?:rest|graphql|auth|storage|functions|realtime|compute)\/v1(?:\/|$)/.test(
    c.req.path
  )
    ? c.req.path.includes('/storage/v1')
      ? cors({
          origin: '*',
          allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
          exposeHeaders: [
            'content-range',
            'location',
            'etag',
            'upload-offset',
            'upload-length',
            'tus-resumable',
            'tus-version',
            'tus-extension',
            'tus-max-size',
            'cache-control',
            'content-disposition',
            'x-amz-version-id',
            'x-amz-request-id',
          ],
        })(c, next)
      : dataCors(c, next)
    : dashboardCors(c, next)
)
app.use('*', async (c, next) => {
  const origin = c.req.header('origin')
  if (
    origin &&
    !allowedDashboardOrigins.includes(origin) &&
    !/^\/project\/[a-f0-9]{20}(?:\/replicas\/[a-f0-9]{20})?\/(?:rest|graphql|auth|storage|functions|realtime|compute)\/v1(?:\/|$)/.test(
      c.req.path
    )
  )
    throw new HTTPException(403, { message: 'This origin is not permitted.' })
  await next()
  c.header('Cache-Control', 'no-store')
  c.header('X-Content-Type-Options', 'nosniff')
})
app.use('*', runtimeRouting())
app.use('/project/*', captureGatewayLog)
app.use('/project/*', normalizeProjectKeys)
app.use('/project/*', enforceGatewayQuota)
app.route('/', cloudflareCachedEgress)
app.route('/platform/projects', projectLifecycle)
app.route('/', projectCompute)
app.route('/', projectDisk)
app.route('/', projectReplicas)
app.route('/', projectHa)
app.route('/', projectGraphql)
app.route('/', projectServiceLogs)
app.route('/', projectAuthAnalytics)
app.route('/', projectAuth)
app.route('/', projectThirdPartyAuth)
app.route('/', projectApiConfig)
app.route('/', projectConnectionApi)
app.route('/', projectOverview)
app.route('/', projectMcp)
app.route('/', projectDatabaseConfig)
app.route('/', projectStorageGateway)
app.route('/', projectEdgeGateway)
app.route('/', projectEdge)
app.route('/', projectRealtime)
app.route('/', projectRealtimeGateway)
app.route('/', projectStorageAdvanced)
app.route('/', projectStorage)
app.route('/', projectApiKeys)
app.route('/', projectGateway)
app.route('/auth-templates', templates)
app.get('/health', async (c) => {
  await sql`select 1`
  const revision = process.env.RENDER_GIT_COMMIT || process.env.OPENSTEAD_RUNTIME_REVISION
  c.header('Cache-Control', 'no-store')
  return c.json({
    status: 'healthy',
    service: 'openstead-accounts',
    revision: revision && /^[a-f0-9]{40}$/.test(revision) ? revision : undefined,
  })
})
app.get('/platform/telemetry/feature-flags', (c) => c.json({}))
app.post('/platform/telemetry/feature-flags/track', (c) => c.json({ accepted: false }))
app.post('/platform/telemetry/identify', (c) => c.json({ accepted: false }))
app.get('/platform/stripe/invoices/overdue', authenticate, (c) => c.json([]))
app.post('/platform/telemetry/reset', (c) => {
  c.header('Set-Cookie', 'openstead.telemetry=; Max-Age=0; Path=/; SameSite=Lax')
  return c.json({ accepted: true })
})
app.post('/platform/telemetry/event', (c) => c.json({ accepted: false }))
app.all('/platform/stripe/projects/provisioning/account_requests/*', authenticate, (c) =>
  c.json(
    {
      message:
        'Stripe Projects partner onboarding is not configured for Openstead. Use the normal Openstead sign-in page.',
    },
    501
  )
)
app.route('/platform/cli', cli)
app.route('/platform', accounts)
app.route('/platform', tokens)
app.route('/platform', accountAudit)
app.route('/', support)
app.route('/platform', accountDeletion)
app.route('/platform', oauthConsent)
app.route('/v1/oauth', oauthProtocol)
app.route('/', standaloneCompute)
app.route('/v2', webhooks)
app.route('/platform/profile/permissions', permissionRoutes)
app.route('/platform/organizations', organizationAudit)
app.route('/platform/organizations', auditDrains)
app.route('/platform/organizations', members)
app.route('/platform/organizations', organizationSecurity)
app.route('/platform/organizations', oauthApps)
app.route('/platform/organizations', oauthSecrets)
app.route('/', billingWebhooks)
app.route('/', billingApi)
app.route('/', quotaUsageApi)
app.route('/', pipelineUsageApi)
app.route('/platform/organizations', organizations)
app.route('/platform/projects', sqlContent)
app.route('/platform/projects', projects)
app.route('/', experienceStatus)
app.route('/', notifications)
app.get('/platform/organizations/:slug/entitlements', authenticate, async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'))
  if (org.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  return c.json({
    entitlements: [
      advancedMetrics(org.billing_plan),
      {
        feature: { key: 'branching_limit', type: 'numeric' },
        hasAccess: true,
        type: 'numeric',
        config: { enabled: true, value: 2, unlimited: false, unit: 'branches' },
      },
      {
        feature: { key: 'storage.max_file_size', type: 'numeric' },
        hasAccess: true,
        type: 'numeric',
        config: { enabled: true, value: 52428800, unlimited: false, unit: 'bytes' },
      },
      {
        feature: { key: 'auth.hooks', type: 'set' },
        hasAccess: true,
        type: 'set',
        config: {
          enabled: true,
          set: [
            'HOOK_SEND_SMS',
            'HOOK_SEND_EMAIL',
            'HOOK_CUSTOM_ACCESS_TOKEN',
            'HOOK_MFA_VERIFICATION_ATTEMPT',
            'HOOK_PASSWORD_VERIFICATION_ATTEMPT',
            'HOOK_BEFORE_USER_CREATED',
          ],
        },
      },
      {
        feature: { key: 'replication.etl', type: 'boolean' },
        hasAccess: config.NODE_ENV !== 'production' || productionPipelineReady(),
        type: 'boolean',
        config: { enabled: config.NODE_ENV !== 'production' || productionPipelineReady() },
      },
      ...[
        'storage.max_file_size.configurable',
        'storage.image_transformations',
        'auth.user_sessions',
        'auth.mfa_phone',
        'auth.mfa_enhanced_security',
        'auth.performance_settings',
        'integrations.github_connections',
      ].map((key) => ({
        feature: { key, type: 'boolean' },
        hasAccess: true,
        type: 'boolean',
        config: { enabled: true },
      })),
      {
        feature: { key: 'pitr.available_variants', type: 'set' },
        hasAccess: true,
        type: 'set',
        config: { enabled: true, set: ['pitr_7', 'pitr_14', 'pitr_28'] },
      },
      {
        feature: { key: 'backup.retention_days', type: 'numeric' },
        hasAccess: true,
        type: 'numeric',
        config: { enabled: true, value: 7, unlimited: false, unit: 'days' },
      },
      {
        feature: { key: 'backup.restore_to_new_project', type: 'boolean' },
        hasAccess: true,
        type: 'boolean',
        config: { enabled: true },
      },
      {
        feature: { key: 'project_pausing', type: 'boolean' },
        hasAccess: true,
        type: 'boolean',
        config: { enabled: true },
      },
      {
        feature: { key: 'log_drains', type: 'boolean' },
        hasAccess: true,
        type: 'boolean',
        config: { enabled: true },
      },
      {
        feature: { key: 'audit_log_drains', type: 'boolean' },
        hasAccess: true,
        type: 'boolean',
        config: { enabled: true },
      },
      {
        feature: { key: 'security.audit_logs_days', type: 'numeric' },
        hasAccess: true,
        type: 'numeric',
        config: { enabled: true, value: 30, unlimited: false, unit: 'days' },
      },
      {
        feature: { key: 'security.enforce_mfa', type: 'boolean' },
        hasAccess: true,
        type: 'boolean',
        config: { enabled: true },
      },
    ],
  })
})
app.route('/', projectEdgeSecrets)
app.route('/', standaloneComputeGateway)
app.route('/', githubIntegration)
app.route('/', vercelIntegration)
app.route('/', projectSigningKeys)
app.route('/', marketplace)
app.route('/', projectBranches)
app.route('/', projectLogDrains)
app.route('/', projectPipelines)
app.route('/', projectAdvisors)
app.route('/', projectHealthAdvisors)
app.route('/', projectEdgeTelemetry)
app.route('/', projectDatabaseWebhooks)
app.route('/', projectPitr)
app.route('/', projectBackups)
app.route('/', projectMigrations)
app.route('/', projectReportAnalytics)
app.route('/', projectUpgrade)
app.route(
  '/',
  attachCliCompatibility(async (request) => app.fetch(request))
)
app.notFound((c) => c.json({ message: 'This Openstead operation is not available yet.' }, 404))
app.onError((error, c) => {
  if (error instanceof SyntaxError) return c.json({ message: 'Send a valid JSON request.' }, 400)
  if (error instanceof ZodError)
    return c.json(
      {
        message: 'Check the supplied fields.',
        errors: error.flatten().fieldErrors,
      },
      400
    )
  if (error instanceof Stripe.errors.StripeError) {
    const status =
      error.type === 'StripeCardError'
        ? 402
        : error.type === 'StripeInvalidRequestError'
          ? 400
          : 503
    return c.json(
      {
        message:
          error.type === 'StripeCardError'
            ? 'Payment failed. Check your payment method or use another card.'
            : error.type === 'StripeInvalidRequestError'
              ? 'Check the billing details and try again.'
              : 'Billing could not connect to the payment provider. Try again shortly.',
      },
      status
    )
  }
  if (error instanceof HTTPException) return c.json({ message: error.message }, error.status)
  // Error messages from downstream services can contain account or database data.
  const report = new Error('Account operation failed')
  report.name = error.name
  trace.getActiveSpan()?.recordException(report)
  captureException(report)
  console.error('Account operation failed', error instanceof Error ? error.name : 'UnknownError')
  return c.json(
    {
      message: 'Openstead could not complete this operation. Please try again.',
    },
    500
  )
})
