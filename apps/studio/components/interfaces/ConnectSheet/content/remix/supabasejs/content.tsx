import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

const ContentFile = ({ projectKeys }: StepContentProps) => {
  const files = [
    {
      name: '.env',
      language: 'bash',
      code: [
        `OPENSTEAD_URL=${projectKeys.apiUrl ?? 'your-project-url'}`,
        projectKeys?.publishableKey
          ? `OPENSTEAD_PUBLISHABLE_KEY=${projectKeys.publishableKey}`
          : `OPENSTEAD_ANON_KEY=${projectKeys.anonKey ?? 'your-anon-key'}`,
        '',
      ].join('\n'),
    },
    {
      name: 'app/utils/openstead.server.ts',
      language: 'ts',
      code: `
import {
  createServerClient,
  parseCookieHeader,
  serializeCookieHeader,
} from "@openstead/ssr";

export function createClient(request: Request) {
  const headers = new Headers();

  const openstead = createServerClient(
    process.env.OPENSTEAD_URL!,
    process.env.VITE_${projectKeys.publishableKey ? 'OPENSTEAD_PUBLISHABLE_KEY' : 'OPENSTEAD_ANON_KEY'}!,
    {
      cookies: {
        getAll() {
          return parseCookieHeader(request.headers.get("Cookie") ?? "") as {
            name: string;
            value: string;
          }[];
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) =>
            headers.append(
              "Set-Cookie",
              serializeCookieHeader(name, value, options)
            )
          );
        },
      },
    }
  );

  return { openstead, headers };
}
`,
    },
    {
      name: 'app/routes/home.tsx',
      language: 'tsx',
      code: `
import { data } from "react-router";
import type { Route } from "./+types/home";
import { createClient } from "~/utils/openstead.server";

export async function loader({ request }: Route.LoaderArgs) {
  const { openstead, headers } = createClient(request);
  await openstead.auth.getUser();
  const { data: todos } = await openstead.from("todos").select();

  return data({ todos }, { headers });
}

export function headers({ loaderHeaders }: Route.HeadersArgs) {
  return loaderHeaders
}

export default function Home({ loaderData }: Route.ComponentProps) {
  return (
    <>
      <ul>
        {loaderData.todos?.map((todo) => (
          <li key={todo.id}>{todo.name}</li>
        ))}
      </ul>
    </>
  );
}

`,
    },
  ]

  return <MultipleCodeBlock files={files} />
}

export default ContentFile
