const secretValues = [
  ...Object.values(JSON.parse(await Deno.readTextFile('/functions/main/secrets.json'))),
  ...Object.entries(Deno.env.toObject()).filter(([name]) => /KEY|SECRET|PASSWORD|DB_URL/.test(name)).map(([, value]) => value),
].filter((value): value is string => typeof value === 'string' && value.length > 3)
const events = new EventManager()
for await (const data of events) {
  if (data.metadata?.service_path !== '/functions/source') continue
  let encoded = JSON.stringify(data)
  for (const value of secretValues) encoded = encoded.split(JSON.stringify(value).slice(1,-1)).join('[REDACTED]')
  console.log('OPENSTEAD_EVENT ' + encoded)
}
