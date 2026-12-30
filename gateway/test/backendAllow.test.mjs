import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickRegistered, JOB_ID } from '../src/backendAllow.js'

const backends = [
  { apiEndpoint: 'https://editor.3speak.tv' },
  { apiEndpoint: 'https://3speak-editor-api.okinoko.io/' },
  { apiEndpoint: null },
]

test('a registered backend is allowed, with or without a trailing slash', () => {
  assert.equal(pickRegistered('https://editor.3speak.tv', backends), 'https://editor.3speak.tv')
  assert.equal(pickRegistered('https://editor.3speak.tv/', backends), 'https://editor.3speak.tv')
  assert.equal(pickRegistered('https://3speak-editor-api.okinoko.io', backends), 'https://3speak-editor-api.okinoko.io')
})

test('anything else is refused (the 2026-12-30 SSRF tries)', () => {
  for (const raw of ['https://httpbin.org/anything', 'http://redis:3200/', 'http://mongodb:27017', 'http://172.17.0.1:80',
    'http://backend:3102', 'https://editor.3speak.tv.evil.example', 'https://editor.3speak.tv@evil.example', '', undefined, null, ['x']]) {
    assert.equal(pickRegistered(raw, backends), null, String(raw))
  }
})

test('job ids are plain ids, never a path', () => {
  assert.ok(JOB_ID.test('5f0c6c1e-2b7a-4f0e-9d8e-1a2b3c4d5e6f'))
  for (const id of ['../health', 'x/../../admin', 'a?b', 'a%2Fb', '', 'x'.repeat(101)]) assert.ok(!JOB_ID.test(id), id)
})
