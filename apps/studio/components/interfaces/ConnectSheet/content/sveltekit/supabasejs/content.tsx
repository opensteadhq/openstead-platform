import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

const ContentFile = ({ projectKeys }: StepContentProps) => {
  const files = [
    {
      name: '.env.local',
      language: 'bash',
      code: [
        `PUBLIC_OPENSTEAD_URL=${projectKeys.apiUrl ?? 'your-project-url'}`,
        projectKeys?.publishableKey
          ? `PUBLIC_OPENSTEAD_PUBLISHABLE_KEY=${projectKeys.publishableKey}`
          : `PUBLIC_OPENSTEAD_ANON_KEY=${projectKeys.anonKey ?? 'your-anon-key'}`,
        '',
      ].join('\n'),
    },
    {
      name: 'src/lib/opensteadClient.js',
      language: 'js',
      code: `
import { createClient } from "@openstead/client";
import { PUBLIC_OPENSTEAD_URL, ${projectKeys.publishableKey ? 'PUBLIC_OPENSTEAD_PUBLISHABLE_KEY' : 'PUBLIC_OPENSTEAD_ANON_KEY'} } from "$env/static/public"

const opensteadUrl = PUBLIC_OPENSTEAD_URL;
const opensteadKey = ${projectKeys.publishableKey ? 'PUBLIC_OPENSTEAD_PUBLISHABLE_KEY' : 'PUBLIC_OPENSTEAD_ANON_KEY'};

export const openstead = createClient(opensteadUrl, opensteadKey);
        `,
    },
    {
      name: 'src/routes/+page.server.js',
      language: 'js',
      code: `
import { openstead } from "$lib/opensteadClient";

export async function load() {
  const { data } = await openstead.from("countries").select();
  return {
    countries: data ?? [],
  };
}
`,
    },
    {
      name: 'src/routes/+page.svelte',
      language: 'html',
      code: `
<script>
  export let data;
</script>

<ul>
  {#each data.countries as country}
    <li>{country.name}</li>
  {/each}
</ul>
`,
    },
  ]

  return <MultipleCodeBlock files={files} />
}

export default ContentFile
