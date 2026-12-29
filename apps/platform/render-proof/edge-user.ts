Deno.serve((request: Request) => {
  const url = new URL(request.url)
  if (url.searchParams.get('mode') === 'cpu-limit') {
    while (true) Math.sqrt(Math.random())
  }
  return Response.json({
    result: 'Openstead Render edge proof',
    input: url.searchParams.get('input'),
    injected: Deno.env.get('OPENSTEAD_PROOF_VALUE'),
    parentSentinelPresent: Boolean(Deno.env.get('OPENSTEAD_PARENT_SENTINEL')),
    databaseSecretPresent: Boolean(Deno.env.get('DATABASE_URL')),
    signingSecretPresent: Boolean(Deno.env.get('JWT_SECRET')),
  })
})
