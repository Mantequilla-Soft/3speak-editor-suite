// Which editor this page is: the shorts video editor (default) or the audio
// editor (podcasts, music, voice), chosen by the page that opens it:
// ?mode=audio. Fixed for the life of the page.
export function readEditorMode(search = typeof window !== 'undefined' ? window.location.search : '') {
  try {
    return new URLSearchParams(search).get('mode') === 'audio' ? 'audio' : 'video'
  } catch {
    return 'video'
  }
}

export const EDITOR_MODE = readEditorMode()
export const isAudioMode = EDITOR_MODE === 'audio'

// ?use=video: the page takes the finished video back instead of posting it
// (3Speak's "Shorts editor" in an own Short's Edit: the render replaces that
// Short's video). The send buttons then read "Use this video".
export function readUseVideo(search = typeof window !== 'undefined' ? window.location.search : '') {
  try {
    return new URLSearchParams(search).get('use') === 'video'
  } catch {
    return false
  }
}

export const isUseVideo = readUseVideo()
