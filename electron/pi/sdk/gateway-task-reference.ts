import { createHash } from 'node:crypto'

// Only the host worker supplies a task ID. Never propagate a caller-injected value.
export function setGatewayTaskReference(headers: Headers, input: string | URL | Request, gateway: string, taskId?: string) {
  const name = 'x-sep-privacy-task'
  headers.delete(name)
  if (!taskId || !/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) return
  try {
    const base = new URL(gateway)
    const dest = new URL(input instanceof Request ? input.url : String(input))
    if (!['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) || !['http:', 'https:'].includes(base.protocol)) return
    const root = base.pathname.replace(/\/+$/, '')
    if (dest.origin !== base.origin || !root.endsWith('/gateway/v1') ||
        !['/responses', '/messages', '/chat/completions'].some(path => dest.pathname.replace(/\/+$/, '') === root + path)) return
    headers.set(name, createHash('sha256').update('sep-dev-task-v1:' + taskId).digest('hex'))
  } catch { /* Missing or invalid task context: SEP will use request scope. */ }
}
