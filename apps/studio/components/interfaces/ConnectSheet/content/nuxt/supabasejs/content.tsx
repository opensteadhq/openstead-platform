import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

const ContentFile = ({ projectKeys }: StepContentProps) => {
  const files = [
    {
      name: '.env.local',
      language: 'bash',
      code: [
        `NUXT_PUBLIC_OPENSTEAD_URL=${projectKeys.apiUrl ?? 'your-project-url'}`,
        `NUXT_PUBLIC_OPENSTEAD_KEY=${projectKeys.publishableKey ?? projectKeys.anonKey ?? 'your-publishable-key'}`,
        '',
      ].join('\n'),
    },
    {
      name: 'nuxt.config.ts',
      language: 'ts',
      code: `
export default defineNuxtConfig({
  runtimeConfig: {
    public: {
      opensteadUrl: process.env.NUXT_PUBLIC_OPENSTEAD_URL,
      opensteadKey: process.env.NUXT_PUBLIC_OPENSTEAD_KEY,
    },
  },
})
`,
    },
    {
      name: 'app/app.vue',
      language: 'html',
      code: `
<script setup>
import { ref, onMounted } from 'vue'
import { createClient } from '@openstead/client'

const config = useRuntimeConfig()
const openstead = createClient(config.public.opensteadUrl, config.public.opensteadKey)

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
