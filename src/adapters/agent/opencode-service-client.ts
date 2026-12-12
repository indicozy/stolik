// A client for the shared opencode service (the desk backend). The address comes from `opencode service status` and the
// password from service.json, both read on every connect. Requests go through ocFetch, so a failure's text never
// carries the password.

import { ocFetch, type OcEndpoint } from './opencode-http.ts'

export type { OcEndpoint }

// One session of the service, as the desk lists it.
export type OcSessionInfo = {
  id: string
  title: string
  dir: string
  lastAt: number | null
  parentID: string | null
}

// Runs a command and resolves with its exit code and stdout.
export type RunCmd = (argv: string[]) => Promise<{ code: number; stdout: string }>

// Reads a file as text; rejects when it does not exist.
export type ReadText = (path: string) => Promise<string>

const URL_RE = /http:\/\/127\.0\.0\.1:(\d{1,5})\b/

// The service's port and password, or null on any failure. argv is `opencode service status`; run decides the binary.
export async function resolveService(run: RunCmd, readFile: ReadText, home: string): Promise<OcEndpoint | null> {
  try {
    const status = await run(['opencode', 'service', 'status'])
    if (status.code !== 0) return null
    const m = URL_RE.exec(status.stdout)
    if (!m) return null
    const port = Number(m[1])
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    const file = JSON.parse(await readFile(`${home}/.config/opencode/service.json`)) as { password?: unknown }
    if (typeof file.password !== 'string' || file.password === '') return null
    return { port, password: file.password }
  } catch {
    return null
  }
}

// The sessions of the service, newest first. A refused or failed request gives [] and no throw.
export async function listSessions(ep: OcEndpoint, fetchImpl: typeof fetch, limit: number): Promise<OcSessionInfo[]> {
  try {
    const res = await ocFetch(ep, 'GET', `/api/session?limit=${limit}&order=desc`, undefined, fetchImpl)
    if (res.status !== 200) return []
    return items(res.body).map(toInfo)
  } catch {
    return []
  }
}

// One session of the service, or null when the request is refused or fails (a failure may be retried later).
export async function getSession(ep: OcEndpoint, fetchImpl: typeof fetch, id: string): Promise<OcSessionInfo | null> {
  try {
    const res = await ocFetch(ep, 'GET', `/api/session/${encodeURIComponent(id)}`, undefined, fetchImpl)
    if (res.status !== 200 || !res.body || typeof res.body !== 'object') return null
    // The live API wraps one session as { data: {...} }.
    const raw: any = (res.body as any).data ?? res.body
    if (typeof raw.id !== 'string' || raw.id === '') return null
    return toInfo(raw)
  } catch {
    return null
  }
}

function toInfo(s: any): OcSessionInfo {
  return {
    id: String(s.id),
    title: typeof s.title === 'string' ? s.title : '',
    dir: typeof s.location?.directory === 'string' ? s.location.directory : '',
    lastAt: numOrNull(s.time?.idle ?? s.time?.updated),
    parentID: typeof s.parentID === 'string' ? s.parentID : null,
  }
}

// The text of the newest assistant message of a session: its text parts joined by a blank line. null when there is none.
export async function lastAssistantText(ep: OcEndpoint, fetchImpl: typeof fetch, id: string): Promise<string | null> {
  try {
    const res = await ocFetch(ep, 'GET', `/api/session/${encodeURIComponent(id)}/message?limit=10&order=desc`, undefined, fetchImpl)
    if (res.status !== 200) return null
    const msg = items(res.body).find((m: any) => m?.type === 'assistant')
    if (!msg || !Array.isArray(msg.content)) return null
    return msg.content
      .filter((p: any) => p?.type === 'text' && typeof p.text === 'string')
      .map((p: any) => p.text)
      .join('\n\n')
  } catch {
    return null
  }
}

// A list body is either the array itself or { data: [...] }.
function items(body: any): any[] {
  if (Array.isArray(body)) return body
  return Array.isArray(body?.data) ? body.data : []
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}
