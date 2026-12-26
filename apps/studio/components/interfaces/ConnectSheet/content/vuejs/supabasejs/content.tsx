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
      name: 'src/App.vue',
      language: 'html',
      code: `
<script setup>
  import { ref, onMounted } from 'vue'
  import { openstead } from './utils/openstead'
  
  const todos = ref([])

  async function getTodos() {
    const { data } = await openstead.from('todos').select()
    todos.value = data
  }

  onMounted(() => {
    getTodos()
  })

</script>

<template>
  <ul>
    <li v-for="todo in todos" :key="todo.id">{{ todo.name }}</li>
  </ul>
</template>
`,
    },
  ]

  return <MultipleCodeBlock files={files} />
}

export default ContentFile
