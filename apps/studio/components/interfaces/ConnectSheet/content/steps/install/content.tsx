import { useMemo } from 'react'
import { CodeBlock } from 'ui-patterns/CodeBlock'

import {
  EXTRA_PACKAGES,
  INSTALL_COMMANDS,
} from '@/components/interfaces/ConnectSheet/connect.schema'
import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'
import { resolveFrameworkLibraryKey } from '@/components/interfaces/ConnectSheet/Connect.utils'
import { useTrackConnectCopy } from '@/components/interfaces/ConnectSheet/useTrackConnectCopy'
import { InlineLink } from '@/components/ui/InlineLink'

/**
 * Gets the install command for the current framework selection.
 * Appends any framework-specific extra packages from EXTRA_PACKAGES,
 * checking the most specific key first (framework/variant), then framework-only.
 */
function getInstallCommand(state: StepContentProps['state']): string | null {
  const libraryKey = resolveFrameworkLibraryKey(state)
  if (!libraryKey || !INSTALL_COMMANDS[libraryKey]) return null

  let command = INSTALL_COMMANDS[libraryKey]

  const { framework, frameworkVariant } = state
  if (framework) {
    const extraMap = EXTRA_PACKAGES[libraryKey]
    const extras =
      (frameworkVariant && extraMap?.[`${framework}/${frameworkVariant}`]) ||
      extraMap?.[String(framework)]
    if (extras?.length) {
      command += ' ' + extras.join(' ')
    }
  }

  return command
}

const SDK_REPOSITORIES: Record<string, string> = {
  supabasejs: 'openstead-js',
  supabasepy: 'openstead-py',
  supabaseflutter: 'openstead-flutter',
  supabaseswift: 'openstead-swift',
  supabasekt: 'openstead-kt',
  supabasedotnet: 'openstead-csharp',
}

function InstallContent({ state }: StepContentProps) {
  const trackCopy = useTrackConnectCopy(state)
  const installCommand = useMemo(() => getInstallCommand(state), [state])
  const library = resolveFrameworkLibraryKey(state)
  const repository = library ? SDK_REPOSITORIES[library] : undefined
  const isSwift = library === 'supabaseswift'

  if (!installCommand) {
    return null
  }

  return (
    <div className="flex flex-col gap-3">
      {isSwift ? (
        <p className="text-sm text-foreground-light">
          In Xcode, choose File → Add Package Dependencies. Add the package at the URL below and
          select the <code>Supabase</code> product for your app target.
        </p>
      ) : null}
      <CodeBlock
        className="[&_code]:text-foreground"
        wrapperClassName="lg:col-span-2"
        value={installCommand}
        hideLineNumbers
        language="bash"
        onCopyCallback={() => trackCopy('Install command')}
      ></CodeBlock>
      {repository ? (
        <p className="text-sm text-foreground-light">
          {library === 'supabasejs'
            ? 'Use the Openstead packages with your project URL and publishable key.'
            : 'Use the compatible package with your Openstead project URL and publishable key.'}{' '}
          <InlineLink
            href={`https://github.com/opensteadhq/${repository}/tree/${['openstead-js', 'openstead-kt', 'openstead-csharp'].includes(repository) ? 'master' : 'main'}/openstead`}
          >
            Openstead SDK source and setup
          </InlineLink>
          {state.framework === 'remix' ||
          (state.framework === 'nextjs' && state.frameworkVariant === 'app') ? (
            <>
              {' '}
              ·{' '}
              <InlineLink href="https://github.com/opensteadhq/studio-ssr/tree/main/openstead">
                Openstead SSR setup
              </InlineLink>
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  )
}

export default InstallContent
