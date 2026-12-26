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
      name: 'app/page.tsx',
      language: 'tsx',
      code: `
import { createClient } from '../utils/openstead/server'
import { cookies } from 'next/headers'

export default async function Page() {
  const cookieStore = await cookies()
  const openstead = createClient(cookieStore)

  const { data: todos } = await openstead.from('todos').select()

  return (
    <ul>
      {todos?.map((todo) => (
        <li key={todo.id}>{todo.name}</li>
      ))}
    </ul>
  )
}
`,
    },
    {
      name: 'utils/openstead/server.ts',
      language: 'ts',
      code: `
import { createServerClient } from "@openstead/ssr";
import { cookies } from "next/headers";

const opensteadUrl = process.env.NEXT_PUBLIC_OPENSTEAD_URL;
const opensteadKey = process.env.${projectKeys?.publishableKey ? 'NEXT_PUBLIC_OPENSTEAD_PUBLISHABLE_KEY' : 'NEXT_PUBLIC_OPENSTEAD_ANON_KEY'};

export const createClient = (cookieStore: Awaited<ReturnType<typeof cookies>>) => {
  return createServerClient(
    opensteadUrl!,
    opensteadKey!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll()
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options))
          } catch {
            // The \`setAll\` method was called from a Server Component.
            // This can be ignored if you have middleware refreshing
            // user sessions.
          }
        },
      },
    },
  );
};
`,
    },
    {
      name: 'utils/openstead/client.ts',
      language: 'ts',
      code: `
import { createBrowserClient } from "@openstead/ssr";

const opensteadUrl = process.env.NEXT_PUBLIC_OPENSTEAD_URL;
const opensteadKey = process.env.${projectKeys?.publishableKey ? 'NEXT_PUBLIC_OPENSTEAD_PUBLISHABLE_KEY' : 'NEXT_PUBLIC_OPENSTEAD_ANON_KEY'};

export const createClient = () =>
  createBrowserClient(
    opensteadUrl!,
    opensteadKey!,
  );
`,
    },
    {
      name: 'proxy.ts',
      language: 'ts',
      code: `
import { createServerClient } from "@openstead/ssr";
import { type NextRequest, NextResponse } from "next/server";

const opensteadUrl = process.env.NEXT_PUBLIC_OPENSTEAD_URL;
const opensteadKey = process.env.${projectKeys?.publishableKey ? 'NEXT_PUBLIC_OPENSTEAD_PUBLISHABLE_KEY' : 'NEXT_PUBLIC_OPENSTEAD_ANON_KEY'};

export async function proxy(request: NextRequest) {
  // Create an unmodified response
  let opensteadResponse = NextResponse.next({
    request: {
      headers: request.headers,
    },
  });

  const openstead = createServerClient(
    opensteadUrl!,
    opensteadKey!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) => request.cookies.set(name, value))
          opensteadResponse = NextResponse.next({
            request,
          })
          cookiesToSet.forEach(({ name, value, options }) =>
            opensteadResponse.cookies.set(name, value, options)
          )
        },
      },
    },
  );

  await openstead.auth.getUser()
  return opensteadResponse
}

export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'] }
`,
    },
  ]

  return <MultipleCodeBlock files={files} />
}

// [Joshen] Used as a dynamic import
export default ContentFile
