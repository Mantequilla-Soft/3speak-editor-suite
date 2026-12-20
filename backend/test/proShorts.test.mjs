// Shorts length (src/proGate.js shortLengthRefusal): a 9:16 render is at most 2 minutes, 3 minutes
// for 3Speak Pro. Pro comes from the signed editor token or the checker, never from the request;
// unknown (checker down) counts as free. Landscape and audio renders are not measured here.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pro-shorts-'))
process.env.UPLOAD_DIR = dir
process.env.UPLOADS_DIR = dir
process.env.WORK_DIR = dir
process.env.RENDERED_DIR = dir
process.env.RENDER_JOBS_DIR = path.join(dir, '.render-jobs')
process.env.EDITOR_TOKEN_SECRET = 'test-secret'
process.env.MAX_CONCURRENT_JOBS = '0' // jobs only queue: nothing runs ffmpeg here
process.env.MAX_QUEUED_JOBS = '1000'
process.env.CHECKER_URL = 'https://checker.test'
delete process.env.LANDSCAPE_EDITOR_PRO_ONLY
delete process.env.EDITOR_UPGRADE_URL

const express = (await import('express')).default
const { renderRouter } = await import('../src/routes/render.js')
const { proRouter } = await import('../src/routes/pro.js')
const gate = await import('../src/proGate.js')
const { timelineEnd } = await import('../src/utils/timelineEnd.js')

const token = (u, pro = false) => {
  const mid = Buffer.from(JSON.stringify({ u, pro, exp: Date.now() + 60000 })).toString('base64url')
  return `v1.${mid}.${crypto.createHmac('sha256', 'test-secret').update(mid).digest('hex')}`
}
// a token whose claims were changed after signing (pro: true added by the browser)
const forged = (u) => {
  const real = token(u, false)
  const mid = Buffer.from(JSON.stringify({ u, pro: true, exp: Date.now() + 60000 })).toString('base64url')
  return `v1.${mid}.${real.split('.')[2]}`
}

const checker = { premium: { paula: true }, down: false, calls: [] }
const fakeChecker = async (url) => {
  checker.calls.push(url)
  if (checker.down) throw new Error('connect ECONNREFUSED')
  const user = decodeURIComponent(url.split('/premium/')[1])
  return new Response(JSON.stringify({ username: user, premium: !!checker.premium[user], premium_expires_at: null }), { status: 200 })
}
gate._test.setFetch(fakeChecker)

let server, base
before(async () => {
  const app = express()
  app.use(express.json())
  app.use('/api/render', renderRouter)
  app.use('/api/pro-status', proRouter)
  server = app.listen(0)
  await new Promise(r => server.once('listening', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => { server.close(); gate._test.resetFetch(); fs.rmSync(dir, { recursive: true, force: true }) })
beforeEach(() => {
  gate._test.clearCache()
  gate._test.setFetch(fakeChecker)
  checker.down = false
  checker.calls = []
  delete process.env.LANDSCAPE_EDITOR_PRO_ONLY
})

const clip = (seconds, extra = {}) => ({ id: `c${seconds}`, type: 'video', url: '/api/upload/files/none.mp4', duration: seconds, startTime: 0, endTime: seconds, timelinePosition: 0, ...extra })
const short = (seconds, w = 1080, h = 1920) => ({ timeline: { tracks: [{ id: 'v', type: 'video', clips: [clip(seconds)] }], outputWidth: w, outputHeight: h, fps: 30 } })
const send = async (auth, body) => {
  const r = await fetch(`${base}/api/render`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) })
  return { status: r.status, body: await r.json() }
}
const render = (user, body, pro = false) => send(token(user, pro), body)

test('the numbers: 2 minutes free, 3 with Pro, unknown is free', () => {
  assert.equal(gate.MAX_SHORT_SECONDS, 120)
  assert.equal(gate.PRO_MAX_SHORT_SECONDS, 180)
  assert.equal(gate.shortMaxSeconds(true), 180)
  for (const v of [false, null, undefined, 'true', 1]) assert.equal(gate.shortMaxSeconds(v), 120)
})

test('a free user: up to 2:00 renders (float drift tolerated), without asking the checker', async () => {
  for (const s of [5, 120, 120.005]) {
    const r = await render('freddy', short(s))
    assert.equal(r.status, 200, `${s} s: ${JSON.stringify(r.body)}`)
  }
  assert.equal(checker.calls.length, 0, 'no Pro lookup for a Short within the free limit')
})

test('a free user: a Short over 2:00 that Pro could make is refused with 403 and the Pro page', async () => {
  const r = await render('freddy', short(150))
  assert.equal(r.status, 403)
  assert.deepEqual(r.body, {
    error: 'A Short can be at most 2 minutes; this timeline is 2:30',
    code: 'short_too_long',
    maxSeconds: 120,
    length: 150,
    pro: false,
    upgrade_url: 'https://3speak.tv/wallet/freddy#pro',
  })
  assert.deepEqual(checker.calls, ['https://checker.test/premium/freddy'])
})

test('a free user over 3:00 gets 400 without an upgrade link (Pro would not fit it either)', async () => {
  const r = await render('freddy', short(200))
  assert.equal(r.status, 400)
  assert.equal(r.body.code, 'short_too_long')
  assert.equal(r.body.maxSeconds, 120)
  assert.equal(r.body.upgrade_url, undefined)
})

test('Pro from the signed token: up to 3:00, no lookup; 3:01 is refused for Pro too', async () => {
  assert.equal((await render('tina', short(180), true)).status, 200)
  assert.equal((await render('tina', short(150), true)).status, 200)
  assert.equal(checker.calls.length, 0)
  const r = await render('tina', short(181), true)
  assert.equal(r.status, 400)
  assert.equal(r.body.maxSeconds, 180)
  assert.equal(r.body.pro, true)
  assert.equal(r.body.upgrade_url, undefined)
})

test('Pro from the checker when the token predates the upgrade', async () => {
  assert.equal((await render('paula', short(170))).status, 200)
  assert.deepEqual(checker.calls, ['https://checker.test/premium/paula'])
})

test('a token edited in the browser to say pro is not signed in at all', async () => {
  const r = await send(forged('freddy'), short(150))
  assert.equal(r.status, 401)
})

test('checker down: the landscape gate fails open, the Shorts length fails closed (free)', async () => {
  checker.down = true
  const r = await render('freddy', short(150))
  assert.equal(r.status, 403)
  assert.equal(r.body.maxSeconds, 120)
  // a Pro token still works without the checker
  assert.equal((await render('tina', short(150), true)).status, 200)
})

test('the rule stays on when LANDSCAPE_EDITOR_PRO_ONLY=false switches the landscape gate off', async () => {
  process.env.LANDSCAPE_EDITOR_PRO_ONLY = 'false'
  assert.equal((await render('freddy', short(150))).status, 403)
  assert.equal((await render('paula', short(150))).status, 200)
})

test('measured as the render measures it: the end of the last clip on any track', async () => {
  // 100 s of footage placed at 0:50 on a second track ends at 2:30
  const two = { timeline: { tracks: [
    { id: 'v1', type: 'video', clips: [clip(30)] },
    { id: 'v2', type: 'video', clips: [clip(100, { timelinePosition: 50 })] },
  ], outputWidth: 1080, outputHeight: 1920 } }
  assert.equal((await render('freddy', two)).status, 403)
  assert.equal((await render('tina', two, true)).status, 200)
  // a sound or caption track that runs on counts too (the render is cut to the longest track)
  const music = { timeline: { tracks: [
    { id: 'v', type: 'video', clips: [clip(60)] },
    { id: 'm', type: 'audio', clips: [{ id: 'm1', type: 'audio', url: 'https://cdn.example/song.mp3', startTime: 0, endTime: 150, timelinePosition: 0 }] },
  ], outputWidth: 720, outputHeight: 1280 } }
  assert.equal((await render('freddy', music)).status, 403)
})

test('times sent as strings or junk can not slip past: the check and the render use one sum', async () => {
  // "5" + 100 is "5100" in JavaScript: the render would make 85 minutes of it, so the check sees that too
  const strings = { timeline: { tracks: [{ id: 'v', type: 'video', clips: [clip(100, { timelinePosition: '5' })] }], outputWidth: 1080, outputHeight: 1920 } }
  assert.equal(timelineEnd(strings.timeline.tracks), 5100)
  assert.equal((await render('tina', strings, true)).status, 400)
  const junk = { timeline: { tracks: [{ id: 'v', type: 'video', clips: [clip(10, { endTime: 'x' })] }], outputWidth: 1080, outputHeight: 1920 } }
  const r = await render('tina', junk, true)
  assert.equal(r.status, 400)
  assert.match(r.body.error, /Invalid timeline/)
})

test('landscape and audio renders are not held to the Shorts length', async () => {
  assert.equal((await render('tina', short(300, 1920, 1080), true)).status, 200)
  const audio = { timeline: { output: 'audio', tracks: [{ id: 'a', type: 'audio', clips: [{ id: 'a1', type: 'audio', url: '/api/upload/files/none.mp3', startTime: 0, endTime: 600, timelinePosition: 0, audioEnabled: true, volume: 100 }] }] } }
  assert.equal((await render('freddy', audio)).status, 200)
})

test('timelineEnd', () => {
  assert.equal(timelineEnd([{ clips: [{ timelinePosition: 0, startTime: 0, endTime: 10 }] }, { clips: [{ timelinePosition: 5, startTime: 2, endTime: 20 }] }]), 23)
  assert.equal(timelineEnd([]), 0)
  assert.equal(timelineEnd(undefined), 0)
  assert.equal(timelineEnd([{ clips: null }, null, { clips: [null] }]), 0)
})

const status = async (auth) => (await fetch(`${base}/api/pro-status`, { headers: auth ? { Authorization: `Bearer ${auth}` } : {} })).json()

test('GET /api/pro-status says Pro for the Shorts length, also with the landscape gate off', async () => {
  assert.equal((await status(token('tina', true))).pro, true)
  assert.equal((await status(token('paula'))).pro, true)
  assert.equal((await status(token('freddy'))).pro, false)
  process.env.LANDSCAPE_EDITOR_PRO_ONLY = 'false'
  gate._test.clearCache()
  const off = await status(token('paula'))
  assert.equal(off.reason, 'disabled')
  assert.equal(off.pro, true)
  checker.down = true
  gate._test.clearCache()
  assert.equal((await status(token('freddy'))).pro, null)
})
