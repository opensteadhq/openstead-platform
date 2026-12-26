import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

const ContentFile = ({ projectKeys }: StepContentProps) => {
  const files = [
    {
      name: '.env.local',
      language: 'bash',
      code: [
        `NEXT_PUBLIC_OPENSTEAD_URL=${projectKeys.apiUrl ?? 'your-project-url'}`,
        projectKeys?.publishableKey
          ? `NEXT_PUBLIC_OPENSTEAD_PUBLISHABLE_KEY=${projectKeys.publishableKey}`
          : `NEXT_PUBLIC_OPENSTEAD_ANON_KEY=${projectKeys.anonKey ?? 'your-anon-key'}`,
        '',
      ].join('\n'),
    },
    {
      name: 'utils/openstead.ts',
      language: 'ts',
      code: `
import { createClient } from "@openstead/client";

const opensteadUrl = process.env.NEXT_PUBLIC_OPENSTEAD_URL!;
const opensteadKey = process.env.${projectKeys?.publishableKey ? 'NEXT_PUBLIC_OPENSTEAD_PUBLISHABLE_KEY' : 'NEXT_PUBLIC_OPENSTEAD_ANON_KEY'}!;

export const openstead = createClient(opensteadUrl, opensteadKey);
`,
    },
    {
      name: 'pages/index.tsx',
      language: 'tsx',
      code: `
import { useState, useEffect } from 'react'
import { openstead } from '../utils/openstead'

export default function Page() {
  const [todos, setTodos] = useState<{ id: number; name: string }[]>([])

  useEffect(() => {
    async function getTodos() {
      const { data: todos } = await openstead.from('todos').select()

      if (todos) {
        setTodos(todos)
      }
    }

    getTodos()
  }, [])

  return (
    <ul>
      {todos.map((todo) => (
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
