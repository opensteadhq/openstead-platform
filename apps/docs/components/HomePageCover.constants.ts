// These commands use the fork sources until versioned Openstead packages are published.
export const setupCommand = {
  installCli: 'git clone https://github.com/opensteadhq/studio-cli.git openstead-cli',
  installPlugin: 'git clone https://github.com/opensteadhq/openstead-js.git openstead-js',
  initialize: 'bun apps/cli/src/main.ts init',
  start: 'bun apps/cli/src/main.ts start',
} as const
export const setupCommands = [setupCommand.installCli, setupCommand.installPlugin].join('\n')
export const setupPrompt = `Help me get set up with Openstead. Do the following:
1. Use the Openstead CLI fork at https://github.com/opensteadhq/studio-cli and the SDK fork at https://github.com/opensteadhq/openstead-js. Follow their source setup instructions.
2. Configure the CLI profile with my Openstead management API and dashboard URLs.
3. Review whether my project already has a compatible local configuration. Preserve it when it exists.
4. Use my project's Connection panel for its actual API URL and publishable key, then suggest the relevant next steps.`
