// This entrypoint is trusted gateway code. Customer source only runs in a limited user worker.
const projectSecrets = JSON.parse(
  await Deno.readTextFile('/functions/main/secrets.json')
) as Record<string, string>
Deno.serve(async (request: Request) => {
  if (new URL(request.url).pathname === '/_internal/health') return new Response('ok')
  try {
    const worker = await EdgeRuntime.userWorkers.create({
      servicePath: '/functions/source',
      maybeEntrypoint: 'file:///functions/source/_openstead_runtime.ts',
      ...(Deno.env.get('FUNCTION_IMPORT_MAP')
        ? {
            context: {
              importMapPath: 'file:///functions/source/' + Deno.env.get('FUNCTION_IMPORT_MAP'),
            },
          }
        : {}),
      memoryLimitMb: 150,
      workerTimeoutMs: 60000,
      cpuTimeSoftLimitMs: 1000,
      cpuTimeHardLimitMs: 2000,
      noModuleCache: false,
      forceCreate: false,
      envVars: [
        ...Object.entries(Deno.env.toObject()).filter(
          ([name]) =>
            name.startsWith('OPENSTEAD_') ||
            name.startsWith('SUPABASE_') ||
            name.startsWith('SB_') ||
            name === 'DENO_DEPLOYMENT_ID'
        ),
        ...Object.entries(projectSecrets),
      ],
    })
    if (new URL(request.url).pathname === '/_internal/ready') return new Response('ready')
    return await worker.fetch(request)
  } catch (error) {
    console.error(error)
    return Response.json(
      { message: 'Function execution failed.' },
      { status: new URL(request.url).pathname === '/_internal/ready' ? 422 : 500 }
    )
  }
})
