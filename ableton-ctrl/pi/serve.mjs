#!/usr/bin/env node
/**
 * Ephnim's local web server on the Raspberry Pi: serves the built app
 * (ableton-ctrl/app/dist) to the kiosk browser on the same machine. No
 * dependencies, nothing but Node's own http — the app is static, the sound
 * is synthesized in the browser, so there is nothing else to run.
 *
 *   node ableton-ctrl/pi/serve.mjs            127.0.0.1:4173
 *   EPHNIM_PORT=8080 EPHNIM_HOST=0.0.0.0 ...  (e.g. to open it from the Mac)
 *
 * It also keeps the device's copy of what the instrument remembers (saved
 * patterns and the rest of the app's `drumsynth.v1.*` storage) at
 * /__ephnim/store — see app/src/deviceStore.ts. The file lives in
 * ~/.local/state/ephnim/store.json, outside the repo and the build, so a
 * reboot, `ephnim update` or a new browser profile never wipes it.
 *
 * Run by systemd as ephnim-web.service (see ./ephnim), which restarts it if
 * it ever exits. It exits on purpose when there is no build yet, so the
 * service keeps retrying until `ephnim update` has produced one.
 */
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import {
  closeSync,
  createReadStream,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = resolve(process.env.EPHNIM_DIST ?? join(HERE, '..', 'app', 'dist'))
const HOST = process.env.EPHNIM_HOST ?? '127.0.0.1'
const PORT = Number(process.env.EPHNIM_PORT ?? 4173)

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8',
}

/** The kiosk launcher's control folder (kiosk.sh: $XDG_RUNTIME_DIR/ephnim).
    As a system service there is no XDG_RUNTIME_DIR, but it is always
    /run/user/<uid> for the user the service runs as. */
const RUN = join(process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`, 'ephnim')

/** A way out for a page that asks (the app no longer shows an exit button;
    `ephnim desktop` is the way out now): mark the
    exit for the launcher and close the kiosk's Chromium — the same thing
    `ephnim desktop` does from a shell. */
function exitToDesktop() {
  mkdirSync(RUN, { recursive: true })
  writeFileSync(join(RUN, 'exit-to-desktop'), '')
  execFile('pkill', ['-f', '--', '--user-data-dir=.*/ephnim/chromium'], () => {})
}

// ── Device store ────────────────────────────────────────────────────────

const STATE = join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'ephnim')
const STORE = process.env.EPHNIM_STORE ?? join(STATE, 'store.json')
const STORE_MAX_BYTES = 8 * 1024 * 1024
const STORE_PREFIX = 'drumsynth.v1.'

function readStore() {
  try {
    return readFileSync(STORE, 'utf8')
  } catch {
    return '{}'
  }
}

/** Write the store so a power cut leaves either the old file or the new one:
    a temp file, synced, renamed over the old one, then the folder synced. */
function writeStore(text) {
  mkdirSync(STATE, { recursive: true })
  const tmp = `${STORE}.tmp`
  const fd = openSync(tmp, 'w')
  try {
    writeFileSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  // The previous version is kept beside it, just in case.
  if (existsSync(STORE)) renameSync(STORE, `${STORE}.bak`)
  renameSync(tmp, STORE)
  const dir = openSync(STATE, 'r')
  try {
    fsyncSync(dir)
  } finally {
    closeSync(dir)
  }
}

/** Only an object of `drumsynth.v1.*` strings is kept; null if it isn't one. */
function validStore(body) {
  let data
  try {
    data = JSON.parse(body)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const out = {}
  for (const [key, value] of Object.entries(data)) {
    if (key.startsWith(STORE_PREFIX) && typeof value === 'string') out[key] = value
  }
  return out
}

function handleStore(req, res) {
  // Same rule as /__ephnim/desktop: only the app's own requests carry this
  // header, and a page elsewhere can't add it without a preflight.
  if (req.headers['x-ephnim'] !== '1') {
    res.writeHead(403).end()
    return
  }
  if (req.method === 'GET') {
    const text = readStore()
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(text)
    return
  }
  if (req.method !== 'PUT') {
    res.writeHead(405, { Allow: 'GET, PUT' }).end()
    return
  }
  const chunks = []
  let size = 0
  let tooBig = false
  req.on('data', (chunk) => {
    size += chunk.length
    if (size > STORE_MAX_BYTES) tooBig = true
    else chunks.push(chunk)
  })
  req.on('end', () => {
    if (tooBig) {
      res.writeHead(413).end()
      return
    }
    const data = validStore(Buffer.concat(chunks).toString('utf8'))
    if (!data) {
      res.writeHead(400).end()
      return
    }
    try {
      writeStore(JSON.stringify(data))
      res.writeHead(204).end()
    } catch (err) {
      console.error(`ephnim-web: could not save the store: ${err.message}`)
      res.writeHead(500).end()
    }
  })
}

if (!existsSync(join(ROOT, 'index.html'))) {
  console.error(`ephnim-web: no build at ${ROOT} — run \`ableton-ctrl/pi/ephnim update\``)
  process.exit(1)
}

/** The file a URL path names inside ROOT, or null if it leaves ROOT. */
function fileFor(urlPath) {
  let path
  try {
    path = decodeURIComponent(urlPath.split('?')[0])
  } catch {
    return null
  }
  const full = normalize(join(ROOT, path))
  return full === ROOT || full.startsWith(ROOT + sep) ? full : null
}

const server = createServer((req, res) => {
  if ((req.url ?? '').split('?')[0] === '/__ephnim/store') {
    handleStore(req, res)
    return
  }
  if (req.url === '/__ephnim/desktop') {
    // Only the kiosk page asks, with its own header; a page elsewhere could
    // not send that header without a preflight, which is never answered.
    if (req.method !== 'POST' || req.headers['x-ephnim'] !== '1') {
      res.writeHead(403).end()
      return
    }
    res.writeHead(204).end()
    // Answer first, so the page is not torn down mid-request.
    setTimeout(() => {
      try {
        exitToDesktop()
      } catch (err) {
        console.error(`ephnim-web: could not leave the kiosk: ${err.message}`)
      }
    }, 150)
    return
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end()
    return
  }
  let file = fileFor(req.url ?? '/')
  if (!file) {
    res.writeHead(400).end()
    return
  }
  let stat = existsSync(file) ? statSync(file) : null
  if (stat?.isDirectory()) {
    file = join(file, 'index.html')
    stat = existsSync(file) ? statSync(file) : null
  }
  // A missing file is a 404; any other path is the page (one page app).
  if (!stat && extname(file)) {
    res.writeHead(404).end()
    return
  }
  if (!stat) {
    file = join(ROOT, 'index.html')
    stat = statSync(file)
  }
  // Vite fingerprints everything under assets/, so those never change under
  // the same name; the page itself is always re-read, so an update shows on
  // the next reload.
  const immutable = file.startsWith(join(ROOT, 'assets') + sep)
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  createReadStream(file).pipe(res)
})

server.on('error', (err) => {
  console.error(`ephnim-web: ${err.message}`)
  process.exit(1)
})

server.listen(PORT, HOST, () => {
  console.log(`ephnim-web: serving ${ROOT} on http://${HOST}:${PORT}`)
})

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)))
}
