import { useEffect, useCallback, useRef, useState } from 'react'
import { api, getBackendUrl } from '../utils/backendSelector'
import { authFetch, currentToken } from '../utils/editorAuth'
import { isProRefusal, isShortRefusal, shortRefusalText } from '../utils/landscapeAccess'
import { hasLayout } from '../utils/remixLayout'
import { getClipChromaKey } from '../utils/chromaKey'
import { uploadPersonMasks, personKeyPayload } from '../utils/personRender'
import { normalizeColor } from '../utils/clipColor'
import { normalizeMotion } from '../utils/stickerMotion'
import { renderExtras } from '../utils/renderExtras'
import { measureWordLayout } from '../utils/textMeasure'
import { motionFields } from '../utils/motionEdits'
import { duckPlans, localDuckPlan } from '../utils/duck'
import { outputSize } from '../utils/outputSize'
import { normalizeCaptions } from '../utils/captions'
import { emojiUrlsOf } from '../utils/captionSources'
import { loadCreditOf, isMusicLoad } from '../utils/loadCredit'
import { podcastEpisodeOf } from '../utils/podcastEpisode'
import { reframeForRender, exportSizes } from '../utils/exportAs'
import { submitRender, pollRender, statusPhase } from '../utils/renderQueue'
import { uploadToServer } from '../utils/serverUpload'
import { t } from '../i18n'

const isIframe = typeof window !== 'undefined' && window.parent !== window
const GATEWAY_URL = (import.meta.env.VITE_GATEWAY_URL || '').replace(/\/+$/, '')

export function useIframeApi({ addToLibraryAndTimeline, addMusicClip = null, tracks, library, playheadPosition, fileStoreRef, activeAspectRatio, onTogglePlay, audioMode = false, master = null, title = null, chapters = null, captions = null }) {
  const allTracks = tracks
  const parentOriginRef = useRef('*')
  const [renderStatus, setRenderStatus] = useState(null)
  const [theme, setTheme] = useState('dark')
  const [isDesktop, setIsDesktop] = useState(() => {
    // Default: use own viewport when not in iframe, false in iframe until parent tells us
    return !isIframe && typeof window !== 'undefined' && window.matchMedia('(min-width: 768px)').matches
  })
  const pollAbortRef = useRef(null) // stops the submit retries / status polls of the render
  const uploadedPlatesRef = useRef(new Map()) // local clean-plate URL -> server URL
  const activeJobRef = useRef(null) // { jobId, backendEndpoint }
  const remixSourceRef = useRef(null) // { parentAuthor, parentPermlink } when remixing a short
  // Set when a whole video arrives for remixing (no clip range): { clipId, duration }
  // App shows the remix mode picker (stitch / reaction / free edit) for it.
  const [remixPrompt, setRemixPrompt] = useState(null)
  const onTogglePlayRef = useRef(onTogglePlay)
  onTogglePlayRef.current = onTogglePlay
  // The captions' "Show in the video" (on unless switched off), for the poll below
  const captionsBurnRef = useRef(true)
  captionsBurnRef.current = !!captions && captions.burn !== false

  // Compact mode: default to true in iframe, controllable via URL param or postMessage
  // ?compact=true forces it on even outside iframe; ?compact=false disables it in iframe
  const [compactMode, setCompactMode] = useState(() => {
    const params = new URLSearchParams(window.location.search)
    const compactParam = params.get('compact')
    if (compactParam === 'true' || compactParam === '1') return true
    if (compactParam === 'false' || compactParam === '0') return false
    return isIframe // default: compact in iframe, full layout otherwise
  })

  // Read clip range from URL query params (optional)
  const urlClipRange = useRef(() => {
    const params = new URLSearchParams(window.location.search)
    const start = parseFloat(params.get('clipStart') || params.get('start') || '')
    const end = parseFloat(params.get('clipEnd') || params.get('end') || '')
    return {
      clipStart: !isNaN(start) && start >= 0 ? start : null,
      clipEnd: !isNaN(end) && end > 0 ? end : null
    }
  })
  const clipRangeRef = useRef(urlClipRange.current())

  // Drafts: the parent (3Speak) sends who the user is as a signed token
  // ({ token, user, pro, maxProjects, ttlHours } or null + reason), and asks
  // before closing so the editor can offer to save (closeRequest counts up).
  const [draftSession, setDraftSession] = useState(undefined) // undefined = not told yet
  const [draftContext, setDraftContext] = useState({ hasMedia: false, reason: null })
  const [closeRequest, setCloseRequest] = useState(0)
  // A remix (someone else's video, posted under it): the original travels with
  // the export (remixSource) and with the draft (restoreRemixSource)
  const [remixing, setRemixing] = useState(false)
  // The person's playlist covers (from 3Speak, asked for by the audiograms): [{ title, url }]; null = not asked or no answer yet
  const [playlistCovers, setPlaylistCovers] = useState(null)
  // A published episode for the video podcast (open-video-podcast), or null
  const [podcastEpisode, setPodcastEpisode] = useState(null)
  // A link from the parent page still being read before it is on the timeline
  // ({ name }): the "Downloading Media" popup shows it (utils/hlsHelper.js)
  const [loadingMedia, setLoadingMedia] = useState(null)
  // Texts written in 3Speak's own post editor (edit-text): requestId -> { resolve, timer }
  const textEditsRef = useRef(new Map())

  const sendToParent = useCallback((type, payload = {}) => {
    if (!isIframe) return
    window.parent.postMessage({ source: '3speak-editor', type, ...payload }, parentOriginRef.current)
  }, [])

  // Listen for messages from parent
  useEffect(() => {
    if (!isIframe) return

    const handleMessage = async (event) => {
      const { data } = event
      if (!data || !data.type) return

      if (parentOriginRef.current === '*' && event.origin) {
        parentOriginRef.current = event.origin
      }

      switch (data.type) {
        case 'load-media': {
          const { name, mediaType, clipStart, clipEnd, parentAuthor, parentPermlink } = data
          // A file the creator picked on the parent page (the shorts uploader's
          // "Edit this video"): posted as a File, because the parent's blob: URL
          // is not readable from this origin. Treated like a recording made here,
          // with its own blob URL and the File kept for the render upload.
          const file = data.file instanceof Blob ? data.file : null
          const url = file ? URL.createObjectURL(file) : data.url
          // "Use this sound" on 3Speak: the sound goes on the music track with
          // its credit, which goes back with the post while the clip is used
          if (addMusicClip && isMusicLoad(data, file)) {
            await addMusicClip(url, String(name || 'Sound').slice(0, 200), loadCreditOf(data.credit))
            break
          }
          if (url && mediaType) {
            // Track remix source so rendered output posts as a comment under the original short
            if (parentAuthor && parentPermlink) {
              remixSourceRef.current = { parentAuthor, parentPermlink }
              setRemixing(true)
            }
            // Clip range: message params override URL params
            const range = {}
            const urlRange = clipRangeRef.current
            if (clipStart != null || urlRange.clipStart != null) {
              range.clipStart = clipStart != null ? clipStart : urlRange.clipStart
            }
            if (clipEnd != null || urlRange.clipEnd != null) {
              range.clipEnd = clipEnd != null ? clipEnd : urlRange.clipEnd
            }
            const label = name || file?.name || t('app.importedMedia')
            // A 3Speak video by its link takes a few seconds to read: say so meanwhile
            if (!file) setLoadingMedia({ name: label })
            let added = null
            try {
              added = await addToLibraryAndTimeline(url, label, mediaType, file ? { ...range, file } : range)
            } finally {
              if (!file) setLoadingMedia(null)
            }
            // The remix picker (stitch / reaction / free edit) is for someone else's
            // video. The creator's own file just goes on the timeline.
            if (added && !file && mediaType === 'video' && range.clipStart == null && range.clipEnd == null) {
              setRemixPrompt(added)
            }
            // Clear URL params after first use so they don't apply to subsequent clips
            clipRangeRef.current = { clipStart: null, clipEnd: null }
          }
          break
        }

        case 'set-theme': {
          const newTheme = data.theme === 'light' ? 'light' : 'dark'
          setTheme(newTheme)
          document.documentElement.setAttribute('data-theme', newTheme)
          break
        }

        case 'set-compact': {
          setCompactMode(data.compact !== false)
          break
        }

        case 'set-desktop': {
          setIsDesktop(data.isDesktop === true)
          break
        }

        case 'toggle-play': {
          onTogglePlayRef.current?.()
          break
        }

        case 'drafts-session': {
          setDraftSession(data.session && typeof data.session.token === 'string' ? data.session : null)
          setDraftContext({ hasMedia: !!data.hasMedia, reason: data.reason || null })
          break
        }

        // The audio page's "Video podcast": a published episode, straight into the
        // video podcast (no export first). Audio editor only.
        case 'open-video-podcast': {
          const episode = audioMode ? podcastEpisodeOf(data) : null
          if (episode) setPodcastEpisode(episode)
          break
        }

        case 'playlist-covers': {
          const list = Array.isArray(data.covers) ? data.covers : []
          setPlaylistCovers(list
            .filter(c => c && typeof c.url === 'string' && /^https:\/\//.test(c.url))
            .slice(0, 50)
            .map(c => ({ title: String(c.title || '').slice(0, 120), url: c.url })))
          break
        }

        // 3Speak's post editor for a text (editTextInHost): opened, then done or cancelled
        case 'text-edit-open': {
          const job = textEditsRef.current.get(data.requestId)
          if (job) clearTimeout(job.timer)
          break
        }
        case 'text-edited':
        case 'text-edit-cancelled': {
          const job = textEditsRef.current.get(data.requestId)
          if (!job) break
          clearTimeout(job.timer)
          textEditsRef.current.delete(data.requestId)
          job.resolve(data.type === 'text-edited' && typeof data.value === 'string' ? { value: data.value.slice(0, job.maxLength) } : { cancelled: true })
          break
        }

        case 'request-close': {
          setCloseRequest(n => n + 1)
          break
        }

        case 'get-state': {
          sendToParent('state-response', {
            timeline: { tracks, library, playheadPosition },
            // a remix: the original its export goes under
            ...(remixSourceRef.current && { remixSource: remixSourceRef.current })
          })
          break
        }

      }
    }

    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [addToLibraryAndTimeline, addMusicClip, tracks, library, playheadPosition, sendToParent, audioMode])

  // Notify parent that editor is ready (once: a boolean, not the callback, so a
  // new addMusicClip identity never sends it again)
  const canLoadSound = !!addMusicClip
  useEffect(() => {
    if (!isIframe) return
    // `canLoadFile`: load-media takes a `file`. A parent with a local file checks
    // this, since an older editor would ignore the file and open empty.
    // `canSaveDrafts`: the parent may send a drafts session and must ask
    // (request-close) before closing; an older editor gets the plain confirm.
    // `mode` / `canEditAudio`: this is the audio editor (opened with ?mode=audio);
    // it answers "Use this audio" with post-to-3speak { mediaType: 'audio' }.
    // `canLoadSound`: load-media { music: true, credit } puts a sound on the music
    // track with its credit, and musicCredits only names the songs still used.
    // `canFormat`: post-to-3speak carries `format: { aspect, short, durationSec }`
    // (utils/projectFormat.js): a landscape, classic or square video is posted as
    // a normal video, a 9:16 one as a Short; ?aspect= picks the first shape.
    // `canPodcastFromEpisode`: open-video-podcast { url, title, cover, durationSec }
    // opens the video podcast on a published episode (utils/podcastEpisode.js).
    sendToParent('editor-ready', { canLoadFile: true, canSaveDrafts: true, canFormat: true, ...(canLoadSound ? { canLoadSound: true } : {}), ...(audioMode ? { mode: 'audio', canEditAudio: true, canVideoPodcast: true, canPodcastFromEpisode: true } : {}) })
  }, [sendToParent, audioMode, canLoadSound])

  // Abort an active render job
  const abortActiveJob = useCallback(() => {
    const job = activeJobRef.current
    if (!job) return

    let abortUrl
    if (GATEWAY_URL && job.backendEndpoint) {
      abortUrl = `${GATEWAY_URL}/api/render/${job.jobId}/abort?backend=${encodeURIComponent(job.backendEndpoint)}`
    } else {
      abortUrl = api(`/api/render/${job.jobId}/abort`)
    }

    // no sign-in prompt for an abort (it may run while the page closes): use the token we have
    const tok = currentToken()
    fetch(abortUrl, { method: 'POST', keepalive: true, headers: tok ? { Authorization: `Bearer ${tok}` } : {} }).catch(() => {})

    activeJobRef.current = null
    pollAbortRef.current?.abort()
    pollAbortRef.current = null
  }, [])

  // Abort on page close / unmount
  useEffect(() => {
    const onBeforeUnload = () => abortActiveJob()
    window.addEventListener('beforeunload', onBeforeUnload)

    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      abortActiveJob()
      pollAbortRef.current?.abort()
    }
  }, [abortActiveJob])

  /**
   * Upload a local File to the backend, returns the server URL. The same path
   * as an import (utils/serverUpload.js): hash check, big files in chunks, and
   * a file already on its way (the background upload of a handed-in video) is
   * waited for instead of sent again.
   */
  const uploadFile = useCallback(async (file, name) => (await uploadToServer(file, name || file.name)).url, [])

  /**
   * Upload all blob: files and build the timeline payload with server URLs.
   * `voiceTracks` (auto captions, utils/captionSources.js voiceTracksOf): only
   * these tracks, as an audio timeline for speech to text. `aspect` ("Export
   * as", utils/exportAs.js): render in this shape, footage reframed when it
   * differs from the project's own.
   */
  const buildAndUploadPayload = useCallback(async (onProgress, { voiceTracks = null, aspect = null } = {}) => {
    const reframing = !!aspect && aspect !== activeAspectRatio
    const tracks = voiceTracks || allTracks
    const fileStore = fileStoreRef?.current
    // Collect clips that have blob: URLs but NO serverUrl (need upload)
    // Clips with a serverUrl already have a backend-accessible path
    const blobClips = []
    for (const track of tracks) {
      for (const clip of track.clips) {
        if (clip.url && clip.url.startsWith('blob:') && !clip.serverUrl) {
          const file = fileStore?.get(clip.id) || clip.file
          if (file) {
            blobClips.push({ ...clip, _file: file })
          }
        }
      }
    }

    // Upload blob files, building a map of clipId -> server URL
    const urlOverrides = new Map()

    for (let i = 0; i < blobClips.length; i++) {
      const clip = blobClips[i]
      onProgress(clip.name
        ? t('render.phase.uploadingFile', { name: clip.name, index: i + 1, total: blobClips.length })
        : t('render.phase.uploadingUnnamed', { index: i + 1, total: blobClips.length }))
      const serverUrl = await uploadFile(clip._file, clip.name)
      urlOverrides.set(clip.id, serverUrl)
    }

    // Green screen "static background" clips: their clean plate and its noise
    // map (local PNGs) go up once, the backend keys against them
    const plateUrls = new Map() // clip id -> { plateUrl, noiseUrl } on the server
    const toServer = async (localUrl, name, clip) => {
      if (!localUrl || !/^(blob|data):/.test(localUrl)) return localUrl || null
      let url = uploadedPlatesRef.current.get(localUrl)
      if (!url) {
        onProgress(clip.name ? t('render.phase.uploadingPlate', { name: clip.name }) : t('render.phase.uploadingPlateUnnamed'))
        const blob = await (await fetch(localUrl)).blob()
        url = await uploadFile(blob, name)
        uploadedPlatesRef.current.set(localUrl, url)
      }
      return url
    }
    // Background removal without a green screen: each clip's matte (made in
    // this browser; waited for when it is still being made) goes up once
    const maskUrls = await uploadPersonMasks(tracks, toServer, onProgress)
    for (const track of tracks) {
      for (const clip of track.clips) {
        const key = getClipChromaKey(clip)
        if (key?.mode !== 'static' || !key.plateUrl) continue
        plateUrls.set(clip.id, {
          plateUrl: await toServer(key.plateUrl, 'background-plate.png', clip),
          noiseUrl: await toServer(key.noiseUrl, 'background-noise.png', clip)
        })
      }
    }

    // Build the timeline payload with overridden URLs
    // Prefer serverUrl (already on backend, e.g. /rendered/clip-xxx.mp4) over originalUrl (HLS)
    const mediaUrls = []
    // Render what the preview plays: hidden video tracks are not drawn, muted audio tracks and audio clips
    // with their sound off are silent (the backend applies the same rules for other callers).
    const trackData = tracks.filter(track => !(track.type === 'video' && track.visible === false) && !(track.type === 'audio' && track.muted === true)).map(track => ({
      id: track.id,
      type: track.type,
      name: track.name,
      muted: track.muted === true,
      visible: track.visible !== false,
      clips: track.clips.filter(clip => !(track.type === 'audio' && clip.audioEnabled === false)).map(clip => {
        const url = urlOverrides.get(clip.id) || clip.serverUrl || clip.originalUrl || clip.url
        if (url) {
          mediaUrls.push({ id: clip.id, url, type: clip.type })
        }
        const baseClip = {
          id: clip.id,
          type: clip.type,
          url,
          name: clip.name,
          duration: clip.duration,
          startTime: clip.startTime,
          endTime: clip.endTime,
          timelinePosition: clip.timelinePosition || 0,
          zoom: clip.zoom || 100,
          cropX: clip.cropX || 0,
          cropY: clip.cropY || 0,
          cropWidth: clip.cropWidth || 100,
          cropHeight: clip.cropHeight || 100,
          positionX: clip.positionX || 0,
          positionY: clip.positionY || 0,
          rotation: clip.rotation || 0,
          audioEnabled: clip.audioEnabled !== false,
          volume: Number.isFinite(+clip.volume) ? +clip.volume : 100 // 0 is a real setting (silent), not "unset"
        }
        // Fades of audio clips (the backend's afade), seconds
        if (clip.type === 'audio') {
          if (+clip.fadeIn > 0) baseClip.fadeIn = +clip.fadeIn
          if (+clip.fadeOut > 0) baseClip.fadeOut = +clip.fadeOut
        }
        if (hasLayout(clip)) baseClip.layout = clip.layout
        // Another shape than the project's: the footage follows its face path (utils/reframe.js)
        const reframe = reframeForRender(clip, track.type, reframing)
        if (reframe) baseClip.reframe = reframe

        // Colour adjustments (utils/clipColor.js), same maths as the preview
        const color = (clip.type === 'video' || clip.type === 'image') ? normalizeColor(clip.color) : null
        if (color) baseClip.color = color

        // Looks, transitions, video fades, text outline and word animation (utils/renderExtras.js)
        Object.assign(baseClip, renderExtras(clip, { frame: outputSize(aspect || activeAspectRatio || '16:9') }))

        // Sticker motion (utils/stickerMotion.js), image and text clips
        const motion = (clip.type === 'image' || clip.type === 'text') ? normalizeMotion(clip.motion) : null
        if (motion) baseClip.motion = motion

        // Speed, ramp or still (utils/clipSpeed.js) and keyframes (utils/keyframes.js)
        Object.assign(baseClip, motionFields(clip))

        // Green screen: keyed out in the render, over the tracks below
        const key = getClipChromaKey(clip)
        if (key) {
          baseClip.chromaKey = key.mode === 'person'
            ? personKeyPayload(key, maskUrls.get(clip.id))
            : key.mode === 'static'
            ? { color: 'static', similarity: key.similarity, blend: key.blend, spill: key.spill, plateUrl: plateUrls.get(clip.id)?.plateUrl || null, noiseUrl: plateUrls.get(clip.id)?.noiseUrl || null }
            : { color: key.mode, similarity: key.similarity, blend: key.blend, spill: key.spill }
        }

        // Add color-specific properties for color clips
        if (clip.type === 'color') {
          baseClip.backgroundColor = clip.backgroundColor || '#000000'
          baseClip.gradientEnabled = clip.gradientEnabled || false
          baseClip.gradientEndColor = clip.gradientEndColor || '#ffffff'
          baseClip.gradientAngle = clip.gradientAngle ?? 180
        }

        // Add text-specific properties for text clips
        if (clip.type === 'text') {
          baseClip.text = clip.text || 'Text'
          baseClip.fontSize = clip.fontSize || 48
          baseClip.fontFamily = clip.fontFamily || 'Roboto'
          baseClip.fontColor = clip.fontColor || '#ffffff'
          baseClip.fontWeight = clip.fontWeight || 'normal'
          baseClip.textAlign = clip.textAlign || 'center'
          baseClip.textHAlign = clip.textHAlign || 'center'
          baseClip.backgroundColor = clip.backgroundColor || 'transparent'
          // Text background box properties
          baseClip.textBoxEnabled = clip.textBoxEnabled || false
          baseClip.textBoxColor = clip.textBoxColor || '#000000'
          baseClip.textBoxOpacity = clip.textBoxOpacity ?? 80
          baseClip.textBoxPadding = clip.textBoxPadding ?? 12
          baseClip.textBoxRadius = clip.textBoxRadius ?? 8
          baseClip.textBoxBorderColor = clip.textBoxBorderColor || '#ffffff'
          baseClip.textBoxBorderWidth = clip.textBoxBorderWidth ?? 0

          // Measure actual wrapped lines and widths from the preview DOM
          const previewEl = document.querySelector('.preview-layer-container') || document.querySelector('.global-preview-video')
          if (previewEl) {
            const previewWidth = previewEl.clientWidth
            const padding = 20 // matches preview CSS padding
            // Inside a box the text also has to fit within the box's own padding and
            // border, exactly as it wraps in the preview
            const boxInset = baseClip.textBoxEnabled ? baseClip.textBoxPadding + baseClip.textBoxBorderWidth : 0
            const measurer = document.createElement('div')
            measurer.style.cssText = `position:absolute;left:-9999px;top:-9999px;width:${previewWidth - padding * 2 - boxInset * 2}px;font-size:${baseClip.fontSize}px;font-family:'${baseClip.fontFamily}',sans-serif;font-weight:${baseClip.fontWeight};word-break:break-word;white-space:pre-wrap;line-height:1.2`
            measurer.textContent = baseClip.text
            document.body.appendChild(measurer)
            // Use Range API to extract visual lines
            const range = document.createRange()
            const textNode = measurer.firstChild
            if (textNode) {
              const lines = []
              let lastTop = null
              let lineStart = 0
              for (let i = 0; i <= textNode.length; i++) {
                range.setStart(textNode, Math.max(0, i - 1))
                range.setEnd(textNode, i || 1)
                const rect = range.getBoundingClientRect()
                if (lastTop !== null && rect.top > lastTop + 2) {
                  lines.push(baseClip.text.substring(lineStart, i - 1).trim())
                  lineStart = i - 1
                  while (lineStart < textNode.length && baseClip.text[lineStart] === ' ') lineStart++
                }
                lastTop = rect.top
              }
              lines.push(baseClip.text.substring(lineStart).trim())
              baseClip.wrappedLines = lines.filter(l => l.length > 0)

              // Measure each line's pixel width for accurate box sizing
              let maxLineWidth = 0
              const lineMeasurer = document.createElement('span')
              lineMeasurer.style.cssText = `font-size:${baseClip.fontSize}px;font-family:'${baseClip.fontFamily}',sans-serif;font-weight:${baseClip.fontWeight};white-space:nowrap;position:absolute;left:-9999px;top:-9999px`
              document.body.appendChild(lineMeasurer)
              for (const line of baseClip.wrappedLines) {
                lineMeasurer.textContent = line
                maxLineWidth = Math.max(maxLineWidth, lineMeasurer.getBoundingClientRect().width)
              }
              document.body.removeChild(lineMeasurer)
              // Store as ratio of preview width so backend can scale
              baseClip.measuredMaxLineWidth = maxLineWidth
              baseClip.measuredPreviewWidth = previewWidth
              // Word by word entrance: where each word sits (utils/textMeasure.js)
              if (baseClip.textAnim) baseClip.wordLayout = measureWordLayout(baseClip)
            }
            document.body.removeChild(measurer)
          }
        }

        return baseClip
      })
    }))

    // Auto captions: the speech, as an audio timeline (backend routes/captions.js)
    if (voiceTracks) return { timeline: { output: 'audio', tracks: trackData.filter(t => t.type === 'audio') } }

    // The audio editor renders an MP3 of the audio tracks (backend audioRender.js)
    if (audioMode) {
      // Ducked clips (their own Duck, or the top bar's for music) carry their
      // ramps in their own seconds; the backend applies them per clip
      const plans = duckPlans(tracks, master)
      return {
        timeline: {
          output: 'audio',
          tracks: trackData.filter(t => t.type === 'audio').map(t => (plans
            ? { ...t, clips: t.clips.map(c => (plans[c.id] ? { ...c, duckPlan: localDuckPlan(plans[c.id], c) } : c)) }
            : t)),
          master: {
            loudness: master?.loudness !== false
          },
          ...(title ? { title: String(title).slice(0, 120) } : {}),
          // ID3 chapters: [{ start, end, title }]
          ...(chapters?.length ? { chapters } : {})
        },
        mediaUrls
      }
    }

    // Output dimensions based on aspect ratio (utils/outputSize.js: Shorts at 1080x1920)
    const own = outputSize(activeAspectRatio || '16:9')

    // Measure the preview container so backend can scale pixel values
    const previewEl = document.querySelector('.preview-layer-container') || document.querySelector('.global-preview-video')
    // ("Export as" another shape: sizes scaled so text keeps its size, utils/exportAs.js)
    const { outputWidth, outputHeight, previewWidth, previewHeight } = exportSizes(
      aspect || activeAspectRatio || '16:9',
      previewEl ? previewEl.clientWidth : own.width,
      previewEl ? previewEl.clientHeight : own.height
    )

    // Auto captions: burnt in (unless switched off) and written as subtitle
    // files by the backend (services/captionBurn.js); emoji pictures by URL
    const caps = normalizeCaptions(captions)
    const captionsPayload = caps
      ? { ...caps, burn: captions.burn !== false, ...(caps.style.emoji ? { emojiUrls: emojiUrlsOf(caps.words) } : {}) }
      : null

    return {
      timeline: {
        tracks: trackData,
        outputWidth,
        outputHeight,
        previewWidth,
        previewHeight,
        fps: 30,
        ...(captionsPayload ? { captions: captionsPayload } : {})
      },
      mediaUrls
    }
  }, [allTracks, uploadFile, activeAspectRatio, audioMode, master, title, chapters, captions])

  // Follow the job until it is done (utils/renderQueue.js: its place in the
  // line, then the progress; a hard error ends it, a short outage does not)
  const pollJobStatus = useCallback(async (jobId, backendEndpoint, signal) => {
    const pollUrl = GATEWAY_URL && backendEndpoint
      ? `${GATEWAY_URL}/api/render/${jobId}?backend=${encodeURIComponent(backendEndpoint)}`
      : api(`/api/render/${jobId}`)
    let data
    try {
      data = await pollRender({
        get: () => fetch(pollUrl, { cache: 'no-store', signal }),
        signal,
        onStatus: (d) => setRenderStatus(prev => (d.reconnecting
          ? { ...prev, phase: t('render.phase.reconnecting') }
          : { ...d, status: d.status || 'processing', phase: statusPhase(d) || prev?.phase }))
      })
    } catch (err) {
      if (signal.aborted) return
      data = { jobId, status: 'failed', error: err.message, progress: 0 }
    }
    if (!data || signal.aborted) return
    activeJobRef.current = null
    if (data.status === 'completed') {
      // Build full URL from the backend that rendered it (no gateway: the
      // selected backend, not this page's own origin)
      const base = backendEndpoint || getBackendUrl() || window.location.origin
      const fullUrl = new URL(data.outputUrl, base).href
      // Auto captions' subtitle files sit next to the video. `burnedIn`: the
      // words are in the picture too ("Show in the video"), so 3Speak keeps
      // CC off for them by default; the backend says (it knows when it could
      // not draw them), an older one does not, then the option decides.
      const subtitles = data.subtitles
        ? {
            ...data.subtitles,
            vttUrl: new URL(data.subtitles.vttUrl, base).href,
            srtUrl: new URL(data.subtitles.srtUrl, base).href,
            burnedIn: typeof data.subtitles.burnedIn === 'boolean' ? data.subtitles.burnedIn : captionsBurnRef.current
          }
        : undefined
      setRenderStatus({ ...data, outputUrl: fullUrl, subtitles })
      if (isIframe) {
        sendToParent('render-complete', {
          outputUrl: fullUrl,
          ...(subtitles && { subtitles }),
          ...(remixSourceRef.current && { remixSource: remixSourceRef.current })
        })
      }
    } else {
      setRenderStatus(data)
      if (isIframe) sendToParent('render-failed', { error: data.error })
    }
  }, [sendToParent])

  // Submit render job to backend (or gateway if configured). A busy server is
  // waited for: the job goes in line, or the editor tries again by itself.
  const requestRender = useCallback(async () => {
    pollAbortRef.current?.abort()
    const ac = new AbortController()
    pollAbortRef.current = ac
    try {
      setRenderStatus({ status: 'submitting', progress: 0, phase: t('render.phase.preparing') })

      const payload = await buildAndUploadPayload((phase) => {
        setRenderStatus(prev => ({ ...prev, phase }))
      })

      setRenderStatus({ status: 'submitting', progress: 0, phase: t('render.phase.submitting') })

      const renderUrl = GATEWAY_URL ? `${GATEWAY_URL}/api/render` : api('/api/render')
      const body = JSON.stringify(payload)
      const answer = await submitRender({
        send: () => authFetch(renderUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }),
        signal: ac.signal,
        onWait: ({ seconds, busy }) => setRenderStatus({
          status: 'submitting',
          progress: 0,
          phase: busy ? t('render.phase.busyRetry', { seconds }) : t('render.phase.offlineRetry', { seconds })
        })
      })
      if (!answer || ac.signal.aborted) return

      const { jobId, backendEndpoint } = answer
      activeJobRef.current = { jobId, backendEndpoint }
      setRenderStatus({ jobId, status: answer.status === 'queued' ? 'queued' : 'processing', progress: 0, phase: statusPhase(answer) || t('render.phase.starting'), ...(answer.position ? { position: answer.position } : {}) })
      await pollJobStatus(jobId, backendEndpoint, ac.signal)
    } catch (err) {
      if (ac.signal.aborted) return
      // A landscape render of a free user (backend proGate.js): the editor shows the Pro notice
      if (isProRefusal(err)) {
        const error = t('pro.refused')
        setRenderStatus({ status: 'failed', error, progress: 0, code: err.code, refusal: err.body })
        if (isIframe) sendToParent('render-failed', { error, code: err.code, upgradeUrl: err.body?.upgrade_url })
        return
      }
      // A Short longer than this user's limit (2 minutes, 3 with 3Speak Pro; backend proGate.js)
      if (isShortRefusal(err)) {
        const error = shortRefusalText(err.body)
        setRenderStatus({ status: 'failed', error, progress: 0, code: err.code, refusal: err.body })
        if (isIframe) sendToParent('render-failed', { error, code: err.code, ...(err.body?.upgrade_url ? { upgradeUrl: err.body.upgrade_url } : {}) })
        return
      }
      console.error('[useIframeApi] Render request failed:', err)
      setRenderStatus({ status: 'failed', error: err.message, progress: 0 })
      if (isIframe) {
        sendToParent('render-failed', { error: err.message })
      }
    } finally {
      if (pollAbortRef.current === ac) pollAbortRef.current = null
    }
  }, [buildAndUploadPayload, pollJobStatus, sendToParent])

  const clearRenderStatus = useCallback(() => {
    setRenderStatus(null)
  }, [])

  const clearRemixPrompt = useCallback(() => setRemixPrompt(null), [])
  const clearPodcastEpisode = useCallback(() => setPodcastEpisode(null), [])

  const requestClose = useCallback(() => {
    sendToParent('editor-closed')
  }, [sendToParent])

  // Answer to request-close: close the studio, or stay
  const answerClose = useCallback((close) => {
    sendToParent('close-decision', { close: !!close })
  }, [sendToParent])

  // Ask the parent to sign the user in for drafts (one signature for wallet
  // logins); 'signing-in' until its drafts-session answer arrives
  const requestDraftSignIn = useCallback(() => {
    setDraftContext(c => ({ ...c, reason: 'signing-in' }))
    sendToParent('drafts-sign-in')
  }, [sendToParent])

  // A draft opened: its remix original (or none), so its export posts under it again
  const restoreRemixSource = useCallback((src) => {
    const ok = !!(src && typeof src.parentAuthor === 'string' && src.parentAuthor && typeof src.parentPermlink === 'string' && src.parentPermlink)
    remixSourceRef.current = ok ? { parentAuthor: src.parentAuthor, parentPermlink: src.parentPermlink } : null
    setRemixing(ok)
  }, [])

  const requestPlaylistCovers = useCallback(() => sendToParent('get-playlist-covers'), [sendToParent])

  /**
   * A text written in 3Speak's own post editor (toolbar, emoji, GIFs, images,
   * preview), over the editor. Resolves { value } (done), { cancelled: true },
   * or { unsupported: true } when there is no 3Speak around it or it does not
   * answer within a moment (an older 3Speak): then the text is typed here.
   */
  const editTextInHost = useCallback((value, { kind = 'short-text', maxLength = 5000 } = {}) => new Promise((resolve) => {
    if (!isIframe) { resolve({ unsupported: true }); return }
    const requestId = `t${Date.now()}${Math.random().toString(36).slice(2, 8)}`
    const timer = setTimeout(() => {
      textEditsRef.current.delete(requestId)
      resolve({ unsupported: true })
    }, 1500)
    textEditsRef.current.set(requestId, { resolve, timer, maxLength })
    sendToParent('edit-text', { requestId, kind, value: String(value || ''), maxLength })
  }), [sendToParent])

  return {
    isIframe,
    compactMode,
    playlistCovers,
    requestPlaylistCovers,
    podcastEpisode,
    clearPodcastEpisode,
    editTextInHost,
    isDesktop,
    theme,
    requestRender,
    requestClose,
    sendToParent,
    renderStatus,
    clearRenderStatus,
    remixSource: remixSourceRef.current,
    remixPrompt,
    clearRemixPrompt,
    remixing,
    restoreRemixSource,
    // Remixes save drafts like anything else (the draft keeps the original)
    draftSession,
    draftContext,
    loadingMedia,
    closeRequest,
    answerClose,
    requestDraftSignIn,
    // Uploads what still needs it and builds a render payload (auto captions use it for the speech)
    buildAndUploadPayload
  }
}
