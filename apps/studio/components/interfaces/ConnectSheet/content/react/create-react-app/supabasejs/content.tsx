import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

const ContentFile = ({ projectKeys }: StepContentProps) => {
  const files = [
    {
      name: '.env.local',
      language: 'bash',
      code: [
        `REACT_APP_OPENSTEAD_URL=${projectKeys.apiUrl ?? 'your-project-url'}`,
        projectKeys?.publishableKey
          ? `REACT_APP_OPENSTEAD_PUBLISHABLE_KEY=${projectKeys.publishableKey}`
          : `REACT_APP_OPENSTEAD_ANON_KEY=${projectKeys.anonKey ?? 'your-anon-key'}`,
        '',
      ].join('\n'),
    },
    {
      name: 'src/utils/openstead.ts',
      language: 'ts',
      code: `
import { createClient } from "@openstead/client";

const opensteadUrl = process.env.REACT_APP_OPENSTEAD_URL;
const opensteadKey = process.env.${projectKeys.publishableKey ? 'REACT_APP_OPENSTEAD_PUBLISHABLE_KEY' : 'REACT_APP_OPENSTEAD_ANON_KEY'};

export const openstead = createClient(opensteadUrl, opensteadKey);
        `,
    },
    {
      name: 'src/App.tsx',
      language: 'tsx',
      code: `
import { useState, useEffect } from 'react'
import { openstead } from './utils/openstead'

export default function App() {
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
