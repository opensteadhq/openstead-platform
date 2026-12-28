import { useNavigate } from '@tanstack/react-router'
import {
  ArrowLeftIcon,
  GitBranchIcon,
  GlobeIcon,
  PlusIcon,
  MenuIcon,
  RocketIcon,
  ServerIcon,
} from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { ComposableMap, Marker, ZoomableGroup } from 'react-simple-maps'
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  GithubIcon,
  Input,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from 'ui'
import { EmptyStatePresentational } from 'ui-patterns/EmptyStatePresentational'
import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderAside,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'

import { DeployImport, type ImportValues } from './DeployImport'
import { deployHref, generateDeployMenu, type DeploySearch } from './DeployNavigation'
import { InfrastructureMapGeographies } from '@/components/interfaces/Settings/Infrastructure/InfrastructureConfiguration/InfrastructureMapGeographies'
import { ProductMenuBar } from '@/components/layouts/Navigation/ProductMenuBar'
import { DeployIcon } from '@/components/ui/DeployIcon'
import { DynamicLink } from '@/components/ui/DynamicLink'
import { ProductMenu } from '@/components/ui/ProductMenu'
import { ResourceItem } from '@/components/ui/Resource/ResourceItem'
import { ResourceList } from '@/components/ui/Resource/ResourceList'

type Application = ImportValues & {
  id: string
  status: 'Ready' | 'Pending'
  production?: { commit: string; created: string; url: string }
}
const sampleApplication: Application = {
  id: 'storefront',
  name: 'storefront',
  repositoryId: 'sample',
  repositoryName: 'example/storefront',
  installationId: 0,
  branch: 'main',
  framework: 'Next.js',
  rootDirectory: '.',
  buildCommand: 'npm run build',
  startCommand: 'npm run start',
  status: 'Ready',
  production: {
    commit: '4a916c2 · Update product catalog',
    created: 'Dec 28, 2026',
    url: 'storefront.example.invalid',
  },
}

function Header({
  title,
  description,
  actions,
}: {
  title: string
  description?: string
  actions?: ReactNode
}) {
  return (
    <PageHeader>
      <PageHeaderMeta>
        <PageHeaderSummary>
          <PageHeaderTitle>{title}</PageHeaderTitle>
          {description && <PageHeaderDescription>{description}</PageHeaderDescription>}
        </PageHeaderSummary>
        {actions && <PageHeaderAside>{actions}</PageHeaderAside>}
      </PageHeaderMeta>
    </PageHeader>
  )
}

function ApplicationsEmpty({
  importHref,
  sampleHref,
}: {
  importHref: string
  sampleHref?: string
}) {
  return (
    <>
      <Header title="Applications" description="Build, deploy and manage your applications." />
      <PageContainer className="space-y-6 pb-12 pt-6">
        <Card>
          <CardHeader>
            <CardTitle>Deploy your first application</CardTitle>
          </CardHeader>
          <CardContent className="p-8">
            <div className="flex flex-col items-start max-w-xl gap-3">
              <GithubIcon size={24} />
              <h3 className="text-base font-medium">Import a GitHub repository</h3>
              <p className="text-sm text-foreground-light">
                Deploy an application directly from GitHub. Openstead builds your project, manages
                its hosting and creates a deployment on every production branch update.
              </p>
              <Button asChild variant="primary" icon={<GithubIcon />}>
                <DynamicLink href={importHref}>Import project</DynamicLink>
              </Button>
            </div>
          </CardContent>
        </Card>
        <div className="space-y-3">
          <h3 className="text-base">Application hosting</h3>
          <ResourceList>
            <ResourceItem media={<RocketIcon size={18} />}>
              <h4>Continuous deployments</h4>
              <p className="text-foreground-light text-sm">
                Release changes from your GitHub repository.
              </p>
            </ResourceItem>
            <ResourceItem media={<GlobeIcon size={18} />}>
              <h4>Domains and HTTPS</h4>
              <p className="text-foreground-light text-sm">
                Connect your own domain and manage certificates.
              </p>
            </ResourceItem>
            <ResourceItem media={<ServerIcon size={18} />}>
              <h4>Managed infrastructure</h4>
              <p className="text-foreground-light text-sm">
                Run applications in managed production environments.
              </p>
            </ResourceItem>
          </ResourceList>
        </div>
        {sampleHref && (
          <Button asChild variant="text">
            <DynamicLink href={sampleHref}>Explore sample application</DynamicLink>
          </Button>
        )}
      </PageContainer>
    </>
  )
}

function Deployments({ applications }: { applications: Application[] }) {
  const deployed = applications.filter((app) => app.production)
  return deployed.length ? (
    <Card>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Application</TableHead>
            <TableHead>Deployment</TableHead>
            <TableHead>Environment</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Created</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {deployed.map((app) => (
            <TableRow key={app.id}>
              <TableCell>{app.name}</TableCell>
              <TableCell>{app.production?.commit}</TableCell>
              <TableCell>Production</TableCell>
              <TableCell>
                <Badge variant="success">Ready</Badge>
              </TableCell>
              <TableCell>{app.production?.created}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  ) : (
    <EmptyStatePresentational
      icon={RocketIcon}
      title="No deployments yet"
      description="Deployments will appear here after an application is built."
    />
  )
}

function ApplicationScreen({
  app,
  section,
  base,
  search,
}: {
  app: Application
  section: string
  base: string
  search: DeploySearch
}) {
  const href = (section: NonNullable<DeploySearch['section']>) =>
    deployHref(base, { ...search, section })
  if (section === 'overview')
    return (
      <>
        <Header title={app.name} description={app.repositoryName} />
        <PageContainer className="space-y-6 py-6">
          <PageSection orientation="horizontal">
            <PageSectionMeta>
              <PageSectionSummary>
                <PageSectionTitle>Production deployment</PageSectionTitle>
                <PageSectionDescription>
                  The current release serving production traffic.
                </PageSectionDescription>
              </PageSectionSummary>
            </PageSectionMeta>
            <PageSectionContent>
              {app.production ? (
                <Card>
                  <CardHeader>
                    <CardTitle>{app.production.commit}</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <Badge variant="success">Ready</Badge>
                    <div className="text-sm">
                      <p className="text-foreground-light">Domain</p>
                      <p>{app.production.url}</p>
                    </div>
                    <div className="text-sm">
                      <p className="text-foreground-light">Source</p>
                      <p>
                        {app.repositoryName} · {app.branch}
                      </p>
                    </div>
                    <Button asChild>
                      <DynamicLink href={href('deployments')}>View deployments</DynamicLink>
                    </Button>
                  </CardContent>
                </Card>
              ) : (
                <EmptyStatePresentational
                  title="Awaiting first deployment"
                  description="Your application will be available when hosting is connected."
                />
              )}
            </PageSectionContent>
          </PageSection>
          <PageSection orientation="horizontal">
            <PageSectionMeta>
              <PageSectionSummary>
                <PageSectionTitle>Infrastructure</PageSectionTitle>
                <PageSectionDescription>
                  Runtime configuration for this application.
                </PageSectionDescription>
              </PageSectionSummary>
            </PageSectionMeta>
            <PageSectionContent>
              <Card className="overflow-hidden mb-4">
                <div className="h-56 bg-studio">
                  <ComposableMap
                    width={800}
                    height={440}
                    projectionConfig={{ scale: 155 }}
                    className="w-full h-full"
                  >
                    <ZoomableGroup center={[-55, 20]} zoom={1.5} minZoom={1} maxZoom={3}>
                      <InfrastructureMapGeographies />
                      <Marker coordinates={[-77.49, 39.04]}>
                        <circle r={5} className="fill-primary-bright stroke-brand-500" />
                        <title>US East (Northern Virginia)</title>
                      </Marker>
                    </ZoomableGroup>
                  </ComposableMap>
                </div>
              </Card>
              <ResourceList>
                <ResourceItem media={<ServerIcon size={16} />}>
                  <p>US East (Northern Virginia)</p>
                  <p className="text-sm text-foreground-light">Production region</p>
                </ResourceItem>
                <ResourceItem media={<GitBranchIcon size={16} />}>
                  <p>{app.branch}</p>
                  <p className="text-sm text-foreground-light">Production branch</p>
                </ResourceItem>
              </ResourceList>
            </PageSectionContent>
          </PageSection>
        </PageContainer>
      </>
    )
  const labels: Record<string, [string, string]> = {
    deployments: ['Deployments', 'Review application builds and releases.'],
    domains: ['Domains', 'Manage domains associated with this application.'],
    logs: ['Logs', 'Inspect build and runtime logs.'],
    analytics: ['Analytics', 'Monitor application performance.'],
    environment: [
      'Environment variables',
      'Configure values for production and preview environments.',
    ],
    settings: ['Settings', 'Manage application configuration.'],
  }
  const [title, description] = labels[section] ?? labels.settings
  return (
    <>
      <Header title={title} description={description} />
      <PageContainer className="space-y-6 py-6">
        {section === 'deployments' && <Deployments applications={[app]} />}
        {section === 'domains' &&
          (app.production ? (
            <ResourceList>
              <ResourceItem media={<GlobeIcon size={18} />} meta={<Badge>Sample domain</Badge>}>
                {app.production.url}
              </ResourceItem>
            </ResourceList>
          ) : (
            <EmptyStatePresentational
              icon={GlobeIcon}
              title="No domains configured"
              description="Domains become available after your first deployment."
            />
          ))}
        {section === 'logs' && (
          <Card>
            <CardHeader>
              <CardTitle>Build and runtime logs</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-sm text-foreground-light">
                Logs are available once the application runtime is connected.
              </p>
            </CardContent>
          </Card>
        )}
        {section === 'analytics' && (
          <EmptyStatePresentational
            title="No analytics available"
            description="Application request and performance data will appear once telemetry is connected."
          />
        )}
        {section === 'environment' && (
          <EmptyStatePresentational
            title="No environment variables"
            description="Environment configuration will be available when deployment infrastructure is connected."
          />
        )}
        {section === 'settings' && (
          <PageSection orientation="horizontal">
            <PageSectionMeta>
              <PageSectionSummary>
                <PageSectionTitle>Build configuration</PageSectionTitle>
                <PageSectionDescription>
                  Git repository and application framework settings.
                </PageSectionDescription>
              </PageSectionSummary>
            </PageSectionMeta>
            <PageSectionContent>
              <Card>
                <CardContent className="space-y-4">
                  {[
                    ['Repository', app.repositoryName],
                    ['Production branch', app.branch],
                    ['Framework', app.framework],
                    ['Root directory', app.rootDirectory],
                    ['Build command', app.buildCommand || 'Automatic'],
                    ['Start command', app.startCommand || 'Automatic'],
                  ].map(([label, value]) => (
                    <div key={label} className="space-y-1">
                      <label className="text-sm">{label}</label>
                      <Input readOnly value={value} aria-label={label} />
                    </div>
                  ))}
                </CardContent>
              </Card>
            </PageSectionContent>
          </PageSection>
        )}
      </PageContainer>
    </>
  )
}

export function DeployWorkspace({
  base,
  search,
  preview = false,
}: {
  base: string
  search: DeploySearch
  preview?: boolean
}) {
  const [imported, setImported] = useState<Application[]>([])
  const [filter, setFilter] = useState('')
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const navigate = useNavigate()
  const sample = preview && search.sample
  const applications = sample ? [sampleApplication, ...imported] : imported
  const application = applications.find((app) => app.id === search.application)
  const section = search.section ?? (application ? 'overview' : 'applications')
  const effectiveSearch = { ...search, application: application?.id }
  const menu = generateDeployMenu(base, effectiveSearch)
  const importHref = deployHref(base, {
    ...effectiveSearch,
    section: 'import',
    application: undefined,
  })
  const applicationsHref = deployHref(base, {
    ...effectiveSearch,
    section: 'applications',
    application: undefined,
  })
  const sampleHref = preview
    ? deployHref(base, { sample: true, section: 'applications' })
    : undefined
  const addAction = (
    <Button asChild variant="primary" icon={<PlusIcon />}>
      <DynamicLink href={importHref}>Import project</DynamicLink>
    </Button>
  )
  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      <div className="md:hidden flex items-center justify-between border-b border-default bg-dash-sidebar px-4 py-2">
        <span className="text-sm">{application?.name ?? 'Deploy'}</span>
        <Sheet open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
          <SheetTrigger asChild>
            <Button icon={<MenuIcon size={16} />}>Navigation</Button>
          </SheetTrigger>
          <SheetContent side="left" className="p-0 w-64">
            <SheetTitle className="sr-only">Deploy navigation</SheetTitle>
            <SheetDescription className="sr-only">Navigate application pages</SheetDescription>
            <ProductMenuBar title={application?.name ?? 'Deploy'}>
              {application && (
                <div className="px-3 pt-3">
                  <Button asChild variant="text" icon={<ArrowLeftIcon size={15} />}>
                    <DynamicLink onClick={() => setMobileMenuOpen(false)} href={applicationsHref}>
                      All applications
                    </DynamicLink>
                  </Button>
                </div>
              )}
              <ProductMenu
                page={section === 'import' ? 'applications' : section}
                menu={menu}
                onItemClick={() => setMobileMenuOpen(false)}
              />
            </ProductMenuBar>
          </SheetContent>
        </Sheet>
      </div>
      <aside className="hidden md:block w-64 shrink-0 border-r border-default">
        <ProductMenuBar title={application?.name ?? 'Deploy'}>
          {application && (
            <div className="px-3 pt-3">
              <Button asChild variant="text" icon={<ArrowLeftIcon size={15} />}>
                <DynamicLink href={applicationsHref}>All applications</DynamicLink>
              </Button>
            </div>
          )}
          <ProductMenu page={section === 'import' ? 'applications' : section} menu={menu} />
        </ProductMenuBar>
      </aside>
      <div className="min-w-0 flex-1 overflow-y-auto bg-studio">
        {section === 'import' ? (
          <>
            <Header
              title="Import project"
              description="Connect a repository and configure your application."
            />
            <PageContainer className="py-6">
              <DeployImport
                onCancel={() => void navigate({ href: applicationsHref })}
                onImport={(values) => {
                  setImported((current) => [
                    ...current,
                    { ...values, id: crypto.randomUUID(), status: 'Pending' },
                  ])
                  void navigate({ href: applicationsHref })
                }}
              />
            </PageContainer>
          </>
        ) : application ? (
          <ApplicationScreen
            app={application}
            section={section}
            base={base}
            search={effectiveSearch}
          />
        ) : section === 'deployments' ? (
          <>
            <Header title="Deployments" description="View application deployment activity." />
            <PageContainer className="py-6">
              <Deployments applications={applications} />
            </PageContainer>
          </>
        ) : applications.length ? (
          <>
            <Header
              title="Applications"
              description="Manage your organization’s applications."
              actions={addAction}
            />
            <PageContainer className="py-6 space-y-4">
              <Input
                placeholder="Search applications"
                aria-label="Search applications"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="max-w-xs"
              />
              <ResourceList>
                {applications
                  .filter((app) => app.name.toLowerCase().includes(filter.toLowerCase()))
                  .map((app) => (
                    <ResourceItem
                      key={app.id}
                      media={<DeployIcon size={22} />}
                      href={deployHref(base, {
                        ...search,
                        section: 'overview',
                        application: app.id,
                      })}
                      meta={
                        <Badge variant={app.status === 'Ready' ? 'success' : 'warning'}>
                          {app.status}
                        </Badge>
                      }
                    >
                      <p className="font-medium">{app.name}</p>
                      <p className="text-sm text-foreground-light">
                        {app.repositoryName} · {app.branch}
                      </p>
                    </ResourceItem>
                  ))}
              </ResourceList>
              {sample && (
                <p className="text-xs text-foreground-light">
                  Sample application data for local preview.
                </p>
              )}
            </PageContainer>
          </>
        ) : (
          <ApplicationsEmpty importHref={importHref} sampleHref={sampleHref} />
        )}
      </div>
    </div>
  )
}
