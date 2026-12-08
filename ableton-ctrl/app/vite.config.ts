import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

const TONE_FILE = fileURLToPath(new URL('./src/transport/outputTone.defaults.ts', import.meta.url))
const TONE_KEYS = [
  'volume',
  'lowGain',
  'lowFreq',
  'midGain',
  'midFreq',
  'midQ',
  'highGain',
  'highFreq',
] as const

/**
 * The workbench's (/?bench) one write: "Save as device default" rewrites
 * src/transport/outputTone.defaults.ts, which the Pi build then plays with.
 * Dev server only — a build has no such endpoint. It takes numbers for the
 * known keys and nothing else, so it can only ever write that one small file.
 */
function benchSave(): Plugin {
  return {
    name: 'bench-save',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__bench/output-tone', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('POST only')
          return
        }
        let body = ''
        req.on('data', (chunk) => {
          body += chunk
          if (body.length > 4096) req.destroy()
        })
        req.on('end', () => {
          try {
            const raw = JSON.parse(body) as Record<string, unknown>
            const lines = TONE_KEYS.map((key) => {
              const v = raw[key]
              if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`bad ${key}`)
              return `  ${key}: ${Math.round(v * 100) / 100},`
            })
            writeFileSync(
              TONE_FILE,
              [
                "// The device's saved output tone — written by the workbench's \"Save as device",
                '// default" (/?bench, dev server only). Committed, so the Pi build plays with it.',
                "import type { OutputTone } from './outputTone.ts'",
                '',
                'export const OUTPUT_TONE_DEFAULTS: OutputTone = {',
                ...lines,
                '}',
                '',
              ].join('\n'),
            )
            res.statusCode = 204
            res.end()
          } catch (err) {
            res.statusCode = 400
            res.end(String(err))
          }
        })
      })
    },
  }
}

/**
 * The Sound Laboratory's SEND TO GH: writes the shape's distance field
 * (chladni-editor/fieldExport.ts) for Grasshopper to read. Dev server only.
 * Files go to PAD_FIELD_DIR, or pad-fields/ beside this config: <name>.field.bin
 * and .json, and the same again as latest.* — the .bin first, the .json last,
 * so a Grasshopper watching latest.field.json reads a whole pair.
 */
function padFieldExport(): Plugin {
  const dir = resolve(process.env.PAD_FIELD_DIR ?? fileURLToPath(new URL('./pad-fields', import.meta.url)))
  const write = (file: string, data: string | Buffer) => {
    const tmp = `${file}.tmp`
    writeFileSync(tmp, data)
    renameSync(tmp, file)
  }
  return {
    name: 'pad-field-export',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__pad/field', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('POST only')
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        req.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 64 * 1024 * 1024) req.destroy()
          else chunks.push(chunk)
        })
        req.on('end', () => {
          try {
            const raw = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              name?: unknown
              meta?: unknown
              bin?: unknown
            }
            if (typeof raw.bin !== 'string' || typeof raw.meta !== 'object' || raw.meta === null) {
              throw new Error('needs meta and bin')
            }
            const name = String(raw.name ?? 'field').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 64) || 'field'
            const bin = Buffer.from(raw.bin, 'base64')
            const json = JSON.stringify(raw.meta)
            mkdirSync(dir, { recursive: true })
            for (const stem of [name, 'latest']) write(join(dir, `${stem}.field.bin`), bin)
            for (const stem of [name, 'latest']) write(join(dir, `${stem}.field.json`), json)
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ dir, name }))
          } catch (err) {
            res.statusCode = 400
            res.end(String(err))
          }
        })
      })
      server.middlewares.use('/__pad/kit', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('POST only')
          return
        }
        let body = ''
        req.on('data', (chunk) => {
          body += chunk
          if (body.length > 64 * 1024) req.destroy()
        })
        req.on('end', () => {
          try {
            const raw = JSON.parse(body) as { kit?: unknown; pads?: unknown }
            if (!Array.isArray(raw.pads)) throw new Error('needs pads')
            const kit = String(raw.kit ?? 'kit').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 64) || 'kit'
            const pads = raw.pads.map((p) => {
              if (p === null) return null
              const { slot, voice, name } = p as Record<string, unknown>
              const stem = String(name).replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 64)
              return { slot: Number(slot), voice: String(voice), json: `${stem}.field.json` }
            })
            const json = JSON.stringify({ version: 1, kit, sentAt: new Date().toISOString(), pads })
            mkdirSync(dir, { recursive: true })
            write(join(dir, `${kit}.kit.json`), json)
            write(join(dir, 'latest.kit.json'), json)
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ dir, kit }))
          } catch (err) {
            res.statusCode = 400
            res.end(String(err))
          }
        })
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), benchSave(), padFieldExport()],
})
