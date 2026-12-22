// Node's default per-address connect timeout (250 ms) is too short over a slow VPN: the IPv4 attempt is dropped before
// it connects, and every Telegram or Discord request fails with ETIMEDOUT. Raise it, never lower it.
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'

export const CONNECT_ATTEMPT_MS = 2500

if (getDefaultAutoSelectFamilyAttemptTimeout() < CONNECT_ATTEMPT_MS) {
  setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_MS)
}
