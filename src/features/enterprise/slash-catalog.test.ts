import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  readPinnedSlashKeys,
  slashPinsStorageKey,
  togglePinnedSlashKey,
  writePinnedSlashKeys,
} from './slash-catalog'

function memoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem(key: string) { return store.get(key) ?? null },
    setItem(key: string, value: string) { store.set(key, value) },
    raw: store,
  }
}

test('persists, toggles, deduplicates, and scopes pinned slash keys safely', () => {
  const storage = memoryStorage()
  assert.deepEqual(readPinnedSlashKeys(storage, 'orgA:user1'), [])

  const first = writePinnedSlashKeys(storage, 'orgA:user1', ['skill:a', 'skill:a', 'connector:dingtalk', ''])
  assert.deepEqual(first, ['skill:a', 'connector:dingtalk'])
  assert.deepEqual(readPinnedSlashKeys(storage, 'orgA:user1'), ['skill:a', 'connector:dingtalk'])
  assert.deepEqual(readPinnedSlashKeys(storage, 'orgB:user2'), [])

  assert.deepEqual(togglePinnedSlashKey(first, 'skill:b'), ['skill:b', 'skill:a', 'connector:dingtalk'])
  assert.deepEqual(togglePinnedSlashKey(first, 'skill:a'), ['connector:dingtalk'])
})

test('recovers cleanly from corrupt storage payloads and enforces bounds', () => {
  const storage = memoryStorage()
  storage.setItem(slashPinsStorageKey('corrupt'), '{bad json')
  assert.deepEqual(readPinnedSlashKeys(storage, 'corrupt'), [])

  const many = Array.from({ length: 60 }, (_, index) => `skill:${index}`)
  const saved = writePinnedSlashKeys(storage, 'bounded', many)
  assert.equal(saved.length, 40)
  assert.equal(saved[0], 'skill:0')
})
