import { Link } from '@tanstack/react-router'
import { useIsLoggedIn } from 'common'
import { useForm, useWatch } from 'react-hook-form'
import {
  Button,
  Card,
  CardContent,
  CardFooter,
  Form,
  FormControl,
  FormField,
  GithubIcon,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from 'ui'
import { Admonition } from 'ui-patterns/Admonition'
import { FormItemLayout } from 'ui-patterns/form/FormItemLayout/FormItemLayout'

import {
  GitHubRepositoryField,
  useGitHubRepositoryOptions,
} from '@/components/interfaces/Settings/Integrations/GithubIntegration/GitHubRepositoryField'

export type ImportValues = {
  repositoryId: string
  repositoryName: string
  installationId: number
  name: string
  branch: string
  framework: string
  rootDirectory: string
  buildCommand: string
  startCommand: string
}

export function DeployImport({
  onImport,
  onCancel,
}: {
  onImport: (values: ImportValues) => void
  onCancel: () => void
}) {
  const isLoggedIn = useIsLoggedIn()
  const github = useGitHubRepositoryOptions()
  const form = useForm<ImportValues>({
    defaultValues: {
      repositoryId: '',
      repositoryName: '',
      installationId: 0,
      name: '',
      branch: 'main',
      framework: 'Automatic',
      rootDirectory: '.',
      buildCommand: '',
      startCommand: '',
    },
  })
  const repositoryId = useWatch({ control: form.control, name: 'repositoryId' })
  const selected = github.githubRepos.find((repo) => repo.id === repositoryId)
  return (
    <Form {...form}>
      <form
        className="space-y-6"
        onSubmit={form.handleSubmit((values) => {
          if (
            !selected ||
            selected.id !== values.repositoryId ||
            selected.installation_id !== values.installationId ||
            selected.name !== values.repositoryName ||
            !values.name.trim()
          )
            return
          onImport(values)
        })}
      >
        <Card>
          <CardContent className="space-y-6">
            <div className="flex items-center gap-2">
              <GithubIcon size={20} />
              <h3 className="text-base">GitHub repository</h3>
            </div>
            {isLoggedIn ? (
              <GitHubRepositoryField
                form={form}
                name="repositoryId"
                label="Repository"
                layout="vertical"
                installationIdField="installationId"
                repositoryNameField="repositoryName"
                repositories={github.githubRepos}
                gitHubAuthorization={github.gitHubAuthorization}
                gitHubAuthorizationError={github.gitHubAuthorizationError}
                onRetryGitHubAuthorization={github.retryGitHubAuthorization}
                isRetryingGitHubAuthorization={github.isRetryingGitHubAuthorization}
                isLoading={github.isLoading}
                hasPartialResponseDueToSSO={github.hasPartialResponseDueToSSO}
                refetch={github.refetch}
                onRepositorySelect={(repo) => {
                  form.setValue('name', repo.name.split('/').pop() ?? repo.name)
                  form.setValue('branch', repo.default_branch)
                }}
              />
            ) : (
              <Admonition
                type="note"
                title="Sign in to connect GitHub"
                description="Connect your account from an Openstead organization to see repositories authorized through the GitHub App."
                actions={
                  <Button asChild>
                    <Link to="/sign-in">Sign in</Link>
                  </Button>
                }
              />
            )}
            <p className="text-sm text-foreground-light">
              Select a repository that has been granted access to the Openstead GitHub App.
            </p>
          </CardContent>
        </Card>
        {selected && (
          <Card>
            <CardContent className="space-y-6">
              <h3 className="text-base">Configure application</h3>
              {(
                [
                  ['name', 'Application name', 'Name used to identify this application'],
                  [
                    'branch',
                    'Production branch',
                    'Commits to this branch will create production deployments',
                  ],
                  ['rootDirectory', 'Root directory', 'Directory containing your application'],
                  ['buildCommand', 'Build command', 'Leave blank for automatic detection'],
                  ['startCommand', 'Start command', 'Leave blank for automatic detection'],
                ] as const
              ).map(([name, label, description]) => (
                <FormField
                  key={name}
                  control={form.control}
                  name={name}
                  render={({ field }) => (
                    <FormItemLayout label={label} description={description} layout="horizontal">
                      <FormControl>
                        <Input {...field} required={name === 'name' || name === 'branch'} />
                      </FormControl>
                    </FormItemLayout>
                  )}
                />
              ))}
              <FormField
                control={form.control}
                name="framework"
                render={({ field }) => (
                  <FormItemLayout label="Framework" layout="horizontal">
                    <Select value={field.value} onValueChange={field.onChange}>
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {[
                          'Automatic',
                          'Next.js',
                          'React / Vite',
                          'Node.js',
                          'Python',
                          'Go',
                          'Rust',
                          'Dockerfile',
                        ].map((value) => (
                          <SelectItem key={value} value={value}>
                            {value}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </FormItemLayout>
                )}
              />
              <FormItemLayout label="Region" layout="horizontal">
                <Input readOnly value="US East (Northern Virginia)" />
              </FormItemLayout>
            </CardContent>
            <CardFooter className="justify-end gap-2">
              <Button onClick={onCancel}>Cancel</Button>
              <Button variant="primary" type="submit">
                Import project
              </Button>
            </CardFooter>
          </Card>
        )}
        {!selected && (
          <div className="flex justify-end">
            <Button onClick={onCancel}>Cancel</Button>
          </div>
        )}
        <Admonition
          type="note"
          title="Deploy preview"
          description="Application configuration can be reviewed locally. Hosting is not available yet."
        />
      </form>
    </Form>
  )
}
