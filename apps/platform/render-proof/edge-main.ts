Deno.env.set('OPENSTEAD_PARENT_SENTINEL', 'isolated-parent-test-value')
Deno.serve(async (request: Request) => {
  if (new URL(request.url).pathname === '/health') return Response.json({ready: true, parentSentinelPresent: Boolean(Deno.env.get('OPENSTEAD_PARENT_SENTINEL'))})
  try {
    const worker = await EdgeRuntime.userWorkers.create({
      servicePath: '/functions/source',
      memoryLimitMb: 150,
      workerTimeoutMs: 10000,
      cpuTimeSoftLimitMs: 1000,
      cpuTimeHardLimitMs: 2000,
      noModuleCache: false,
      forceCreate: false,
      envVars: [['OPENSTEAD_PROOF_VALUE', 'synthetic-only']],
    })
    return await worker.fetch(request)
  } catch {
    return new Response('Function failed', {status: 500})
  }
})
