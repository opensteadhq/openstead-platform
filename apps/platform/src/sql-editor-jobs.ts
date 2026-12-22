import { HTTPException } from 'hono/http-exception'
type Job = { user: string; ref: string; cancel: () => Promise<void> }
const jobs = new Map<string, Job>()
export function registerEditorJob(id: string, job: Job) {
  if (jobs.has(id)) throw new HTTPException(409, { message: 'This query is already running.' })
  if (jobs.size >= 16 || [...jobs.values()].filter((j) => j.ref === job.ref).length >= 4)
    throw new HTTPException(429, { message: 'Too many queries are running. Cancel one and retry.' })
  jobs.set(id, job)
  return () => {
    if (jobs.get(id) === job) jobs.delete(id)
  }
}
export async function cancelEditorJob(id: string, user: string, ref: string) {
  const job = jobs.get(id)
  if (!job || job.user !== user || job.ref !== ref)
    throw new HTTPException(404, { message: 'Running query not found.' })
  await job.cancel()
}
