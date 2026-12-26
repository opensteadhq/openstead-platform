import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

const ContentFile = ({ projectKeys }: StepContentProps) => {
  const files = [
    {
      name: '.env.local',
      language: 'bash',
      code: `
EXPO_PUBLIC_OPENSTEAD_URL=${projectKeys.apiUrl ?? 'your-project-url'}
EXPO_PUBLIC_OPENSTEAD_KEY=${projectKeys.publishableKey ?? projectKeys.anonKey ?? 'your-publishable-key'}
        `,
    },
    {
      name: 'utils/openstead.ts',
      language: 'ts',
      code: `
import 'react-native-url-polyfill/auto'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { createClient } from '@openstead/client'

export const openstead = createClient(
  process.env.EXPO_PUBLIC_OPENSTEAD_URL!,
  process.env.EXPO_PUBLIC_OPENSTEAD_KEY!,
  {
    auth: {
      storage: AsyncStorage,
      autoRefreshToken: true,
      persistSession: true,
      detectSessionInUrl: false,
    },
  })
        `,
    },
    {
      name: 'App.tsx',
      language: 'tsx',
      code: `
import React, { useState, useEffect } from 'react';
import { View, Text, FlatList } from 'react-native';
import { openstead } from './utils/openstead';

export default function App() {
  const [todos, setTodos] = useState<{ id: number; name: string }[]>([]);

  useEffect(() => {
    const getTodos = async () => {
      try {
        const { data: todos, error } = await openstead.from('todos').select();

        if (error) {
          console.error('Error fetching todos:', error.message);
          return;
        }

        if (todos && todos.length > 0) {
          setTodos(todos);
        }
      } catch (error) {
        console.error('Error fetching todos:', error.message);
      }
    };

    getTodos();
  }, []);

  return (
    <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
      <Text>Todo List</Text>
      <FlatList
        data={todos}
        keyExtractor={(item) => item.id.toString()}
        renderItem={({ item }) => <Text key={item.id}>{item.name}</Text>}
      />
    </View>
  );
};

`,
    },
  ]

  return <MultipleCodeBlock files={files} />
}

export default ContentFile
