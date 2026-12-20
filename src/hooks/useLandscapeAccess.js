import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../utils/backendSelector'
import { fetchLandscapeAccess, accessFromRefusal, shortRefusalSaysFree } from '../utils/landscapeAccess'
import { setProLimit } from '../utils/limits'

/**
 * May this user make landscape videos (3Speak Pro, utils/landscapeAccess.js)? Asked from the
 * backend once 3Speak sent the sign-in (the editor only runs in 3Speak's iframe, main.jsx).
 * The audio editor never asks: it is free. `access` is null until answered (nothing locked).
 * markRefused(body): the render route said 403 pro_required, so lock now.
 *
 * The same answer says whether the user is Pro at all (`access.pro`), which gives a Short
 * 3 minutes instead of 2 (utils/limits.js). `pro` is true only for a known `true`: no sign-in,
 * a question still out, a failed one, or another account's answer all count as free.
 * markShortRefused(body): the render route refused a Short as too long for a free user.
 */
export function useLandscapeAccess({ session, audioMode }) {
  const [access, setAccess] = useState(null)
  const [checking, setChecking] = useState(false)
  const [pro, setPro] = useState(false)
  const token = session?.token || null
  const user = session?.user || null
  const live = useRef(null)
  const answeredFor = useRef(null) // the account the Pro answer is about

  // The module limit first, then the state, so the render the state change causes reads the new limit
  const applyPro = useCallback((value) => {
    const p = value === true
    setProLimit(p)
    setPro(p)
  }, [])

  const ask = useCallback(async () => {
    if (audioMode) return null
    if (!token) {
      answeredFor.current = null
      applyPro(false)
      return null
    }
    // another account (or none answered yet): free until its own answer is in
    if (answeredFor.current !== user) applyPro(false)
    live.current?.abort()
    const ac = new AbortController()
    live.current = ac
    setChecking(true)
    try {
      const a = await fetchLandscapeAccess({ url: api('/api/pro-status'), token, user, signal: ac.signal })
      if (!ac.signal.aborted) {
        answeredFor.current = user
        applyPro(a.pro)
        setAccess(a)
      }
      return a
    } catch {
      return null // aborted: a newer question replaced it
    } finally {
      if (live.current === ac) { live.current = null; setChecking(false) }
    }
  }, [audioMode, token, user, applyPro])

  useEffect(() => {
    ask()
    return () => live.current?.abort()
  }, [ask])

  const markRefused = useCallback((body) => {
    applyPro(false)
    setAccess(accessFromRefusal(body, user))
  }, [user, applyPro])
  const markShortRefused = useCallback((body) => {
    if (shortRefusalSaysFree(body)) applyPro(false)
  }, [applyPro])
  return { access, checking, recheck: ask, markRefused, pro, markShortRefused }
}
