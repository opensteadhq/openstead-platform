import { PlusIcon } from 'lucide-react'
import { useState } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from 'ui'
import { GithubIcon } from 'ui'

import type { Application, DeployImport } from './DeployTypes'
import { ConnectGitHubButton } from '@/components/interfaces/Settings/Integrations/GithubIntegration/ConnectGitHubButton'
import { useGitHubRepositoryOptions } from '@/components/interfaces/Settings/Integrations/GithubIntegration/GitHubRepositoryField'
import { openInstallGitHubIntegrationWindow } from '@/lib/github'

export function NewApplicationDialog({
  onCreate,
  onImport,
}: {
  onCreate: (app: Application) => void
  onImport?: (body: DeployImport) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [isImporting, setIsImporting] = useState(false)
  const [importError, setImportError] = useState('')
  const github = useGitHubRepositoryOptions()
  const [repositoryId, setRepositoryId] = useState('')
  const [repository, setRepository] = useState('')
  const [name, setName] = useState('')
  const [branch, setBranch] = useState('main')
  const [framework, setFramework] = useState('Next.js')
  const [build, setBuild] = useState('npm run build')
  const [start, setStart] = useState('npm run start')

  function reset() {
    setRepository('')
    setRepositoryId('')
    setName('')
    setBranch('main')
    setFramework('Next.js')
    setBuild('npm run build')
    setStart('npm run start')
  }

  return (
    <>
      <Button variant="primary" icon={<PlusIcon />} onClick={() => setOpen(true)}>
        Import project
      </Button>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          setOpen(value)
          if (!value) reset()
        }}
      >
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Import project</DialogTitle>
            <DialogDescription>
              Select a repository authorized through the Openstead GitHub App.
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={async (event) => {
              event.preventDefault()
              if (
                !github.githubRepos.some(
                  (repo) => repo.id === repositoryId && repo.name === repository
                )
              )
                return
              const selectedRepository = github.githubRepos.find((repo) => repo.id === repositoryId)
              if (!selectedRepository || isImporting) return
              if (onImport) {
                setIsImporting(true)
                setImportError('')
                try {
                  await onImport({
                    name: name.trim(),
                    repository_id: Number(selectedRepository.id),
                    installation_id: selectedRepository.installation_id,
                    branch: branch.trim(),
                    framework,
                    build,
                    start,
                  })
                  setOpen(false)
                  reset()
                } catch (error) {
                  setImportError(
                    error instanceof Error ? error.message : 'Unable to import project.'
                  )
                } finally {
                  setIsImporting(false)
                }
                return
              }
              const id = crypto.randomUUID()
              onCreate({
                id,
                name: name.trim(),
                repository: repository.trim(),
                branch: branch.trim(),
                framework,
                build,
                start,
                region: 'US East (Northern Virginia)',
                cpu: 'Managed',
                memory: 'Managed',
                domains: [],
                variables: [],
                deployments: [
                  {
                    id: crypto.randomUUID(),
                    commit: 'Initial deployment',
                    environment: 'Production',
                    status: 'Queued',
                    created: new Date().toLocaleDateString(),
                    duration: '—',
                  },
                ],
              })
              setOpen(false)
              reset()
            }}
            className="space-y-4 p-5"
          >
            <div className="space-y-2">
              <Label htmlFor="deploy-repo">
                <GithubIcon className="inline size-4 mr-2" />
                GitHub repository
              </Label>
              {github.isLoading ? (
                <p className="text-sm text-foreground-light">Loading repositories…</p>
              ) : github.gitHubAuthorization ? (
                <>
                  <Select
                    value={repositoryId}
                    onValueChange={(id) => {
                      const repo = github.githubRepos.find((item) => item.id === id)
                      if (!repo) return
                      setRepositoryId(id)
                      setRepository(repo.name)
                      setName(repo.name.split('/').pop() ?? repo.name)
                      setBranch(repo.default_branch)
                    }}
                  >
                    <SelectTrigger id="deploy-repo">
                      <SelectValue placeholder="Choose repository" />
                    </SelectTrigger>
                    <SelectContent>
                      {github.githubRepos.map((repo) => (
                        <SelectItem key={repo.id} value={repo.id}>
                          {repo.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    variant="default"
                    onClick={() => openInstallGitHubIntegrationWindow('install', github.refetch)}
                  >
                    Manage repository access
                  </Button>
                  <Button variant="text" onClick={github.refetch}>
                    Refresh repositories
                  </Button>
                </>
              ) : (
                <>
                  <ConnectGitHubButton refetch={github.refetch} />
                  {github.gitHubAuthorizationError && (
                    <p className="text-sm text-foreground-light">
                      Sign in to Studio and connect your GitHub account to import repositories.
                    </p>
                  )}
                </>
              )}
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="deploy-name">Application name</Label>
                <Input
                  id="deploy-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="deploy-branch">Production branch</Label>
                <Input
                  id="deploy-branch"
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                  required
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Framework</Label>
              <Select value={framework} onValueChange={setFramework}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {['Next.js', 'React / Vite', 'Node.js', 'Python', 'Go', 'Rust', 'Dockerfile'].map(
                    (v) => (
                      <SelectItem key={v} value={v}>
                        {v}
                      </SelectItem>
                    )
                  )}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="deploy-build">Build command</Label>
              <Input id="deploy-build" value={build} onChange={(e) => setBuild(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="deploy-start">Start command</Label>
              <Input id="deploy-start" value={start} onChange={(e) => setStart(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label>Region</Label>
              <Input value="US East (Northern Virginia)" readOnly />
            </div>
            <div className="rounded-md border bg-surface-100 p-3 text-sm text-foreground-light">
              Hosting is managed through your organization subscription. Application allowances will
              be available before launch.
            </div>
            {importError && (
              <p role="alert" className="text-sm text-destructive">
                {importError}
              </p>
            )}
            <DialogFooter>
              <Button
                variant="default"
                onClick={() => {
                  setOpen(false)
                  reset()
                }}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                type="submit"
                loading={isImporting}
                disabled={isImporting || !name.trim() || !repository.trim() || !branch.trim()}
              >
                Import project
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}
