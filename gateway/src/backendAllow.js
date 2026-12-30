// SECURITY (2026-12-30): the status and abort routes took the backend URL from
// ?backend= and fetched it, so anyone could make the gateway call any URL (SSRF:
// internal services, the Docker host, other servers). Only a render backend that is
// registered in this gateway (its apiEndpoint, the value the gateway itself hands
// out as backendEndpoint) is allowed now, and the job id must be a plain id.

const trim = (u) => String(u).replace(/\/+$/, '')

/** Render job ids are uuids; allow plain ids only, never a path. */
export const JOB_ID = /^[A-Za-z0-9_-]{1,100}$/

/** The registered apiEndpoint that `raw` names, else null. */
export function pickRegistered(raw, backends) {
  if (typeof raw !== 'string' || !raw) return null
  const want = trim(raw)
  const hit = (backends || []).find((b) => typeof b?.apiEndpoint === 'string' && trim(b.apiEndpoint) === want)
  return hit ? trim(hit.apiEndpoint) : null
}
