import { useQuery } from '@tanstack/react-query'
import {
  ActivityIcon,
  BoxIcon,
  CreditCardIcon,
  ChevronLeftIcon,
  GitBranchIcon,
  GlobeIcon,
  LayoutDashboardIcon,
  RocketIcon,
  SettingsIcon,
  TerminalIcon,
  KeyRoundIcon,
} from 'lucide-react'
import { useState } from 'react'
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  cn,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuItem,
  sidebarMenuButtonVariants,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from 'ui'
import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'

import { ApplicationDetail, DeploymentTable } from './ApplicationDetail'
import { DeploySubscription } from './DeploySubscription'
import { initialApplications, type Application } from './DeployTypes'
import { NewApplicationDialog } from './NewApplicationDialog'
import { RequestsByCountryMapRenderer } from '@/components/interfaces/Reports/renderers/ApiRenderers'
import { DeployIcon } from '@/components/ui/DeployIcon'
import { get, post, handleError } from '@/data/fetchers'

const organizationPages = [
  { title: 'Overview', icon: LayoutDashboardIcon },
  { title: 'Applications', icon: BoxIcon },
  { title: 'Deployments', icon: RocketIcon },
  { title: 'Domains', icon: GlobeIcon },
  { title: 'Observability', icon: ActivityIcon },
  { title: 'Billing', icon: CreditCardIcon },
  { title: 'Settings', icon: SettingsIcon },
]
const applicationPages = [
  { title: 'Overview', icon: LayoutDashboardIcon },
  { title: 'Deployments', icon: RocketIcon },
  { title: 'Logs', icon: TerminalIcon },
  { title: 'Domains', icon: GlobeIcon },
  { title: 'Environment variables', icon: KeyRoundIcon },
  { title: 'Metrics', icon: ActivityIcon },
  { title: 'Settings', icon: SettingsIcon },
]

export function DeployPage({
  isPreview = false,
  orgSlug,
}: {
  isPreview?: boolean
  orgSlug?: string
}) {
  const [previewApplications, setApplications] = useState<Application[]>([])
  const query = useQuery({
    queryKey: ['deploy-applications', orgSlug],
    enabled: !!orgSlug,
    queryFn: async ({ signal }) => {
      const { data, error } = await get('/platform/organizations/{slug}/deploy/applications', {
        params: { path: { slug: orgSlug! } },
        signal,
      })
      if (error) handleError(error)
      return data
    },
  })
  const applications = orgSlug ? (query.data?.applications ?? []) : previewApplications
  const [page, setPage] = useState('Overview')
  const [selectedId, setSelectedId] = useState<string>()
  const selected = applications.find((app) => app.id === selectedId)
  const deployments = applications.flatMap((app) => app.deployments)
  const openApplication = (id: string, next = 'Overview') => {
    setSelectedId(id)
    setPage(next)
  }
  const importButton = (
    <NewApplicationDialog
      onImport={
        orgSlug
          ? async (body) => {
              const { error } = await post('/platform/organizations/{slug}/deploy/applications', {
                params: { path: { slug: orgSlug } },
                body,
              })
              if (error) handleError(error)
              await query.refetch()
              setPage('Overview')
            }
          : undefined
      }
      onCreate={(app) => {
        setApplications((current) => [...current, app])
        setPage('Overview')
      }}
    />
  )

  return (
    <div className="flex flex-col md:flex-row min-h-full">
      <aside className="w-full md:w-60 md:shrink-0 border-b md:border-b-0 md:border-r bg-studio">
        <div className="flex items-center gap-3 border-b px-5 py-4 font-medium">
          <DeployIcon size={22} />
          {selected?.name ?? 'Deploy'}
        </div>
        <SidebarGroup>
          {selected && (
            <Button
              variant="text"
              icon={<ChevronLeftIcon />}
              onClick={() => {
                setSelectedId(undefined)
                setPage('Applications')
              }}
            >
              All applications
            </Button>
          )}
          <SidebarGroupLabel>{selected ? 'Application' : 'Manage'}</SidebarGroupLabel>
          <SidebarMenu className="flex-row flex-wrap md:flex-col">
            {(selected ? applicationPages : organizationPages).map(({ title, icon: Icon }) => (
              <SidebarMenuItem key={title} className="md:w-full">
                <button
                  type="button"
                  data-active={page === title}
                  className={cn(sidebarMenuButtonVariants({ hasIcon: true }), 'w-full')}
                  onClick={() => setPage(title)}
                >
                  <Icon size={16} />
                  {title}
                </button>
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        </SidebarGroup>
      </aside>
      <main className="min-w-0 flex-1">
        {selected ? (
          <PageContainer size="large" className="py-8">
            <ApplicationDetail
              key={selected.id}
              app={selected}
              readOnly={!!orgSlug}
              tab={page}
              setTab={setPage}
              onUpdate={(app) =>
                !orgSlug &&
                setApplications((current) =>
                  current.map((item) => (item.id === app.id ? app : item))
                )
              }
              onBack={() => {
                setSelectedId(undefined)
                setPage('Applications')
              }}
            />
          </PageContainer>
        ) : (
          <>
            <PageHeader size="large">
              <PageHeaderMeta>
                <PageHeaderSummary>
                  <PageHeaderTitle>
                    {applications.length || page === 'Billing' ? page : 'Deploy'}
                  </PageHeaderTitle>
                  <PageHeaderDescription>
                    {applications.length
                      ? 'Manage your applications and releases.'
                      : 'Managed application hosting'}
                  </PageHeaderDescription>
                </PageHeaderSummary>
              </PageHeaderMeta>
            </PageHeader>
            <PageContainer size="large" className="py-6 space-y-6">
              {orgSlug && query.isError && (
                <p role="alert" className="text-sm text-destructive">
                  Unable to load applications.{' '}
                  <Button onClick={() => query.refetch()}>Retry</Button>
                </p>
              )}
              {orgSlug && query.isPending && (
                <p className="text-sm text-foreground-light">Loading applications…</p>
              )}
              {!applications.length && page !== 'Billing' ? (
                <Card>
                  <CardContent className="py-12 md:py-20">
                    <div className="max-w-xl mx-auto flex flex-col items-center text-center gap-5">
                      <DeployIcon size={48} />
                      <div>
                        <h2 className="text-2xl font-medium">Deploy your first application</h2>
                        <p className="mt-3 text-foreground-light text-sm">
                          Connect your GitHub repository to build, deploy, and manage your
                          application on Openstead.
                        </p>
                      </div>
                      {importButton}
                      <div className="grid gap-5 sm:grid-cols-3 text-left pt-6 border-t w-full">
                        <div>
                          <GitBranchIcon size={20} />
                          <h3 className="mt-2 font-medium text-sm">Connect GitHub</h3>
                          <p className="text-sm text-foreground-light mt-1">
                            Import a repository using the Openstead GitHub App.
                          </p>
                        </div>
                        <div>
                          <RocketIcon size={20} />
                          <h3 className="mt-2 font-medium text-sm">Build and release</h3>
                          <p className="text-sm text-foreground-light mt-1">
                            Configure your framework and production branch.
                          </p>
                        </div>
                        <div>
                          <GlobeIcon size={20} />
                          <h3 className="mt-2 font-medium text-sm">Go live</h3>
                          <p className="text-sm text-foreground-light mt-1">
                            Manage domains, releases and application health.
                          </p>
                        </div>
                      </div>
                      {isPreview && (
                        <Button
                          variant="text"
                          onClick={() => {
                            setApplications(initialApplications)
                            setPage('Overview')
                          }}
                        >
                          Explore sample workspace
                        </Button>
                      )}
                    </div>
                  </CardContent>
                </Card>
              ) : (
                <>
                  {page === 'Overview' && (
                    <>
                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <h2 className="text-lg font-medium">Applications</h2>
                          <p className="text-sm text-foreground-light">
                            Production environments and connected repositories
                          </p>
                        </div>
                        {importButton}
                      </div>
                      <Card>
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>Application</TableHead>
                              <TableHead>Production</TableHead>
                              <TableHead>Repository</TableHead>
                              <TableHead />
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {applications.map((app) => (
                              <TableRow key={app.id}>
                                <TableCell>
                                  <Button variant="text" onClick={() => openApplication(app.id)}>
                                    {app.name}
                                  </Button>
                                  <div className="text-xs text-foreground-light">
                                    {app.framework} · {app.region}
                                  </div>
                                </TableCell>
                                <TableCell>
                                  <Badge
                                    variant={
                                      app.deployments.find(
                                        (d) =>
                                          d.environment === 'Production' && d.status === 'Ready'
                                      )
                                        ? 'success'
                                        : 'warning'
                                    }
                                  >
                                    {app.deployments.find(
                                      (d) => d.environment === 'Production' && d.status === 'Ready'
                                    )
                                      ? 'Ready'
                                      : 'Pending'}
                                  </Badge>
                                </TableCell>
                                <TableCell>
                                  <span className="flex items-center gap-2">
                                    <GitBranchIcon size={14} />
                                    {app.repository}
                                  </span>
                                  <span className="text-xs text-foreground-light">
                                    {app.branch}
                                  </span>
                                </TableCell>
                                <TableCell>
                                  <Button onClick={() => openApplication(app.id)}>Manage</Button>
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </Card>

                      <div className="grid gap-4 sm:grid-cols-3">
                        {[
                          ['Applications', applications.length],
                          ['Deployments', deployments.length],
                          [
                            'Ready releases',
                            deployments.filter((d) => d.status === 'Ready').length,
                          ],
                        ].map(([label, count]) => (
                          <Card key={label}>
                            <CardHeader>
                              <CardTitle>{label}</CardTitle>
                            </CardHeader>
                            <CardContent className="text-2xl">{count}</CardContent>
                          </Card>
                        ))}
                      </div>
                      <Card>
                        <CardHeader>
                          <CardTitle>Application regions</CardTitle>
                          <p className="text-sm text-foreground-light">
                            US East · Northern Virginia
                          </p>
                        </CardHeader>
                        <RequestsByCountryMapRenderer
                          title="Application regions"
                          isLoading={false}
                          renderer={() => null}
                          data={[{ country: 'US', count: applications.length }]}
                          valueLabel="applications"
                        />
                        <CardContent>
                          <Badge variant="success">{applications.length} applications</Badge>
                        </CardContent>
                      </Card>
                      <Card>
                        <CardHeader>
                          <CardTitle>Recent deployments</CardTitle>
                        </CardHeader>
                        <DeploymentTable
                          deployments={deployments.slice(0, 5)}
                          onSelect={(deployment) => {
                            const app = applications.find((item) =>
                              item.deployments.some((d) => d.id === deployment.id)
                            )
                            if (app) openApplication(app.id, 'Deployments')
                          }}
                        />
                      </Card>
                    </>
                  )}
                  {page === 'Applications' && (
                    <>
                      <div className="flex justify-end">{importButton}</div>
                      <Card>
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>Application</TableHead>
                              <TableHead>Repository</TableHead>
                              <TableHead>Framework</TableHead>
                              <TableHead>Status</TableHead>
                              <TableHead />
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {applications.map((app) => (
                              <TableRow key={app.id}>
                                <TableCell>{app.name}</TableCell>
                                <TableCell>{app.repository}</TableCell>
                                <TableCell>{app.framework}</TableCell>
                                <TableCell>
                                  <Badge>{app.deployments[0]?.status ?? 'Not deployed'}</Badge>
                                </TableCell>
                                <TableCell>
                                  <Button onClick={() => openApplication(app.id)}>Manage</Button>
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </Card>
                    </>
                  )}
                  {page === 'Deployments' && (
                    <Card>
                      <DeploymentTable
                        deployments={deployments}
                        onSelect={(deployment) => {
                          const app = applications.find((item) =>
                            item.deployments.some((d) => d.id === deployment.id)
                          )
                          if (app) openApplication(app.id, 'Deployments')
                        }}
                      />
                    </Card>
                  )}
                  {page === 'Domains' && (
                    <Card>
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Domain</TableHead>
                            <TableHead>Application</TableHead>
                            <TableHead>Verification</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {applications.flatMap((app) =>
                            app.domains.map((domain) => (
                              <TableRow key={domain}>
                                <TableCell>{domain}</TableCell>
                                <TableCell>
                                  <Button
                                    variant="text"
                                    onClick={() => openApplication(app.id, 'Domains')}
                                  >
                                    {app.name}
                                  </Button>
                                </TableCell>
                                <TableCell>
                                  <Badge variant="warning">Pending</Badge>
                                </TableCell>
                              </TableRow>
                            ))
                          )}
                        </TableBody>
                      </Table>
                    </Card>
                  )}
                  {page === 'Billing' && (
                    <DeploySubscription
                      orgSlug={orgSlug}
                      applicationLimit={query.data?.application_limit}
                    />
                  )}
                  {['Observability', 'Settings'].includes(page) && (
                    <Card>
                      <CardHeader>
                        <CardTitle>
                          {page === 'Settings' ? 'Application configuration' : 'Applications'}
                        </CardTitle>
                      </CardHeader>
                      <CardContent className="space-y-3">
                        {applications.map((app) => (
                          <div
                            key={app.id}
                            className="flex items-center justify-between border-b pb-3"
                          >
                            <span>{app.name}</span>
                            <Button
                              onClick={() =>
                                openApplication(app.id, page === 'Settings' ? 'Settings' : 'Logs')
                              }
                            >
                              View {page.toLowerCase()}
                            </Button>
                          </div>
                        ))}
                      </CardContent>
                    </Card>
                  )}
                  <p className="text-xs text-foreground-muted">
                    Preview workspace · deployment infrastructure is not connected.
                  </p>
                </>
              )}
            </PageContainer>
          </>
        )}
      </main>
    </div>
  )
}
