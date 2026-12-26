import type postgres from 'postgres'

export async function postgresPreloadArguments(image: string) {
  const { docker } = await import('./project-runtime.ts')
  const [metadata] = JSON.parse(await docker(['image', 'inspect', image]))
  if (!metadata?.Os || !metadata?.Architecture || !metadata?.Config)
    throw Error('The configured PostgreSQL image is not a runnable platform image.')
  return preloadArgumentsForImage(image, metadata.Config.Labels ?? {})
}

export function preloadArgumentsForImage(image: string, labels: Record<string, string>) {
  if (labels['org.openstead.pg_cron.revision'] || image.endsWith(':17-integrations'))
    return [
      '-c',
      'shared_preload_libraries=supabase_vault,pg_cron,pg_net,pg_stat_statements',
      '-c',
      'cron.database_name=postgres',
      '-c',
      'cron.use_background_workers=on',
    ]
  return labels['org.openstead.wrappers.revision'] || image.endsWith(':17-wrappers')
    ? ['-c', 'shared_preload_libraries=supabase_vault,pg_stat_statements']
    : ['-c', 'shared_preload_libraries=pg_stat_statements']
}

export async function initializeProjectIntegrations(admin: postgres.Sql) {
  const available = await admin<
    { name: string }[]
  >`select name from pg_available_extensions where name in ('pg_cron','pgmq','pg_net','pg_stat_statements')`
  const names = new Set(available.map((row) => row.name))
  await admin`create schema if not exists extensions`
  if (names.has('pg_stat_statements')) {
    await admin`create extension if not exists pg_stat_statements with schema extensions`
    await admin`grant usage on schema extensions to postgres`
    await admin`grant pg_read_all_stats to postgres with inherit true`
  }
  if (names.has('pg_cron')) {
    await admin`create extension if not exists pg_cron`
    await admin`grant usage on schema cron to postgres`
    await admin`grant select on all tables in schema cron to postgres`
    await admin`grant execute on all functions in schema cron to postgres`
  }
  if (names.has('pgmq')) {
    await admin`create extension if not exists pgmq`
    await admin`grant usage, create on schema pgmq to postgres`
    await admin`grant select, insert, update, delete on all tables in schema pgmq to postgres`
    await admin`grant usage, select on all sequences in schema pgmq to postgres`
    await admin`grant execute on all functions in schema pgmq to postgres`
  }
  if (names.has('pg_net')) {
    await admin`create extension if not exists pg_net with schema extensions`
    await admin`revoke execute on all functions in schema net from public`
    await admin`grant usage on schema net to postgres`
    await admin`grant execute on all functions in schema net to postgres`
  }
}
