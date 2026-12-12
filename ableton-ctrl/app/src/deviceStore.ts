/**
 * The device's own copy of what the instrument remembers — kiosk only.
 *
 * On the Pi, saved patterns used to live only in Chromium's localStorage.
 * That survives a clean reboot, but Chromium writes it lazily, so a power cut
 * (the normal way an instrument is switched off) can lose the last saves, and
 * a new browser profile or origin loses everything. So in kiosk mode every
 * `drumsynth.v1.*` key is also written to a file on the device by the local
 * server (ableton-ctrl/pi/serve.mjs → ~/.local/state/ephnim/store.json),
 * outside the repo and the build, so `ephnim update`, a rebuild or a wiped
 * browser profile never touch it. The server writes it atomically and syncs
 * it to disk before answering.
 *
 *   boot:   file ─▶ localStorage   (before the app renders; the file wins)
 *   change: localStorage ─▶ file   (the whole namespace, latest write wins)
 *
 * Off the Pi (Mac dev, Vercel, /?bench) none of this runs: the endpoint isn't
 * there and the app keeps using localStorage alone.
 */
import { KIOSK } from './kiosk.ts'

const PREFIX = 'drumsynth.v1.'
const ENDPOINT = '/__ephnim/store'

/** Off until the file has been read, so a write can never overwrite the
    device copy with a browser that hasn't been given it yet. */
let enabled = false
let inFlight = false
let pending = false

function snapshot(): Record<string, string> {
  const out: Record<string, string> = {}
  const ls = window.localStorage
  for (let i = 0; i < ls.length; i++) {
    const key = ls.key(i)
    if (!key || !key.startsWith(PREFIX)) continue
    const value = ls.getItem(key)
    if (value != null) out[key] = value
  }
  return out
}

async function push(): Promise<void> {
  if (inFlight) {
    pending = true
    return
  }
  inFlight = true
  try {
    do {
      pending = false
      const res = await fetch(ENDPOINT, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Ephnim': '1' },
        body: JSON.stringify(snapshot()),
      })
      if (!res.ok) console.warn(`device store: save refused (${res.status})`)
    } while (pending)
  } catch (err) {
    console.warn('device store: save failed', err)
  } finally {
    inFlight = false
  }
}

/** Copy the device's file into localStorage. Await before rendering. */
export async function hydrateFromDevice(): Promise<void> {
  if (!KIOSK) return
  try {
    // Never hold the instrument back for long: the server is local and answers
    // in milliseconds, so a slow answer means something is wrong.
    const abort = new AbortController()
    const timer = window.setTimeout(() => abort.abort(), 3000)
    const res = await fetch(ENDPOINT, {
      cache: 'no-store',
      headers: { 'X-Ephnim': '1' },
      signal: abort.signal,
    }).finally(() => window.clearTimeout(timer))
    if (!res.ok) return // no server endpoint: localStorage alone
    const data: unknown = await res.json()
    const stored =
      data && typeof data === 'object' && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : {}
    const keys = Object.keys(stored).filter(
      (k) => k.startsWith(PREFIX) && typeof stored[k] === 'string',
    )
    enabled = true
    if (keys.length === 0) {
      // First boot with the device store: hand it what the browser holds.
      void push()
      return
    }
    const ls = window.localStorage
    // The file is the truth: drop keys it doesn't hold, then copy it in.
    for (const key of Object.keys(snapshot())) if (!(key in stored)) ls.removeItem(key)
    for (const key of keys) ls.setItem(key, stored[key] as string)
  } catch (err) {
    console.warn('device store: could not read', err)
  }
}

/** Call after any write to a `drumsynth.v1.*` localStorage key. */
export function mirrorToDevice(): void {
  if (enabled) void push()
}
