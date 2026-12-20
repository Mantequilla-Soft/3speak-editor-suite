// The landscape video editor is part of 3Speak Pro (owner, 2026-11-20). Shorts (9:16) and the
// audio editor stay free for everyone, and so do the Ad Wizard's renders (an ad in 16:9 is the
// ad product, not the landscape editor).
//
// Who is Pro: `premium: true` in the embed service's `embed-users` collection (the checker's
// premiumSubsSync keeps it in step with the subscriptions contract; manual grants count too).
// This backend has no Mongo of its own, so it asks the checker's read-only GET /premium/:user,
// which reads exactly that row, the same lookup 3Speak itself does when it mints the editor
// token. The user is the VERIFIED one from that token (auth.js), never a name the request sends.
//
//   1. the token says pro (3Speak looked it up when it minted the token, at most 6 hours ago)
//      -> allowed, no lookup
//   2. else ask the checker (cached: Pro 5 min, free 1 min so an upgrade shows up quickly)
//   3. the checker cannot be asked (down, timeout, 5xx) -> allowed, with a log line (fail open):
//      a checker outage must not take renders away from paying users, and the worst case is a
//      free user getting a landscape render while it lasts. The failure is cached for 30 s so
//      an outage does not hammer the checker.
//
// LANDSCAPE_EDITOR_PRO_ONLY=false switches the rule off (default on). CHECKER_URL picks the
// checker, EDITOR_UPGRADE_URL the Pro page ({user} = the account), as on the audio servers.
//
// Shorts length (owner, 2026-12-20): a Short (9:16) is at most 2 minutes, 3 minutes for 3Speak
// Pro. Same Pro answer as above (token, else the checker), with one difference: an unknown
// answer (no sign-in, checker down) counts as FREE here, so a free user never gets a Short
// longer than 2 minutes. That rule is always on (not behind LANDSCAPE_EDITOR_PRO_ONLY).
import fs from 'fs'
import path from 'path'
import { timelineEnd } from './utils/timelineEnd.js'

export const FEATURE = 'landscape_editor'
const PRO_TTL_MS = 5 * 60 * 1000
const FREE_TTL_MS = 60 * 1000
const FAIL_TTL_MS = 30 * 1000
const CACHE_MAX = 5000
const LOOKUP_TIMEOUT_MS = 3000

// Longest Short, in seconds: free and 3Speak Pro. The editor holds the same numbers
// (src/utils/limits.js MAX_SHORT_SECONDS, PRO_MAX_SHORT_SECONDS); keep them in step.
export const MAX_SHORT_SECONDS = 120
export const PRO_MAX_SHORT_SECONDS = 180
// The editor lets a timeline through up to its limit + 0.01 s (float drift of trims): the same here
const LENGTH_TOLERANCE_SECONDS = 0.01

/** Settings, read on every call so tests (and a restart) see the env as it is. */
export function proGateConfig(env = process.env) {
  return {
    enabled: String(env.LANDSCAPE_EDITOR_PRO_ONLY ?? '').trim().toLowerCase() !== 'false',
    checkerUrl: (env.CHECKER_URL || 'https://checker.3speak.tv').replace(/\/+$/, ''),
    upgradeUrl: env.EDITOR_UPGRADE_URL || 'https://3speak.tv/wallet/{user}#pro',
    renderedDir: env.RENDERED_DIR || '/app/rendered',
  }
}

export const upgradeUrlFor = (user, cfg = proGateConfig()) => cfg.upgradeUrl.replace('{user}', encodeURIComponent(String(user || '').toLowerCase()))

/** The 403 a free user gets for a landscape render. */
export function proRequiredBody(user, cfg = proGateConfig()) {
  return {
    error: 'Pro required',
    code: 'pro_required',
    feature: FEATURE,
    message: 'The landscape video editor is part of 3Speak Pro. Shorts and the audio editor stay free.',
    upgrade_url: upgradeUrlFor(user, cfg),
  }
}

/**
 * What a render makes: 'audio' (the audio editor's MP3), 'short' (9:16) or 'landscape' (16:9,
 * 4:3, 1:1 or anything else). Missing sizes count as the render's own default, 854x480.
 */
export function renderShape(timeline) {
  if (!timeline || timeline.output === 'audio') return 'audio'
  const w = Number(timeline.outputWidth) || 854
  const h = Number(timeline.outputHeight) || 480
  return Math.abs(Math.log((w / h) / (9 / 16))) < 0.02 ? 'short' : 'landscape'
}

// The Ad Wizard: its scene video (routes/sceneRender.js writes /rendered/scene-<uuid>.mp4)
// plus music and sound effects. Only that: every picture is a scene render on this backend's
// disk, everything else is sound.
const SCENE_PATH = /^\/rendered\/(scene-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.mp4)$/
const pathOf = (u) => {
  try { return new URL(String(u), 'http://local').pathname } catch { return '' }
}

/**
 * True when the timeline is an Ad Wizard mix. The scene clips are pointed at the local file
 * (`/rendered/scene-...`), so a look-alike URL on another host can never stand in for one.
 */
export function claimAdSceneRender(timeline, cfg = proGateConfig()) {
  const tracks = Array.isArray(timeline?.tracks) ? timeline.tracks : []
  const scenes = []
  for (const track of tracks) {
    const clips = Array.isArray(track?.clips) ? track.clips : []
    if (track?.type === 'video') {
      for (const c of clips) {
        const m = c && (c.type || 'video') === 'video' && pathOf(c.url).match(SCENE_PATH)
        if (!m || !fs.existsSync(path.join(cfg.renderedDir, m[1]))) return false
        scenes.push([c, `/rendered/${m[1]}`])
      }
    } else if (!clips.every(c => c?.type === 'audio')) {
      return false
    }
  }
  if (!scenes.length) return false
  for (const [c, local] of scenes) c.url = local
  return true
}

// ── Pro lookup ──────────────────────────────────────────────────────────────────
const cache = new Map() // user -> { value: true | false | null, until }
let fetchImpl = (...a) => fetch(...a)

function remember(user, value, ttl) {
  cache.set(user, { value, until: Date.now() + ttl })
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value)
}

/** true / false from the checker, or null when it could not be asked (fail open). */
export async function lookupPro(user, cfg = proGateConfig()) {
  const key = String(user || '').toLowerCase()
  if (!key) return false
  const hit = cache.get(key)
  if (hit && hit.until > Date.now()) return hit.value
  try {
    const res = await fetchImpl(`${cfg.checkerUrl}/premium/${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`checker answered ${res.status}`)
    const row = await res.json()
    if (!row || typeof row.premium !== 'boolean') throw new Error('checker answer has no premium flag')
    const exp = row.premium_expires_at ? new Date(row.premium_expires_at).getTime() : null
    const pro = row.premium === true && (!exp || !Number.isFinite(exp) || exp > Date.now())
    remember(key, pro, pro ? PRO_TTL_MS : FREE_TTL_MS)
    return pro
  } catch (err) {
    console.warn(`[pro] Pro lookup for ${key} failed (landscape allowed, Shorts held to the free length): ${err.message}`)
    remember(key, null, FAIL_TTL_MS)
    return null
  }
}

/**
 * May this signed-in user (req.signedIn: { user, pro } from auth.js) make landscape videos?
 * -> { allowed, reason: 'disabled' | 'no-sign-in-required' | 'token' | 'pro' | 'lookup_failed' | 'free' }
 */
export async function landscapeAccess(signedIn, cfg = proGateConfig()) {
  if (!cfg.enabled) return { allowed: true, reason: 'disabled' }
  // REQUIRE_SIGN_IN=false (local development): nobody is known, nothing is checked
  if (!signedIn?.user) return { allowed: true, reason: 'no-sign-in-required' }
  if (signedIn.pro === true) return { allowed: true, reason: 'token' }
  const pro = await lookupPro(signedIn.user, cfg)
  if (pro === null) return { allowed: true, reason: 'lookup_failed' }
  return pro ? { allowed: true, reason: 'pro' } : { allowed: false, reason: 'free' }
}

/**
 * The render route's check. Resolves null when the render may go ahead, else the 403 body.
 */
export async function landscapeRenderRefusal(req, timeline, cfg = proGateConfig()) {
  if (!cfg.enabled || renderShape(timeline) !== 'landscape') return null
  if (claimAdSceneRender(timeline, cfg)) return null
  const access = await landscapeAccess(req.signedIn, cfg)
  if (access.allowed) return null
  console.log(`[pro] landscape render refused for ${req.signedIn.user} (${timeline.outputWidth}x${timeline.outputHeight}): not Pro`)
  return proRequiredBody(req.signedIn.user, cfg)
}

// ── Shorts length ─────────────────────────────────────────────────────────────────

/**
 * Is this signed-in user (req.signedIn: { user, pro } from auth.js) 3Speak Pro, whatever the
 * landscape switch? true (the token says so, or the checker), false, or null when unknown (no
 * sign-in, or the checker could not be asked).
 */
export async function proStatus(signedIn, cfg = proGateConfig()) {
  if (!signedIn?.user) return null
  if (signedIn.pro === true) return true
  return lookupPro(signedIn.user, cfg)
}

/** The longest Short for a Pro answer: 3 minutes only for `true`, unknown counts as free. */
export const shortMaxSeconds = (pro) => (pro === true ? PRO_MAX_SHORT_SECONDS : MAX_SHORT_SECONDS)

const lengthText = (seconds) => {
  const s = Math.ceil(seconds)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/**
 * The render route's length check for a Short. Resolves null when the render may go ahead, else
 * { status, body }: 403 (with the Pro page) when the Short fits 3Speak Pro's limit but the user is
 * not Pro, 400 when it is longer than this user's limit in any case. Pro is only asked for a Short
 * longer than the free limit, so most renders cost no lookup.
 */
export async function shortLengthRefusal(req, timeline, cfg = proGateConfig()) {
  if (renderShape(timeline) !== 'short') return null
  const length = timelineEnd(timeline?.tracks)
  if (!Number.isFinite(length)) return { status: 400, body: { error: 'Invalid timeline: clip times must be numbers' } }
  if (length <= MAX_SHORT_SECONDS + LENGTH_TOLERANCE_SECONDS) return null
  const user = req.signedIn?.user || null
  const pro = await proStatus(req.signedIn, cfg)
  const maxSeconds = shortMaxSeconds(pro)
  if (length <= maxSeconds + LENGTH_TOLERANCE_SECONDS) return null
  const proWouldFit = pro !== true && length <= PRO_MAX_SHORT_SECONDS + LENGTH_TOLERANCE_SECONDS
  console.log(`[pro] Short of ${lengthText(length)} refused for ${user || 'an unknown user'}: the limit is ${lengthText(maxSeconds)} (Pro: ${pro})`)
  return {
    status: proWouldFit ? 403 : 400,
    body: {
      error: `A Short can be at most ${maxSeconds / 60} minutes; this timeline is ${lengthText(length)}`,
      code: 'short_too_long',
      maxSeconds,
      length: Math.round(length * 1000) / 1000,
      pro: pro === true,
      ...(proWouldFit && user ? { upgrade_url: upgradeUrlFor(user, cfg) } : {}),
    },
  }
}

// tests only
export const _test = {
  setFetch(fn) { fetchImpl = fn },
  resetFetch() { fetchImpl = (...a) => fetch(...a) },
  clearCache() { cache.clear() },
}
