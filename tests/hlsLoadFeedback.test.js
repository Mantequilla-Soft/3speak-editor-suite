// A 3Speak video handed over by its link (the watch page's "Post as Short"):
// the editor reads its size as soon as the browser knows it, and says it is
// loading meanwhile instead of showing an empty timeline.
import { describe, it, expect, vi } from 'vitest'
import { onVideoSize, downloadOverlayOf } from '../src/utils/hlsHelper.js'

// A stand-in <video>: size unknown until "metadata" arrives
function fakeVideo() {
  const v = new EventTarget()
  v.videoWidth = 0
  v.videoHeight = 0
  return v
}

describe('onVideoSize', () => {
  it('answers at loadedmetadata, without waiting for a decoded frame', () => {
    // A stream recording's first frame is at about 1.4 s: paused at 0:00 no
    // frame ever comes, so loadeddata / canplay never fire
    const v = fakeVideo()
    const done = vi.fn()
    onVideoSize(v, done)
    v.videoWidth = 1920
    v.videoHeight = 1080
    v.dispatchEvent(new Event('loadedmetadata'))
    expect(done).toHaveBeenCalledWith(1920, 1080)
  })

  it('waits while the size is still unknown, and takes a later event', () => {
    const v = fakeVideo()
    const done = vi.fn()
    onVideoSize(v, done)
    v.dispatchEvent(new Event('loadedmetadata'))
    expect(done).not.toHaveBeenCalled()
    v.videoWidth = 854
    v.videoHeight = 480
    v.dispatchEvent(new Event('canplay'))
    expect(done).toHaveBeenCalledWith(854, 480)
  })
})

describe('downloadOverlayOf', () => {
  const library = [{ id: 'a', name: 'badadib - just a test' }]

  it('shows a download in progress with its name and progress', () => {
    expect(downloadOverlayOf({ a: { status: 'downloading', progress: 0.4 } }, library, null, 'Media'))
      .toEqual({ name: 'badadib - just a test', progress: 0.4 })
  })

  it('shows a link still being read, before it is on the timeline', () => {
    expect(downloadOverlayOf({}, [], { name: 'badadib - just a test' }, 'Media'))
      .toEqual({ name: 'badadib - just a test', progress: 0 })
    expect(downloadOverlayOf({}, [], { name: '' }, 'Media')).toEqual({ name: 'Media', progress: 0 })
  })

  it('a running download wins over the link being read', () => {
    expect(downloadOverlayOf({ a: { status: 'downloading', progress: 0.9 } }, library, { name: 'other' }, 'Media').progress).toBe(0.9)
  })

  it('nothing to show: no popup', () => {
    expect(downloadOverlayOf({ a: { status: 'done', progress: 1 } }, library, null, 'Media')).toBeNull()
    expect(downloadOverlayOf(undefined, undefined, null)).toBeNull()
  })
})
