import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

const ContentFile = ({ projectKeys }: StepContentProps) => {
  const files = [
    {
      name: '.env.local',
      language: 'bash',
      code: `
PUBLIC_OPENSTEAD_URL=${projectKeys.apiUrl ?? 'your-project-url'}
PUBLIC_OPENSTEAD_KEY=${projectKeys.publishableKey ?? projectKeys.anonKey ?? 'your-publishable-key'}
        `,
    },
    {
      name: 'src/db/openstead.js',
      language: 'js',
      code: `
import { createClient } from "@openstead/client";

const opensteadUrl = import.meta.env.PUBLIC_OPENSTEAD_URL;
const opensteadKey = import.meta.env.PUBLIC_OPENSTEAD_KEY;

export const openstead = createClient(opensteadUrl, opensteadKey);
        `,
    },
    {
      name: 'src/pages/index.astro',
      language: 'html',
      code: `
---
import { openstead } from '../db/openstead';

const { data, error } = await openstead.from("todos").select('*');
---

{
  (
    <ul>
      {data.map((entry) => (
        <li>{entry.name}</li>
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
