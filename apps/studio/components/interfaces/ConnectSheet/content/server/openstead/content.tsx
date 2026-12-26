import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

function OpensteadServerContent({ projectKeys }: StepContentProps) {
  const files = [
    {
      name: 'Install adapter',
      language: 'bash',
      code: `git clone --depth=1 https://github.com/opensteadhq/studio-server.git studio-server
pnpm --dir studio-server/openstead --ignore-workspace install --frozen-lockfile --ignore-scripts`,
    },
    {
      name: '.env',
      language: 'bash',
      code: `OPENSTEAD_URL=${projectKeys.apiUrl ?? 'your-project-url'}
OPENSTEAD_PUBLISHABLE_KEY=${projectKeys.publishableKey ?? projectKeys.anonKey ?? 'your-publishable-key'}`,
    },
    {
      name: 'handler.mjs',
      language: 'js',
      code: `import { createOpensteadServer } from './studio-server/openstead/server.mjs'

const { authenticate } = createOpensteadServer({
  url: process.env.OPENSTEAD_URL,
  publicKey: process.env.OPENSTEAD_PUBLISHABLE_KEY,
})

export async function handler(request) {
  const session = await authenticate(request)
  if (!session) return new Response('Unauthorized', { status: 401 })
  const { data, error } = await session.client.from('todos').select('id, name')
  if (error) return new Response('Could not load todos', { status: 500 })
  return Response.json(data)
}`,
    },
  ]

  return (
    <div className="flex flex-col gap-3">
      <MultipleCodeBlock files={files} />
      <p className="text-sm text-foreground-light">
        Load the environment in your server runtime and pass the incoming Request to the handler.
        The adapter validates the project user’s access token and queries with that user’s
        permissions.
      </p>
    </div>
  )
}

export default OpensteadServerContent
