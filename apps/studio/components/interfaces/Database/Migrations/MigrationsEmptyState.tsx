import { useParams } from 'common'
import { TerminalIcon } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from 'ui'
import { EmptyStatePresentational } from 'ui-patterns/EmptyStatePresentational'

import CommandRender from '@/components/interfaces/Functions/CommandRender'

export const MigrationsEmptyState = () => {
  const { ref } = useParams()

  const commands = [
    {
      comment: 'Sign in to Openstead',
      command: 'openstead login',
      jsx: () => (
        <>
          <span className="text-brand-600">openstead</span> login
        </>
      ),
    },
    {
      comment: 'Link your project',
      command: `openstead link --project-ref ${ref}`,
      jsx: () => {
        return (
          <>
            <span className="text-brand-600">openstead</span> link --project-ref {ref}
          </>
        )
      },
    },
    {
      comment: 'Create a new migration called "new-migration"',
      command: `openstead migration new new-migration`,
      jsx: () => {
        return (
          <>
            <span className="text-brand-600">openstead</span> migration new new-migration
          </>
        )
      },
    },
    {
      comment: 'Run all migrations for this project',
      command: `openstead db push`,
      jsx: () => {
        return (
          <>
            <span className="text-brand-600">openstead</span> db push
          </>
        )
      },
    },
  ]

  return (
    <EmptyStatePresentational
      icon={TerminalIcon}
      title="Run your first migration"
      description="Create and run your first migration using the Openstead CLI."
      className="gap-y-6"
    >
      <Card>
        <CardHeader>
          <CardTitle>Terminal instructions</CardTitle>
        </CardHeader>
        <CardContent>
          <CommandRender commands={commands} />
        </CardContent>
      </Card>
    </EmptyStatePresentational>
  )
}
