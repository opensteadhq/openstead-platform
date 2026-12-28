import { GitBranchIcon, SearchIcon } from 'lucide-react'
import { useState } from 'react'
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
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

import { ApplicationDetail } from '@/components/interfaces/Organization/Deploy/ApplicationDetail'
import {
  initialApplications,
  type Application,
} from '@/components/interfaces/Organization/Deploy/DeployTypes'
import { NewApplicationDialog } from '@/components/interfaces/Organization/Deploy/NewApplicationDialog'

export function DeployPage() {
  const [applications, setApplications] = useState(initialApplications)
  const [selectedId, setSelectedId] = useState<string>()
  const [filter, setFilter] = useState('')
  const selected = applications.find((app) => app.id === selectedId)
  const visible = applications.filter((app) =>
    app.name.toLowerCase().includes(filter.toLowerCase())
  )
  const deployments = applications.flatMap((app) => app.deployments)

  function updateApplication(app: Application) {
    setApplications((current) => current.map((item) => (item.id === app.id ? app : item)))
  }

  return (
    <>
      <PageHeader size="large">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>Deploy</PageHeaderTitle>
            <PageHeaderDescription>
              Manage and deploy applications from your organization.
            </PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="large" className="space-y-6 pb-12 pt-6">
        <Alert>
          <AlertDescription>
            Deploy preview · Sample data and local interactions only. Use test values for
            environment variables.
          </AlertDescription>
        </Alert>
        {selected ? (
          <ApplicationDetail
            key={selected.id}
            app={selected}
            onUpdate={updateApplication}
            onBack={() => setSelectedId(undefined)}
          />
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-3">
              {[
                ['Applications', applications.length],
                ['Deployments', deployments.length],
                ['Ready deployments', deployments.filter((d) => d.status === 'Ready').length],
              ].map(([label, count]) => (
                <Card key={label}>
                  <CardHeader>
                    <CardTitle>{label}</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <span className="text-2xl font-medium">{count}</span>
                  </CardContent>
                </Card>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-lg font-medium">Applications</h2>
              <NewApplicationDialog
                onCreate={(app) => {
                  setApplications((current) => [...current, app])
                  setSelectedId(app.id)
                }}
              />
            </div>
            <div className="relative max-w-xs">
              <SearchIcon className="absolute left-3 top-2.5 size-4 text-foreground-muted" />
              <Input
                aria-label="Search applications"
                placeholder="Search applications"
                className="pl-9"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            <Card>
              <Table>
                <TableHeader>
                  <TableRow>
                    {['Application', 'Repository', 'Framework', 'Region', 'Status', ''].map(
                      (label, index) => (
                        <TableHead key={index}>{label}</TableHead>
                      )
                    )}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visible.map((app) => (
                    <TableRow key={app.id}>
                      <TableCell>
                        <Button variant="text" onClick={() => setSelectedId(app.id)}>
                          {app.name}
                        </Button>
                      </TableCell>
                      <TableCell>
                        <span className="flex items-center gap-2">
                          <GitBranchIcon size={14} />
                          {app.repository}
                        </span>
                        <span className="text-xs text-foreground-muted">{app.branch}</span>
                      </TableCell>
                      <TableCell>{app.framework}</TableCell>
                      <TableCell>{app.region}</TableCell>
                      <TableCell>
                        <Badge
                          variant={app.deployments[0]?.status === 'Ready' ? 'success' : 'warning'}
                        >
                          {app.deployments[0]?.status ?? 'Not deployed'}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <Button variant="default" onClick={() => setSelectedId(app.id)}>
                          Manage
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {!visible.length && <CardContent>No matching applications.</CardContent>}
            </Card>
          </>
        )}
      </PageContainer>
    </>
  )
}
