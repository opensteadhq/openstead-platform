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

import type { Application } from './DeployTypes'

export function NewApplicationDialog({ onCreate }: { onCreate: (app: Application) => void }) {
  const [open, setOpen] = useState(false)
  const [repository, setRepository] = useState('')
  const [name, setName] = useState('')
  const [branch, setBranch] = useState('main')
  const [framework, setFramework] = useState('Next.js')
  const [build, setBuild] = useState('npm run build')
  const [start, setStart] = useState('npm run start')
  const [cpu, setCpu] = useState('0.5 vCPU')
  const [memory, setMemory] = useState('512 MB')

  function reset() {
    setRepository('')
    setName('')
    setBranch('main')
    setFramework('Next.js')
    setBuild('npm run build')
    setStart('npm run start')
    setCpu('0.5 vCPU')
    setMemory('512 MB')
  }

  return (
    <>
      <Button variant="primary" icon={<PlusIcon />} onClick={() => setOpen(true)}>
        New application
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
            <DialogTitle>New application</DialogTitle>
            <DialogDescription>
              Configure a GitHub repository for a preview deployment.
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault()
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
                cpu,
                memory,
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
              <Input
                id="deploy-repo"
                placeholder="owner/repository"
                value={repository}
                onChange={(e) => setRepository(e.target.value)}
                required
              />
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
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>CPU</Label>
                <Select value={cpu} onValueChange={setCpu}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {['0.25 vCPU', '0.5 vCPU', '1 vCPU', '2 vCPU'].map((v) => (
                      <SelectItem key={v} value={v}>
                        {v}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Memory</Label>
                <Select value={memory} onValueChange={setMemory}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {['256 MB', '512 MB', '1 GB', '2 GB'].map((v) => (
                      <SelectItem key={v} value={v}>
                        {v}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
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
                disabled={!name.trim() || !repository.trim() || !branch.trim()}
              >
                Create application
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}
