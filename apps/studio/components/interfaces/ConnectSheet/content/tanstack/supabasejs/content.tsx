import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

const ContentFile = ({ projectKeys }: StepContentProps) => {
  const files = [
    {
      name: '.env',
      language: 'bash',
      code: `
VITE_OPENSTEAD_URL=${projectKeys.apiUrl ?? 'your-project-url'}
VITE_OPENSTEAD_KEY=${projectKeys.publishableKey ?? projectKeys.anonKey ?? 'your-publishable-key'}
        `,
    },
    {
      name: 'src/utils/openstead.ts',
      language: 'ts',
      code: `
import { createClient } from "@openstead/client";

export const openstead = createClient(
  import.meta.env.VITE_OPENSTEAD_URL,
  import.meta.env.VITE_OPENSTEAD_KEY
);
        `,
    },
    {
      name: 'src/routes/index.tsx',
      language: 'tsx',
      code: `
import { createFileRoute } from '@tanstack/react-router'
import { openstead } from '../utils/openstead'

export const Route = createFileRoute('/')({
  loader: async () => {
    const { data: todos } = await openstead.from('todos').select()
    return { todos }
  },
  component: Home,
})

function Home() {
  const { todos } = Route.useLoaderData()

  return (
    <ul>
      {todos?.map((todo) => (
        <li key={todo.id}>{todo.name}</li>
      ))}
    </ul>
  )
}
`,
    },
  ]

  return <MultipleCodeBlock files={files} />
}

export default ContentFile
