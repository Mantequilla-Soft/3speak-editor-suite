import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isPlainFileName } from '../src/utils/uploadFiles.js'

test('our own upload names are plain file names', () => {
  for (const n of ['5f0c6c1e-2b7a-4f0e-9d8e-1a2b3c4d5e6f.mp4', 'abc_480p.mp4', 'abc_master.mp4', 'abc_dn-light.mp4', 'x.bin', 'a.MOV']) {
    assert.ok(isPlainFileName(n), n)
  }
})

test('a path is never a plain file name (the 2026-12-30 traversal)', () => {
  // Express decodes ..%2F..%2Fetc%2Fpasswd in :filename to this
  for (const n of ['../../../etc/passwd', '..', '.', '.env', '../.env', 'a/b.mp4', 'a\\b.mp4', '/etc/hostname', '..%2Fetc',
    'a b.mp4', '', 'x'.repeat(201), null, undefined, ['a.mp4']]) {
    assert.ok(!isPlainFileName(n), String(n))
  }
})
