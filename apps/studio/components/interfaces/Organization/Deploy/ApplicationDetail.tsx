import {
  ArrowLeftIcon,
  GitBranchIcon,
  GlobeIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
} from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Progress,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
} from 'ui'

import type { Application, Deployment } from './DeployTypes'

export function DeploymentTable({
  deployments,
  onSelect,
}: {
  deployments: Deployment[]
  onSelect: (deployment: Deployment) => void
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          {['Deployment', 'Environment', 'Status', 'Duration', 'Created', ''].map(
            (label, index) => (
              <TableHead key={index}>{label}</TableHead>
            )
          )}
        </TableRow>
      </TableHeader>
      <TableBody>
        {deployments.map((deployment) => (
          <TableRow key={deployment.id}>
            <TableCell>
              <div className="font-medium">{deployment.commit}</div>
              <div className="text-xs text-foreground-muted font-mono">
                {deployment.id.slice(0, 12)}
              </div>
            </TableCell>
            <TableCell>{deployment.environment}</TableCell>
            <TableCell>
              <Badge
                variant={
                  deployment.status === 'Ready'
                    ? 'success'
                    : deployment.status === 'Failed'
                      ? 'destructive'
                      : 'warning'
                }
              >
                {deployment.status}
              </Badge>
            </TableCell>
            <TableCell>{deployment.duration}</TableCell>
            <TableCell>{deployment.created}</TableCell>
            <TableCell>
              <Button variant="default" onClick={() => onSelect(deployment)}>
                View
              </Button>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

export function ApplicationDetail({
  app,
  onUpdate,
  onBack,
  tab,
  setTab,
  readOnly = false,
}: {
  app: Application
  onUpdate: (app: Application) => void
  onBack: () => void
  tab: string
  setTab: (tab: string) => void
  readOnly?: boolean
}) {
  const [selected, setSelected] = useState<Deployment | undefined>()
  const [domain, setDomain] = useState('')
  const [key, setKey] = useState('')
  const [value, setValue] = useState('')
  const [environment, setEnvironment] = useState('Production')
  const [settings, setSettings] = useState(app)
  const [logType, setLogType] = useState('Build')

  function queueDeployment(environment: Deployment['environment'], commit: string) {
    if (readOnly) return
    onUpdate({
      ...app,
      deployments: [
        {
          id: crypto.randomUUID(),
          commit,
          environment,
          status: 'Queued',
          duration: '—',
          created: new Date().toLocaleDateString(),
        },
        ...app.deployments,
      ],
    })
    setTab('Deployments')
    toast.success('Preview deployment queued')
  }

  return (
    <div className="space-y-6">
      <Button variant="text" icon={<ArrowLeftIcon />} onClick={onBack}>
        All applications
      </Button>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-medium">{app.name}</h2>
          <p className="text-sm text-foreground-light flex items-center gap-2">
            <GitBranchIcon size={14} />
            {app.repository} · {app.branch}
          </p>
        </div>
        <Button
          icon={<PlusIcon />}
          disabled={readOnly}
          onClick={() => queueDeployment('Production', 'Manual deployment')}
        >
          Deploy
        </Button>
      </div>
      <Tabs value={tab} onValueChange={setTab}>
        {readOnly && (
          <p className="text-sm text-foreground-light">
            Application and release records are saved. Runtime execution and configuration changes
            are pending worker integration.
          </p>
        )}
        <TabsContent value="Overview" className="space-y-5">
          <Card>
            <CardHeader>
              <CardTitle>Production deployment</CardTitle>
            </CardHeader>
            <CardContent className="space-y-5">
              {(() => {
                const release = app.deployments.find(
                  (d) => d.environment === 'Production' && d.status === 'Ready'
                )
                return (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-4">
                      <div>
                        <p className="text-lg font-medium">
                          {release?.commit ?? 'Awaiting first release'}
                        </p>
                        <p className="text-sm text-foreground-light">
                          {release
                            ? release.created + ' · ' + release.duration
                            : 'Your application will be available after a successful deployment.'}
                        </p>
                      </div>
                      <Badge variant={release ? 'success' : 'warning'}>
                        {release ? 'Ready' : 'Pending'}
                      </Badge>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 border-t pt-4 text-sm">
                      <div>
                        <p className="text-foreground-light">Primary domain</p>
                        <p>{app.domains[0] ?? 'Pending deployment'}</p>
                      </div>
                      <div>
                        <p className="text-foreground-light">Source</p>
                        <p>
                          {app.repository} · {app.branch}
                        </p>
                      </div>
                      <div>
                        <p className="text-foreground-light">Framework</p>
                        <p>{app.framework}</p>
                      </div>
                      <div>
                        <p className="text-foreground-light">Region</p>
                        <p>{app.region}</p>
                      </div>
                    </div>
                    <div className="flex gap-2">
                      <Button
                        variant="default"
                        onClick={() => {
                          setSelected(release)
                          setTab('Deployments')
                        }}
                      >
                        View deployments
                      </Button>
                      <Button variant="default" onClick={() => setTab('Logs')}>
                        Runtime logs
                      </Button>
                    </div>
                  </>
                )
              })()}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Latest deployments</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <DeploymentTable
                deployments={app.deployments.slice(0, 3)}
                onSelect={(deployment) => {
                  setSelected(deployment)
                  setTab('Deployments')
                }}
              />
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="Deployments" className="space-y-4">
          <div className="flex justify-end">
            <Button
              variant="default"
              icon={<PlusIcon />}
              disabled={readOnly}
              onClick={() => queueDeployment('Preview', 'Preview deployment')}
            >
              New preview
            </Button>
          </div>
          <Card>
            <DeploymentTable deployments={app.deployments} onSelect={setSelected} />
          </Card>
          {selected && (
            <Card>
              <CardHeader>
                <CardTitle>{selected.commit}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-sm text-foreground-light">
                  {selected.environment} · {selected.status} · {selected.created}
                </p>
                <div className="flex gap-2">
                  <Button variant="default" onClick={() => setTab('Logs')}>
                    View logs
                  </Button>
                  <Button
                    variant="default"
                    icon={<RotateCcwIcon />}
                    disabled={readOnly || selected.status !== 'Ready'}
                    onClick={() => queueDeployment('Production', 'Rollback to ' + selected.commit)}
                  >
                    Rollback
                  </Button>
                  <Button
                    variant="default"
                    disabled={
                      readOnly || selected.status !== 'Ready' || selected.environment !== 'Preview'
                    }
                    onClick={() => queueDeployment('Production', 'Promote ' + selected.commit)}
                  >
                    Promote
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}
        </TabsContent>
        <TabsContent value="Logs" className="space-y-4">
          <div className="flex gap-2">
            {['Build', 'Runtime'].map((type) => (
              <Button
                key={type}
                variant={logType === type ? 'primary' : 'default'}
                onClick={() => setLogType(type)}
              >
                {type} logs
              </Button>
            ))}
          </div>
          <Card>
            <CardHeader>
              <CardTitle>{logType} logs</CardTitle>
            </CardHeader>
            <CardContent>
              <pre className="text-sm font-mono whitespace-pre-wrap text-foreground-light">
                {logType === 'Build'
                  ? 'Preview log\n[railpack] Framework: ' +
                    app.framework +
                    '\n[buildkit] Build command: ' +
                    app.build +
                    '\nAwaiting connection to build infrastructure.'
                  : 'Preview log\nRuntime: Kubernetes\nStart command: ' +
                    app.start +
                    '\nAwaiting connection to runtime infrastructure.'}
              </pre>
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="Domains" className="space-y-4">
          <form
            className="flex items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault()
              if (readOnly) return
              if (!domain.trim() || app.domains.includes(domain.trim())) return
              onUpdate({ ...app, domains: [...app.domains, domain.trim()] })
              setDomain('')
            }}
          >
            <div className="space-y-2 flex-1">
              <Label htmlFor="deploy-domain">Custom domain</Label>
              <Input
                id="deploy-domain"
                type="text"
                placeholder="app.example.com"
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
                required
              />
            </div>
            <Button disabled={readOnly} variant="primary" type="submit" icon={<PlusIcon />}>
              Add domain
            </Button>
          </form>
          <Card>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Domain</TableHead>
                  <TableHead>Verification</TableHead>
                  <TableHead>TLS</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {app.domains.map((item) => (
                  <TableRow key={item}>
                    <TableCell>
                      <span className="flex items-center gap-2">
                        <GlobeIcon size={14} />
                        {item}
                      </span>
                    </TableCell>
                    <TableCell>
                      <Badge variant="warning">Pending verification</Badge>
                    </TableCell>
                    <TableCell>Pending</TableCell>
                    <TableCell>
                      <Button
                        variant="default"
                        disabled={readOnly}
                        aria-label={'Remove ' + item}
                        icon={<Trash2Icon />}
                        onClick={() =>
                          onUpdate({ ...app, domains: app.domains.filter((d) => d !== item) })
                        }
                      />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {!app.domains.length && <CardContent>No domains configured.</CardContent>}
          </Card>
        </TabsContent>
        <TabsContent value="Environment variables" className="space-y-4">
          <form
            className="grid gap-3 sm:grid-cols-4 items-end"
            onSubmit={(e) => {
              e.preventDefault()
              if (readOnly) return
              if (
                !key.trim() ||
                app.variables.some((v) => v.name === key.trim() && v.environment === environment)
              )
                return
              onUpdate({
                ...app,
                variables: [...app.variables, { name: key.trim(), value, environment }],
              })
              setKey('')
              setValue('')
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="deploy-key">Name</Label>
              <Input
                id="deploy-key"
                placeholder="API_KEY"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="deploy-value">Value</Label>
              <Input
                id="deploy-value"
                type="password"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                required
              />
            </div>
            <div className="space-y-2">
              <Label>Environment</Label>
              <Select value={environment} onValueChange={setEnvironment}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="Production">Production</SelectItem>
                  <SelectItem value="Preview">Preview</SelectItem>
                  <SelectItem value="Build">Build</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Button disabled={readOnly} variant="primary" type="submit">
              Add variable
            </Button>
          </form>
          <Card>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Value</TableHead>
                  <TableHead>Environment</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {app.variables.map((variable) => (
                  <TableRow key={variable.name + variable.environment}>
                    <TableCell className="font-mono">{variable.name}</TableCell>
                    <TableCell>••••••••</TableCell>
                    <TableCell>{variable.environment}</TableCell>
                    <TableCell>
                      <Button
                        variant="default"
                        icon={<Trash2Icon />}
                        disabled={readOnly}
                        aria-label={'Remove ' + variable.name}
                        onClick={() =>
                          onUpdate({
                            ...app,
                            variables: app.variables.filter((v) => v !== variable),
                          })
                        }
                      />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {!app.variables.length && <CardContent>No environment variables.</CardContent>}
          </Card>
        </TabsContent>
        <TabsContent value="Metrics">
          <div className="grid gap-4 md:grid-cols-2">
            {[
              ['CPU', app.cpu],
              ['Memory', app.memory],
              ['Bandwidth', '—'],
              ['Requests', '—'],
            ].map(([label, limit]) => (
              <Card key={label}>
                <CardHeader>
                  <CardTitle>{label}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="text-lg">{limit}</div>
                  <Progress value={0} />
                  <p className="text-xs text-foreground-muted">
                    Live metrics unavailable in preview
                  </p>
                </CardContent>
              </Card>
            ))}
          </div>
        </TabsContent>
        <TabsContent value="Settings">
          <Card>
            <CardHeader>
              <CardTitle>Build and runtime settings</CardTitle>
            </CardHeader>
            <CardContent>
              <form
                className="space-y-4"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (readOnly) return
                  onUpdate({
                    ...app,
                    name: settings.name,
                    branch: settings.branch,
                    build: settings.build,
                    start: settings.start,
                  })
                  toast.success('Preview settings saved')
                }}
              >
                {(
                  [
                    ['name', 'Application name'],
                    ['branch', 'Production branch'],
                    ['build', 'Build command'],
                    ['start', 'Start command'],
                  ] as const
                ).map(([field, label]) => (
                  <div key={field} className="space-y-2">
                    <Label htmlFor={'settings-' + field}>{label}</Label>
                    <Input
                      id={'settings-' + field}
                      value={settings[field]}
                      onChange={(e) => setSettings({ ...settings, [field]: e.target.value })}
                      required
                    />
                  </div>
                ))}
                <Button disabled={readOnly} variant="primary" type="submit">
                  Save changes
                </Button>
              </form>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  )
}
