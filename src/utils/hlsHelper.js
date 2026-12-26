// hls.js (about 400 KB) is its own chunk, loaded the first time an HLS
// stream plays: most editor sessions never need it
let hlsModule = null
const loadHls = () => (hlsModule ||= import('hls.js').then(m => m.default))
const mseSupported = () => typeof window !== 'undefined' && !!(window.MediaSource || window.ManagedMediaSource || window.WebKitMediaSource)

/**
 * Calls `done(width, height)` once `video` knows its picture size. The size is
 * known at loadedmetadata: waiting for a decoded frame (loadeddata, canplay)
 * never ends for a paused stream whose first frame comes after 0:00 (stream
 * recordings start at about 1.4 s), so that probe sat out its whole timeout
 * and the editor stayed empty meanwhile. `done` may be called more than once.
 */
export function onVideoSize(video, done) {
  const check = () => {
    if (video.videoWidth > 0 && video.videoHeight > 0) done(video.videoWidth, video.videoHeight)
  }
  for (const name of ['loadedmetadata', 'loadeddata', 'canplay']) video.addEventListener(name, check)
}

/**
 * What the "Downloading Media" popup shows, or null: a download in progress
 * (`hlsDownloads`: { [libraryId]: { status, progress } }), else a link the
 * parent page handed over that is still being read (`loadingMedia`: { name }),
 * so the editor is never empty while a 3Speak video is on its way.
 */
export function downloadOverlayOf(hlsDownloads, library, loadingMedia, fallbackName = '') {
  const downloading = Object.entries(hlsDownloads || {}).find(([, d]) => d.status === 'downloading')
  if (downloading) {
    const [id, info] = downloading
    const item = (library || []).find(l => l.id === id)
    return { name: item?.name || fallbackName, progress: info.progress }
  }
  if (loadingMedia) return { name: loadingMedia.name || fallbackName, progress: 0 }
  return null
}

/**
 * Check if a URL is an HLS stream (.m3u8)
 * Also matches proxied manifests whose .m3u8 target sits in the query string,
 * e.g. https://player.example/hls?u=https%3A%2F%2F...%2Fmanifest.m3u8
 */
export function isHlsUrl(url) {
  if (!url || typeof url !== 'string') return false
  try {
    const { pathname, searchParams } = new URL(url)
    if (pathname.endsWith('.m3u8')) return true
    for (const value of searchParams.values()) {
      try {
        if (new URL(value).pathname.endsWith('.m3u8')) return true
      } catch {}
    }
    return false
  } catch {
    return url.includes('.m3u8')
  }
}

/**
 * Attach HLS.js to a video/audio element if the URL is HLS.
 * Returns a handle to destroy (hls.js attaches to it once loaded), or null
 * when the browser plays it natively or the URL is not HLS.
 */
export function attachHls(element, url) {
  if (!element || !url) return null
  if (!isHlsUrl(url)) return null

  // Safari has native HLS support
  if (element.canPlayType('application/vnd.apple.mpegurl')) {
    element.src = url
    return null
  }

  if (!mseSupported()) {
    console.warn('[hlsHelper] HLS.js not supported in this browser')
    return null
  }

  // A handle right away (callers keep it to destroy it); hls.js attaches once loaded
  const handle = {
    hls: null,
    destroyed: false,
    destroy() {
      handle.destroyed = true
      if (handle.hls) handle.hls.destroy()
      handle.hls = null
    }
  }
  loadHls().then((Hls) => {
    if (handle.destroyed) return
    if (!Hls.isSupported()) {
      console.warn('[hlsHelper] HLS.js not supported in this browser')
      return
    }
    const hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      // Use anonymous crossOrigin to work with COEP: credentialless
      xhrSetup: (xhr) => {
        xhr.withCredentials = false
      }
    })
    handle.hls = hls

    hls.loadSource(url)
    hls.attachMedia(element)

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      console.log('[hlsHelper] Manifest parsed, levels:', hls.levels.length)
    })

    hls.on(Hls.Events.ERROR, (event, data) => {
      console.error('[hlsHelper] HLS error:', data.type, data.details, data.fatal ? '(FATAL)' : '')
      if (data.fatal) {
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          console.log('[hlsHelper] Retrying load...')
          hls.startLoad()
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          console.log('[hlsHelper] Recovering media error...')
          hls.recoverMediaError()
        }
      }
    })
  }).catch((err) => console.error('[hlsHelper] hls.js did not load:', err))

  return handle
}

/**
 * Destroy an HLS instance safely.
 */
export function destroyHls(hlsInstance) {
  if (hlsInstance) {
    hlsInstance.destroy()
  }
}

/**
 * Get duration of an HLS stream by loading metadata.
 * Returns a promise that resolves with the duration in seconds.
 */
export async function getHlsDuration(url) {
  const Hls = await loadHls().catch(() => null)
  return new Promise((resolve) => {
    if (!Hls || !Hls.isSupported()) {
      const video = document.createElement('video')
      video.preload = 'metadata'
      video.src = url
      video.onloadedmetadata = () => {
        resolve(video.duration)
        video.removeAttribute('src')
      }
      video.onerror = () => resolve(10)
      return
    }

    const video = document.createElement('video')
    const hls = new Hls({
      enableWorker: false,
      xhrSetup: (xhr) => {
        xhr.withCredentials = false
      }
    })

    const cleanup = () => {
      hls.destroy()
      video.removeAttribute('src')
    }

    hls.loadSource(url)
    hls.attachMedia(video)

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      video.onloadedmetadata = () => {
        const duration = video.duration
        cleanup()
        resolve(isFinite(duration) ? duration : 10)
      }
    })

    hls.on(Hls.Events.ERROR, (event, data) => {
      if (data.fatal) {
        cleanup()
        resolve(10)
      }
    })

    setTimeout(() => {
      cleanup()
      resolve(10)
    }, 10000)
  })
}
