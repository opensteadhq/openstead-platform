Deno.serve((request: Request) => {
  const url = new URL(request.url)
  return Response.json({
    result: 'Openstead Render edge proof',
    input: url.searchParams.get('input'),
    injected: Deno.env.get('OPENSTEAD_PROOF_VALUE'),
    databaseSecretPresent: Boolean(Deno.env.get('DATABASE_URL')),
    signingSecretPresent: Boolean(Deno.env.get('JWT_SECRET')),
  })
})
