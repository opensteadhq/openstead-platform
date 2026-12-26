import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

const ContentFile = ({ projectKeys }: StepContentProps) => {
  const files = [
    {
      name: '.env.local',
      language: 'bash',
      code: [
        `VITE_OPENSTEAD_URL=${projectKeys.apiUrl ?? 'your-project-url'}`,
        projectKeys?.publishableKey
          ? `VITE_OPENSTEAD_PUBLISHABLE_KEY=${projectKeys.publishableKey}`
          : `VITE_OPENSTEAD_ANON_KEY=${projectKeys.anonKey ?? 'your-anon-key'}`,
        '',
      ].join('\n'),
    },
    {
      name: 'src/utils/openstead.ts',
      language: 'ts',
      code: `
import { createClient } from "@openstead/client";

const opensteadUrl = import.meta.env.VITE_OPENSTEAD_URL;
const opensteadKey = import.meta.env.${projectKeys.publishableKey ? 'VITE_OPENSTEAD_PUBLISHABLE_KEY' : 'VITE_OPENSTEAD_ANON_KEY'};

export const openstead = createClient(opensteadUrl, opensteadKey);
`,
    },
    {
      name: 'src/App.tsx',
      language: 'tsx',
      code: `
import { openstead } from './utils/openstead'
import { createResource, For } from "solid-js";

async function getTodos() {
  const { data: todos } = await openstead.from("todos").select();
  return todos;
}

function App() {
  const [todos] = createResource(getTodos);

  return (
    <ul>
      <For each={todos()}>{(todo) => <li>{todo.name}</li>}</For>
    </ul>
  );
}

export default App;
`,
    },
  ]

  return <MultipleCodeBlock files={files} />
}

export default ContentFile
