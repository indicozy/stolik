// Connect timeout (VPN fix): importing a chat adapter raises Node's per-address connect timeout to at least 2500 ms, so
// a slow VPN does not make the IPv4 attempt drop before it connects. No network here: only the net default is checked.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'
import '../src/adapters/chat/telegram-direct.ts'

test('importing telegram-direct raises the connect attempt timeout to at least 2500 ms', () => {
  assert.ok(getDefaultAutoSelectFamilyAttemptTimeout() >= 2500)
})
