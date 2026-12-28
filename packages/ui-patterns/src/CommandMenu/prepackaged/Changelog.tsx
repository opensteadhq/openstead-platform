import { useRegisterCommands } from '..'
import { Inbox } from 'lucide-react'

const useChangelogCommand = ({
  route,
  enabled = true,
}: {
  route: `/${string}` | `http${string}`
  enabled?: boolean
}) => {
  useRegisterCommands(
    'Updates',
    [
      {
        id: 'changelog',
        name: 'View changelog',
        route,
        icon: () => <Inbox />,
      },
    ],
    { enabled }
  )
}

export { useChangelogCommand }
