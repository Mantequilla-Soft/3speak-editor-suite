import { describe, it, expect, beforeEach, vi } from 'vitest'

// Uploads to the editor backend (src/utils/serverUpload.js): the render's own
// uploads go the same way as imports, so a big file never goes up in one
// request (a proxy may refuse a big body; the browser only says
// "Failed to fetch"), and a file already on its way is not sent twice.

vi.mock('../src/utils/editorAuth', () => ({
  authHeaders: async () => ({ Authorization: 'Bearer test' }),
  authFetch: (url, opts) => globalThis.fetch(url, opts),
  dropToken: () => {},
}))

let requests // every request the backend got: { method, url, size }
let onServer // hash -> answer of GET /api/upload/by-hash
let failUploads

function sizeOf(body) {
  if (body instanceof Blob) return body.size
  if (body instanceof FormData) return [...body.values()].reduce((n, v) => n + (v.size || 0), 0)
  return 0
}

function installFakes() {
  requests = []
  onServer = new Map()
  failUploads = false
  globalThis.fetch = vi.fn(async (url, opts = {}) => {
    const method = opts.method || 'GET'
    requests.push({ method, url, size: 0 })
    const json = (status, data) => ({ ok: status < 300, status, json: async () => data })
    const byHash = url.match(/\/api\/upload\/by-hash\/(\w+)/)
    if (byHash) return onServer.has(byHash[1]) ? json(200, onServer.get(byHash[1])) : json(404, { error: 'not found' })
    if (url.endsWith('/api/upload/chunked/init')) {
      const { size } = JSON.parse(opts.body)
      const chunkSize = 4 * 1024 * 1024
      return json(200, { uploadId: 'u1', chunkSize, chunks: Math.ceil(size / chunkSize) })
    }
    if (url.endsWith('/api/upload/chunked/u1/complete')) return json(200, { url: '/api/upload/files/big.mp4', filename: 'big.mp4' })
    return json(500, {})
  })
  globalThis.XMLHttpRequest = class {
    constructor() { this.upload = { addEventListener: (ev, fn) => { this.onUploadProgress = fn } } }
    open(method, url) { this.method = method; this.url = url }
    setRequestHeader() {}
    send(body) {
      requests.push({ method: this.method, url: this.url, size: sizeOf(body) })
      setTimeout(() => {
        if (failUploads) { this.onerror(); return }
        this.onUploadProgress?.({ lengthComputable: true, loaded: 1, total: 2 })
        this.status = 200
        this.responseText = JSON.stringify({ url: '/api/upload/files/small.mp4', filename: 'small.mp4' })
        this.onload()
      }, 5)
    }
  }
}

const file = (bytes, name = 'clip.mp4', fill = 1) => new File([new Uint8Array(bytes).fill(fill)], name, { type: 'video/mp4' })
const uploadsSent = () => requests.filter(r => r.method === 'POST' && /\/api\/upload(\?|$)/.test(r.url))

describe('uploads to the editor backend', () => {
  beforeEach(() => {
    vi.resetModules()
    installFakes()
  })

  it('sends a small file in one request, with its hash', async () => {
    const { uploadToServer } = await import('../src/utils/serverUpload.js')
    const info = await uploadToServer(file(1024), 'clip.mp4')
    expect(info.url).toBe('/api/upload/files/small.mp4')
    expect(uploadsSent()).toHaveLength(1)
    expect(uploadsSent()[0].url).toMatch(/\/api\/upload\?hash=[0-9a-f]{64}$/)
  })

  it('sends a big file in chunks, never one request bigger than a chunk', async () => {
    const { uploadToServer, CHUNKED_FROM_BYTES } = await import('../src/utils/serverUpload.js')
    const big = file(CHUNKED_FROM_BYTES * 2 + 123, 'PXL_20261207_162907046.TS.mp4')
    const info = await uploadToServer(big, big.name)
    expect(info.url).toBe('/api/upload/files/big.mp4')
    expect(uploadsSent()).toHaveLength(0)
    const puts = requests.filter(r => r.method === 'PUT')
    expect(puts.length).toBe(Math.ceil(big.size / (4 * 1024 * 1024)))
    expect(Math.max(...puts.map(r => r.size))).toBeLessThanOrEqual(4 * 1024 * 1024)
    expect(puts.reduce((n, r) => n + r.size, 0)).toBe(big.size)
  })

  it('sends nothing when the backend already has the file', async () => {
    const { uploadToServer } = await import('../src/utils/serverUpload.js')
    const f = file(2048)
    const { createSHA256 } = await import('hash-wasm')
    const h = await createSHA256()
    h.update(new Uint8Array(await f.arrayBuffer()))
    onServer.set(h.digest('hex'), { url: '/api/upload/files/known.mp4', encodeState: 'done' })
    const progress = vi.fn()
    const info = await uploadToServer(f, f.name, progress)
    expect(info.url).toBe('/api/upload/files/known.mp4')
    expect(requests.filter(r => r.method !== 'GET')).toHaveLength(0)
    expect(progress).toHaveBeenCalledWith(1)
  })

  it('uploads the same File once: the render waits for the background upload', async () => {
    const { uploadToServer, pendingUpload } = await import('../src/utils/serverUpload.js')
    const f = file(1024)
    const background = uploadToServer(f, f.name)
    expect(pendingUpload(f)).toBe(background)
    const progress = vi.fn()
    const forRender = uploadToServer(f, f.name, progress)
    expect(forRender).toBe(background)
    await forRender
    expect(uploadsSent()).toHaveLength(1)
    expect(progress).toHaveBeenCalled()
    // and later calls get the finished answer without a new request
    await uploadToServer(f, f.name)
    expect(uploadsSent()).toHaveLength(1)
  })

  it('forgets a failed upload, so the next try sends it again', async () => {
    const { uploadToServer, pendingUpload } = await import('../src/utils/serverUpload.js')
    const f = file(1024)
    failUploads = true
    await expect(uploadToServer(f, f.name)).rejects.toThrow()
    expect(pendingUpload(f)).toBeNull()
    failUploads = false
    const info = await uploadToServer(f, f.name)
    expect(info.url).toBe('/api/upload/files/small.mp4')
    expect(uploadsSent()).toHaveLength(2)
  })
})
