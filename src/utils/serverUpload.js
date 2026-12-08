// Uploads to the editor backend, shared by every part of the editor (imports,
// the render's own uploads, the audio template). A file is hashed first: if
// the backend already has it, nothing is sent at all. Otherwise small files go
// in one request, big ones in parallel chunks, so no single request is ever
// bigger than a chunk (a proxy in front of the API may refuse a big body
// before the backend sees it; the browser then only says "Failed to fetch").
// The same File is uploaded once: a second call while it is on its way, or
// after it is done, gets the same answer.

import { createSHA256 } from 'hash-wasm'
import { api, getBackendUrl } from './backendSelector'
import { authHeaders, authFetch, dropToken } from './editorAuth'

// Upload requests (whole small files or chunks of big ones) in flight at once,
// shared by every upload; the rest wait for a free slot. Kept under the
// browser's 6 connections per host (the API is HTTP/1.1).
const MAX_PARALLEL_REQUESTS = 4
let activeRequests = 0
const requestQueue = []
function withUploadSlot(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeRequests++
      task().then(resolve, reject).finally(() => {
        activeRequests--
        const next = requestQueue.shift()
        if (next) next()
      })
    }
    if (activeRequests < MAX_PARALLEL_REQUESTS) run()
    else requestQueue.push(run)
  })
}

// Files above this go up in chunks (size set by the backend), several at once
export const CHUNKED_FROM_BYTES = 8 * 1024 * 1024
const CHUNK_ATTEMPTS = 4

// One XHR (for upload progress), signed in (utils/editorAuth). Resolves the JSON answer; rejects with .status
// set. A 401 drops the token and tries once more with a fresh one.
async function sendXhr(method, url, body, onProgress, retried = false) {
  const auth = await authHeaders()
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(method, url)
    xhr.setRequestHeader('Authorization', auth.Authorization)
    if (body instanceof Blob && !(body instanceof File)) xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    if (onProgress) {
      xhr.upload.addEventListener('progress', (e) => {
        if (e.lengthComputable) onProgress(e.loaded / e.total)
      })
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText)) } catch { reject(new Error('Invalid response from server')) }
      } else if (xhr.status === 401 && !retried) {
        dropToken()
        resolve(sendXhr(method, url, body, onProgress, true))
      } else {
        const err = new Error(`Upload failed: ${xhr.status}`)
        err.status = xhr.status
        reject(err)
      }
    }
    xhr.onerror = () => reject(new Error('Upload network error'))
    xhr.send(body)
  })
}

async function postJson(url, body) {
  const res = await authFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`)
  return res.json()
}

// SHA-256 of a file, read in pieces so a big file never sits in memory whole
// (crypto.subtle cannot hash in pieces). About a second per few hundred MB.
async function hashFile(file) {
  const hasher = await createSHA256()
  const piece = 8 * 1024 * 1024
  for (let offset = 0; offset < file.size; offset += piece) {
    hasher.update(new Uint8Array(await file.slice(offset, offset + piece).arrayBuffer()))
  }
  return hasher.digest('hex')
}

// Send a big file as chunks in parallel (retrying each a few times), then
// have the backend join them. Resolves what POST /api/upload would answer.
async function uploadInChunks(file, name, onProgress, hash) {
  const { uploadId, chunkSize, chunks } = await postJson(api('/api/upload/chunked/init'), { name, size: file.size, hash })
  const sent = new Array(chunks).fill(0)
  const report = () => onProgress?.(sent.reduce((a, b) => a + b, 0) / file.size)
  let failed = false

  const sendChunk = async (index) => {
    const blob = file.slice(index * chunkSize, Math.min(file.size, (index + 1) * chunkSize))
    for (let attempt = 1; ; attempt++) {
      if (failed) return
      try {
        await withUploadSlot(() => (failed
          ? Promise.resolve()
          : sendXhr('PUT', api(`/api/upload/chunked/${uploadId}/${index}`), blob, (f) => { sent[index] = f * blob.size; report() })))
        sent[index] = blob.size
        report()
        return
      } catch (err) {
        sent[index] = 0
        report()
        // 4xx means the chunk itself is wrong; retrying will not help
        if (attempt >= CHUNK_ATTEMPTS || (err.status >= 400 && err.status < 500)) {
          failed = true
          throw err
        }
        await new Promise(r => setTimeout(r, 1000 * 2 ** (attempt - 1)))
      }
    }
  }

  await Promise.all(Array.from({ length: chunks }, (_, i) => sendChunk(i)))
  return postJson(api(`/api/upload/chunked/${uploadId}/complete`), {})
}

// File (or Blob) -> { promise, listeners }: one upload per file, finished or not
const uploads = new WeakMap()

async function sendToServer(file, name, onProgress) {
  let data = null
  let hash = null
  try {
    hash = await hashFile(file)
    const res = await fetch(api(`/api/upload/by-hash/${hash}`), { cache: 'no-store' })
    if (res.ok) {
      data = await res.json()
      console.log(`[upload] ${name} already on the server, upload skipped (${data.encodeState})`)
      onProgress(1)
    }
  } catch (err) {
    console.warn(`[upload] Hash check skipped for ${name}: ${err.message}`)
  }
  if (!data && file.size > CHUNKED_FROM_BYTES) {
    data = await uploadInChunks(file, name, onProgress, hash)
  } else if (!data) {
    const formData = new FormData()
    formData.append('file', file, name)
    const query = hash ? `?hash=${hash}` : ''
    data = await withUploadSlot(() => sendXhr('POST', api(`/api/upload${query}`), formData, onProgress))
  }
  const backendUrl = getBackendUrl()
  const url = backendUrl && data.url && data.url.startsWith('/') ? `${backendUrl}${data.url}` : data.url
  return { ...data, url }
}

/**
 * Upload a file for the backend (480p encode, rendering). onProgress(0..1).
 * Resolves { url (absolute), filename, duration, browserSafe, encodes, reused?, encodeState? }.
 * A failed upload is forgotten, so the next call tries again.
 */
export function uploadToServer(file, name, onProgress) {
  let entry = uploads.get(file)
  if (!entry) {
    const listeners = new Set()
    entry = { listeners, last: 0 }
    const report = (p) => {
      entry.last = p
      for (const fn of listeners) fn(p)
    }
    entry.promise = sendToServer(file, name || file.name || 'upload', report)
    entry.promise.catch(() => { if (uploads.get(file) === entry) uploads.delete(file) })
    uploads.set(file, entry)
  }
  if (onProgress) {
    entry.listeners.add(onProgress)
    if (entry.last) onProgress(entry.last)
    const drop = () => entry.listeners.delete(onProgress)
    entry.promise.then(drop, drop)
  }
  return entry.promise
}

/** The upload of this file that is on its way or done, if any (for tests and callers that only wait). */
export function pendingUpload(file) {
  return uploads.get(file)?.promise || null
}
