// 3Speak Pro: a Short may be 3 minutes instead of 2 (utils/limits.js). Pro comes from the backend's
// GET /api/pro-status; only a known `true` counts, so unknown or still loading is the free 2 minutes.
// The render route enforces the same rule (backend/src/proGate.js shortLengthRefusal).
import { describe, it, expect, afterEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as limits from '../src/utils/limits'
import { aspectHintKey } from '../src/utils/projectFormat'
import { isShortRefusal, shortRefusalSaysFree, shortRefusalText, normalizeAccess } from '../src/utils/landscapeAccess'
import { submitRender } from '../src/utils/renderQueue'
import { t } from '../src/i18n'
import FormatsPanel from '../src/components/FormatsPanel'
import LengthLimitNotice from '../src/components/LengthLimitNotice'

const clip = (end) => ({ timelinePosition: 0, startTime: 0, endTime: end })
const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

afterEach(() => {
  limits.setProLimit(false)
  limits.setProjectLimit('9:16')
})

describe('maxSecondsFor', () => {
  it('a Short is 2 minutes, 3 for Pro; only pro === true is Pro', () => {
    expect(limits.MAX_SHORT_SECONDS).toBe(120)
    expect(limits.PRO_MAX_SHORT_SECONDS).toBe(180)
    expect(limits.maxSecondsFor('video', '9:16')).toBe(120)
    expect(limits.maxSecondsFor('video', '9:16', { pro: true })).toBe(180)
    for (const pro of [false, null, undefined, 'true', 1]) expect(limits.maxSecondsFor('video', '9:16', { pro })).toBe(120)
  })
  it('landscape, classic, square and the audio editor are the same for everyone', () => {
    for (const a of ['16:9', '4:3', '1:1']) {
      expect(limits.maxSecondsFor('video', a)).toBe(600)
      expect(limits.maxSecondsFor('video', a, { pro: true })).toBe(600)
    }
    expect(limits.maxSecondsFor('audio', '9:16', { pro: true })).toBe(3 * 60 * 60)
  })
})

describe('the page limit follows Pro', () => {
  it('starts free; setProLimit(true) gives the Short 3 minutes, anything else takes it back', () => {
    const long = [{ clips: [clip(150)] }]
    expect(limits.isProLimit()).toBe(false)
    expect(limits.MAX_TIMELINE_SECONDS).toBe(120)
    expect(limits.isOverTimelineLimit(long)).toBe(true)
    expect(limits.setProLimit(true)).toBe(180)
    expect(limits.isProLimit()).toBe(true)
    expect(limits.MAX_TIMELINE_SECONDS).toBe(180)
    expect(limits.maxTimelineText()).toBe('3 minutes')
    expect(limits.atMostText()).toBe('A Short can be at most 3 minutes.')
    expect(limits.isOverTimelineLimit(long)).toBe(false)
    expect(limits.isOverTimelineLimit([{ clips: [clip(180.005)] }])).toBe(false)
    expect(limits.isOverTimelineLimit([{ clips: [clip(181)] }])).toBe(true)
    for (const v of [null, undefined, 'true', false]) {
      limits.setProLimit(true)
      limits.setProLimit(v)
      expect(limits.MAX_TIMELINE_SECONDS).toBe(120)
    }
  })
  it('Pro is kept when the shape changes, and only the Short gets more', () => {
    limits.setProLimit(true)
    limits.setProjectLimit('16:9')
    expect(limits.MAX_TIMELINE_SECONDS).toBe(600)
    limits.setProjectLimit('9:16')
    expect(limits.MAX_TIMELINE_SECONDS).toBe(180)
    limits.setProLimit(false)
    expect(limits.MAX_TIMELINE_SECONDS).toBe(120)
  })
})

describe('the backend says Pro', () => {
  it('reads pro from /api/pro-status; a missing or failed answer is not Pro', () => {
    expect(normalizeAccess({ landscapeAllowed: true, pro: true, reason: 'token' }).pro).toBe(true)
    expect(normalizeAccess({ landscapeAllowed: true, pro: null, reason: 'lookup_failed' }).pro).toBe(null)
    expect(normalizeAccess(null).pro).toBe(null)
  })
  it('a too-long Short refused by the render route reaches the editor with a message in its language', async () => {
    const body = { error: 'A Short can be at most 2 minutes; this timeline is 2:30', code: 'short_too_long', maxSeconds: 120, length: 150, pro: false, upgrade_url: 'https://3speak.tv/wallet/freddy#pro' }
    const err = await submitRender({ send: async () => json(body, 403) }).catch(e => e)
    expect(isShortRefusal(err)).toBe(true)
    expect(err.body).toEqual(body)
    expect(shortRefusalSaysFree(err.body)).toBe(true)
    expect(shortRefusalText(err.body)).toBe('A Short can be at most 2 minutes.')
    // a Pro user over 3 minutes: the limit stays Pro's
    const proBody = { ...body, maxSeconds: 180, length: 200, pro: true }
    expect(shortRefusalSaysFree(proBody)).toBe(false)
    expect(shortRefusalText(proBody)).toBe('A Short can be at most 3 minutes.')
    expect(isShortRefusal({ code: 'pro_required' })).toBe(false)
  })
})

describe('copy', () => {
  it('the shape picker tells a Pro user 3 minutes, everyone else 2', () => {
    expect(t(aspectHintKey('9:16', false))).toBe('Vertical, up to 2 minutes, posted as a Short')
    expect(t(aspectHintKey('9:16', true))).toBe('Vertical, up to 3 minutes, posted as a Short')
    expect(t(aspectHintKey('9:16', null))).toBe('Vertical, up to 2 minutes, posted as a Short')
    expect(t(aspectHintKey('16:9', true))).toBe('Widescreen video, up to 10 minutes')
  })

  it('Export as: a 2:30 timeline renders as a Short for Pro only', () => {
    const props = { projectAspect: '9:16', viewAspect: null, onViewAspect: () => {}, tracks: [], fileStore: null, onUpdateClip: () => {}, selectedClipId: null, onSelectClip: () => {}, timelineEnd: 150, buildPayload: async () => ({}), canRender: true, renderBlocked: null, canSend: true, onSend: () => {} }
    const free = renderToStaticMarkup(createElement(FormatsPanel, props))
    expect(free).toContain('Shorts are at most 2 minutes: trim the timeline to render a 9:16 one.')
    expect(free).toMatch(/<button class="formats-chip" aria-pressed="false" disabled="" title="A Short can be at most 2 minutes.">/)
    const pro = renderToStaticMarkup(createElement(FormatsPanel, { ...props, pro: true }))
    expect(pro).not.toContain('Shorts are at most')
    expect(pro).not.toContain('A Short can be at most')
    // over 3 minutes: Pro is told its own limit
    const tooLong = renderToStaticMarkup(createElement(FormatsPanel, { ...props, pro: true, timelineEnd: 200 }))
    expect(tooLong).toContain('Shorts are at most 3 minutes')
  })

  it('the length notice: 3 minutes for Pro; a free user whose Short fits 3 minutes is pointed to Pro', () => {
    limits.setProLimit(true)
    const pro = renderToStaticMarkup(createElement(LengthLimitNotice, { length: 200, onClose: () => {} }))
    expect(pro).toContain('A Short can be at most 3 minutes.')
    expect(pro).toContain('the marked 3:00 line')
    expect(pro).not.toContain('With 3Speak Pro')

    limits.setProLimit(false)
    const url = 'https://3speak.tv/wallet/freddy#pro'
    const free = renderToStaticMarkup(createElement(LengthLimitNotice, { length: 150, onClose: () => {}, proUpsellUrl: url }))
    expect(free).toContain('A Short can be at most 2 minutes.')
    expect(free).toContain('the marked 2:00 line')
    expect(free).toContain('With 3Speak Pro, Shorts can be up to 3 minutes.')
    expect(free).toContain(`href="${url}"`)
    expect(free).toContain('target="_blank"')
    // longer than Pro's limit too, or Pro not known as false: no offer
    expect(renderToStaticMarkup(createElement(LengthLimitNotice, { length: 200, onClose: () => {}, proUpsellUrl: url }))).not.toContain('With 3Speak Pro')
    expect(renderToStaticMarkup(createElement(LengthLimitNotice, { length: 150, onClose: () => {} }))).not.toContain('With 3Speak Pro')
  })
})
