/**
 * The built-in sound source: the same gestures, sounding in this tab instead of
 * in Live. It exists so the prototype can be opened by someone who has no Live
 * set and no bridge running.
 *
 * It answers to the same macro *names* the Ableton rack uses, so no module
 * above it knows which source it is talking to:
 *
 *   Energy          → per-hit loudness and brightness (see kit.ts)
 *   Length          → per-hit decay; the tail Sound Intent draws, made audible
 *   Reverb          → wet send into a synthesized room
 *   Hi Pass Filter  → master high-pass
 *   Saturate        → master waveshaper
 *
 * Energy and Length colour each hit as it is scheduled; the other three are
 * properties of the room, so they hang on the master chain and change what is
 * already sounding — exactly the split FX and Sound Intent describe.
 *
 * Two tracks play through it. MAIN is every tap: the eight Selector identities
 * (see SOUND_TYPE_KIT), or the selected pad for a tap that carries none, both
 * shaped by Sound Intent and held in Rhythmic Intent's loop. MARCH is the
 * generated percussion layer,
 * with its own length and its own fader, which is what lets it sit *behind* the
 * other one. They meet at the room, so FX describes both, and — the part that
 * matters musically — they count from one shared downbeat, `gridTop`.
 *
 *   voice ─▶ voiceGain ─┐
 *                       ▼
 *   main ──▶ mainGain ──┐
 *                       ├─▶ voices ─┬──────────────────┬─▶ sat ─▶ HP ─▶ tone ─▶ out
 *   march ─▶ marchGain ─┘           └─▶ send ─▶ room ──┘
 *
 * `tone` is the output tone (outputTone.ts): the speaker's EQ, the limiter and
 * the master volume — tuned in the workbench (/?bench), not by the player.
 *
 * Each of the eight identities has its own channel fader (`voiceGain`) in
 * front of MAIN — the mixer's level, mute and solo, already resolved to one
 * number by the session. A tap with no identity goes straight to MAIN.
 */

import {
  SOUND_VOICES,
  type DrumParams,
  type EngineStatus,
  type LoopEvent,
  type MacroScope,
  type MarchEvent,
  type SoundEngine,
  type SoundVoiceId,
  type TrackId,
} from './engine.ts'
import {
  KIT,
  KIT_BASE_PITCH,
  MARCH_KIT,
  playVoice,
  resolveDrumVoice,
  resolveSoundVoice,
} from './kit.ts'
import { KIOSK } from '../kiosk.ts'
import { dbToGain, getOutputTone, subscribeOutputTone, type OutputTone } from './outputTone.ts'

/** The master level before the output tone's volume: headroom for the first
    transient of a stack, which slips past the limiter's attack — at 0.85 a
    dense bar still crossed full scale. */
const MASTER_LEVEL = 1.6 // was 0.8; doubled for the physical demo

/**
 * How far ahead of the clock notes are queued.
 *
 * This has to clear one full second: a browser throttles a hidden tab's timers
 * to roughly 1Hz, so the 25ms ticker below fires about once a second whenever
 * the listener is looking at another tab. Web Audio's own scheduling is
 * unaffected by that — a note handed to it lands exactly on time — so queueing
 * well past the throttle interval is what keeps the loop steady. Queue less
 * than the ticker's worst-case gap and the scheduler silently drops every note
 * that falls between two horizons.
 *
 * The cost is that notes sit queued for over a second, which would make a knob
 * turned mid-loop take that long to be heard. `cancel` buys that back by
 * un-scheduling the notes a swap invalidates.
 */
const LOOKAHEAD_S = 1.5
const TICK_MS = 25

/** Enough for a whole song: every section of an arrangement is one long loop
    here. (The bridge keeps its own, smaller cap for a single pattern.) */
const MAX_LOOP_EVENTS = 1024

/** A five-bar March at a 1/16 grid across three voices. */
const MAX_MARCH_EVENTS = 5 * 16 * 3

/** A metronome click: `accent` on the first beat of each bar. */
type ClickEvent = { pos: number; accent: boolean }

/** A hair of head start when a track defines the grid itself, so its own first
    note isn't scheduled at exactly `currentTime` — which is to say, dropped. */
const LAUNCH_LEAD = 0.05

const MACRO_MAX = 127

/** Sound Intent and FX both send 0..127; everything here works in 0..1. */
const unit = (value: number) => Math.min(1, Math.max(0, value / MACRO_MAX))

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

// Nothing to reach for, so `connected` tracks `ready`: this source is up
// exactly when the browser has let its audio context start.
const STATUS_READY: EngineStatus = {
  source: 'builtin',
  connected: true,
  ready: true,
  label: 'Built-in sound',
  labelTitle: 'Synthesized in this tab — Ableton not required',
  tags: [],
}

const STATUS_WAITING: EngineStatus = {
  source: 'builtin',
  connected: false,
  ready: false,
  label: 'Built-in sound — tap to start',
  labelTitle: 'Browsers only allow audio to start from a click or key press',
  tags: [],
}

type QueuedHit = { at: number; sources: AudioScheduledSourceNode[] }

/**
 * One looping track: a sorted event list, how long a pass takes, when pass zero
 * began, and a cursor into the next event to queue.
 *
 * There are two of these because MAIN and MARCH genuinely differ — different
 * lengths, different voices, started and stopped independently — while the
 * machinery of queueing ahead of the clock and taking queued notes back is
 * identical for both.
 */
class LoopTrack<E extends { pos: number }> {
  events: E[] = []
  /** Seconds one pass takes. */
  period = 2
  /** Context time at which pass zero begins. May be in the future: that is a
      track waiting for its downbeat. */
  top = 0
  running = false

  private cursor = { cycle: 0, index: 0 }
  private queued: QueuedHit[] = []

  /** Point the cursor at the first event strictly after `from`. */
  seek(from: number): void {
    if (this.events.length === 0) return
    let cycle = Math.max(0, Math.floor((from - this.top) / this.period))
    let index = 0
    while (
      index < this.events.length &&
      this.top + (cycle + this.events[index].pos) * this.period <= from
    ) {
      index++
    }
    if (index >= this.events.length) {
      cycle++
      index = 0
    }
    this.cursor = { cycle, index }
  }

  /** Hand every event up to `horizon` to `fire`, which schedules it and returns
      the sources so they can be taken back later. */
  pump(
    now: number,
    horizon: number,
    fire: (event: E, at: number) => AudioScheduledSourceNode[],
  ): void {
    if (this.events.length === 0) return
    // Bounded by the horizon, but guard anyway: a pathological period/pos
    // combination must not spin here forever.
    for (let guard = 0; guard < MAX_MARCH_EVENTS * 4; guard++) {
      const { cycle, index } = this.cursor
      const event = this.events[index]
      const at = this.top + (cycle + event.pos) * this.period
      if (at > horizon) break
      if (at >= now) this.queued.push({ at, sources: fire(event, at) })
      const next = index + 1
      this.cursor =
        next >= this.events.length ? { cycle: cycle + 1, index: 0 } : { cycle, index: next }
    }
    // Notes that have started are no longer ours to cancel.
    this.queued = this.queued.filter((hit) => hit.at > now)
  }

  /** Un-schedule every queued note that hasn't started. Stopping a source
      before its start time cancels it outright, so nothing is heard. */
  cancel(now: number): void {
    for (const hit of this.queued) {
      if (hit.at <= now) continue
      for (const source of hit.sources) {
        // A source already stopped throws on a second stop; nothing to undo.
        try {
          source.stop(now)
        } catch {
          /* already finished */
        }
      }
    }
    this.queued = []
  }

  /** 0..1 through the current pass, or null before pass zero begins. */
  phase(now: number): number | null {
    if (now < this.top) return null
    return ((now - this.top) % this.period) / this.period
  }
}

/** A room, built rather than loaded: exponentially decaying noise is a
    serviceable impulse response and costs no download. */
function buildRoom(ctx: AudioContext): AudioBuffer {
  const length = Math.ceil(ctx.sampleRate * 1.9)
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate)
  for (let channel = 0; channel < 2; channel++) {
    const data = buffer.getChannelData(channel)
    for (let i = 0; i < length; i++) {
      // A short build-up before the decay stops it sounding like a gated noise
      // burst; the two channels are independent, which is what makes it wide.
      const t = i / length
      const swell = Math.min(1, t * 40)
      data[i] = (Math.random() * 2 - 1) * swell * Math.pow(1 - t, 2.6)
    }
  }
  return buffer
}

/** Saturation curve: tanh normalized so full scale still maps to full scale —
    the control adds grit without also adding level. `drive` 0..1. */
// The explicit ArrayBuffer in the type is what WaveShaper.curve asks for: it
// won't take a Float32Array that might be sitting on a SharedArrayBuffer.
function saturationCurve(drive: number): Float32Array<ArrayBuffer> {
  const samples = 1024
  const curve = new Float32Array(new ArrayBuffer(samples * Float32Array.BYTES_PER_ELEMENT))
  const k = 1 + drive * 24
  const norm = Math.tanh(k)
  for (let i = 0; i < samples; i++) {
    const x = (i / (samples - 1)) * 2 - 1
    curve[i] = Math.tanh(k * x) / norm
  }
  return curve
}

export class WebAudioEngine implements SoundEngine {
  private ctx: AudioContext | null = null
  // The shared bus the two faders feed is built and wired in `start()` and
  // never touched again, so it is a local there rather than a field.
  private mainGain: GainNode | null = null
  private marchGain: GainNode | null = null
  private voiceGains: Partial<Record<SoundVoiceId, GainNode>> = {}
  private reverbSend: GainNode | null = null
  private saturator: WaveShaperNode | null = null
  private highpass: BiquadFilterNode | null = null
  /** Output tone (outputTone.ts): the speaker's EQ and the master volume. */
  private toneNodes: {
    master: GainNode
    low: BiquadFilterNode
    mid: BiquadFilterNode
    high: BiquadFilterNode
  } | null = null
  private detachTone: (() => void) | null = null

  private readonly listeners = new Set<(status: EngineStatus) => void>()
  private status: EngineStatus = STATUS_WAITING

  private pitch = KIT_BASE_PITCH
  // Live macro values, kept as 0..1 and read at the moment each hit is
  // scheduled — including hits the loop queues ahead of the clock.
  private energy = 0.5
  private length = 0.5
  /** Fader positions, held here as well as on the nodes so they survive being
      set before the context exists. */
  private gains: Record<TrackId, number> = { main: 1, march: 0.6 }
  /** Channel levels, for the same reason. Absent means unity. */
  private voiceLevels: Partial<Record<SoundVoiceId, number>> = {}

  // ── Loop state ────────────────────────────────────────────────────
  private readonly main = new LoopTrack<LoopEvent>()
  private readonly march = new LoopTrack<MarchEvent>()
  /** The metronome — a third track that shadows MAIN's period and downbeat. */
  private readonly click = new LoopTrack<ClickEvent>()
  private metronomeOn = false
  /** One loop's length, for keeping time with nothing playing. */
  private clickPeriod = 2
  private clickOut: GainNode | null = null
  /** Context time of the downbeat both tracks count from. Preserved across
      pattern swaps so a knob turned mid-loop doesn't restart the bar. */
  private gridTop = 0
  /** One March bar, kept so a phrase can be launched on a bar line of the
      grid rather than wherever the gesture happened to end. */
  private marchBar = 1
  private ticker: ReturnType<typeof setInterval> | null = null

  private disposed = false
  private detachGesture: (() => void) | null = null
  private onVisibility = () => {
    if (document.visibilityState !== 'visible' || !this.ctx) return
    this.resumeContext(this.ctx)
  }

  start(): void {
    if (this.disposed || this.ctx) return
    // Wait for noteOn / startLoop. Creating the context on a canvas pan or
    // pinch leaves it suspended on iPad, and later notes scheduled after
    // resume() never sound even though the visual tap already landed.
    this.setStatus(STATUS_WAITING)
    // The kiosk (Chromium on the Pi, launched with an autoplay policy that
    // lets audio start unprompted) builds the graph now, so the first hit
    // pays for neither the context nor the room. Without that policy the
    // context simply waits suspended and the first tap resumes it, as usual.
    if (KIOSK) this.ensureContext()
  }

  /** Build the graph on first use (ideally inside a gesture) and resume it. */
  private ensureContext(): AudioContext | null {
    if (this.disposed) return null
    if (this.ctx) {
      this.resumeContext(this.ctx)
      return this.ctx
    }

    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) return null
    const ctx = new Ctx()
    this.ctx = ctx
    this.buildGraph(ctx)
    this.primeContext(ctx)
    this.resumeContext(ctx)
    // A metronome switched on before there was any audio starts now.
    this.syncClick()
    document.addEventListener('visibilitychange', this.onVisibility)
    return ctx
  }

  private buildGraph(ctx: AudioContext): void {
    // Master chain, built once and left running.
    const master = ctx.createGain()
    master.gain.value = MASTER_LEVEL
    master.connect(ctx.destination)

    // The metronome skips the room, the tone and the mixer: it is a guide for
    // the player, not part of the sound.
    const clickOut = ctx.createGain()
    clickOut.gain.value = 0.35
    clickOut.connect(master)
    this.clickOut = clickOut

    // A safety limiter, not an effect. Hits overlap freely — a dense bar with
    // LENGTH and REVERB up measures around 1.7 at the output without this, and
    // everything past 1.0 comes back as clipping. Threshold sits just under
    // full scale so a single hit passes through untouched and only stacked
    // ones are held down.
    const limiter = ctx.createDynamicsCompressor()
    limiter.threshold.value = -2
    limiter.knee.value = 6
    limiter.ratio.value = 10
    limiter.attack.value = 0.002
    limiter.release.value = 0.12
    limiter.connect(master)

    // Output tone: the speaker's EQ, in front of the limiter so a boost can't
    // clip. Flat until outputTone.ts says otherwise.
    const low = ctx.createBiquadFilter()
    low.type = 'lowshelf'
    const mid = ctx.createBiquadFilter()
    mid.type = 'peaking'
    const high = ctx.createBiquadFilter()
    high.type = 'highshelf'
    low.connect(mid).connect(high).connect(limiter)
    this.toneNodes = { master, low, mid, high }
    this.applyTone(getOutputTone(), true)
    this.detachTone = subscribeOutputTone((tone) => this.applyTone(tone))

    const highpass = ctx.createBiquadFilter()
    highpass.type = 'highpass'
    highpass.frequency.value = 20 // a no-op until FX raises it
    highpass.connect(low)
    this.highpass = highpass

    const saturator = ctx.createWaveShaper()
    saturator.curve = saturationCurve(0)
    saturator.oversample = '2x'
    saturator.connect(highpass)
    this.saturator = saturator

    const voiceBus = ctx.createGain()
    voiceBus.connect(saturator)

    // The two faders. Both feed the same bus, so the room and the master chain
    // are shared — a mixer, not two separate outputs.
    const mainGain = ctx.createGain()
    mainGain.gain.value = this.gains.main
    mainGain.connect(voiceBus)
    this.mainGain = mainGain

    const marchGain = ctx.createGain()
    marchGain.gain.value = this.gains.march
    marchGain.connect(voiceBus)
    this.marchGain = marchGain

    // One channel per identity, all feeding MAIN.
    for (const voice of SOUND_VOICES) {
      const channel = ctx.createGain()
      channel.gain.value = this.voiceLevels[voice] ?? 1
      channel.connect(mainGain)
      this.voiceGains[voice] = channel
    }

    const reverb = ctx.createConvolver()
    reverb.buffer = buildRoom(ctx)
    reverb.connect(saturator)

    const reverbSend = ctx.createGain()
    reverbSend.gain.value = 0 // FX's REVERB rests at 0 — a dry room
    voiceBus.connect(reverbSend).connect(reverb)
    this.reverbSend = reverbSend
  }

  /** Retune the output tone — glided, so dragging a slider doesn't zipper. */
  private applyTone(tone: OutputTone, immediate = false): void {
    const nodes = this.toneNodes
    const ctx = this.ctx
    if (!nodes || !ctx) return
    const set = (param: AudioParam, value: number) => {
      if (immediate) param.value = value
      else param.setTargetAtTime(value, ctx.currentTime, 0.02)
    }
    set(nodes.master.gain, MASTER_LEVEL * dbToGain(tone.volume))
    set(nodes.low.frequency, tone.lowFreq)
    set(nodes.low.gain, tone.lowGain)
    set(nodes.mid.frequency, tone.midFreq)
    set(nodes.mid.Q, tone.midQ)
    set(nodes.mid.gain, tone.midGain)
    set(nodes.high.frequency, tone.highFreq)
    set(nodes.high.gain, tone.highGain)
  }

  /** A one-sample buffer some iOS builds need before the first real note. */
  private primeContext(ctx: AudioContext): void {
    try {
      const buffer = ctx.createBuffer(1, 1, ctx.sampleRate)
      const source = ctx.createBufferSource()
      source.buffer = buffer
      source.connect(ctx.destination)
      source.start(0)
    } catch {
      // Priming is best-effort; resume + the real note still carry the unlock.
    }
  }

  private resumeContext(ctx: AudioContext): void {
    if (ctx.state === 'running') {
      this.detachGesture?.()
      this.setStatus(STATUS_READY)
      return
    }
    void ctx.resume().then(() => {
      if (ctx.state === 'running') {
        this.detachGesture?.()
        this.setStatus(STATUS_READY)
      }
    })
  }

  noteOn(velocity = 1, voice?: SoundVoiceId, character?: number, drum?: DrumParams): void {
    const ctx = this.ensureContext()
    if (!ctx) return
    // Fire in this same turn as the tap. Waiting for resume().then() is
    // outside the iOS user-gesture stack: the visual still records, the
    // note is dropped. Desktop never notices because the context is already
    // running by the time the promise settles.
    this.fire(ctx.currentTime, velocity, voice, character, drum)
    if (ctx.state !== 'running') this.resumeContext(ctx)
  }

  startLoop(events: readonly LoopEvent[], barDuration: number): void {
    const ctx = this.ensureContext()
    if (!ctx) return
    this.beginLoop(ctx, events, barDuration)
    if (ctx.state !== 'running') this.resumeContext(ctx)
  }

  private beginLoop(
    ctx: AudioContext,
    events: readonly LoopEvent[],
    barDuration: number,
  ): void {
    const wasRunning = this.main.running
    this.main.events = [...events].sort((a, b) => a.pos - b.pos).slice(0, MAX_LOOP_EVENTS)
    // Up to a whole song at a slow tempo, not just one pass of the loop.
    this.main.period = clamp(barDuration, 0.25, 600)
    this.main.running = true

    // A loop starting from nothing lays down the grid — and a March already
    // running re-phases onto it, because two tracks with two downbeats is the
    // one thing this must never be. A swap keeps the grid, so turning a knob
    // doesn't restart the bar.
    //
    // No launch lead here, unlike March: the first tap sounds its own note
    // immediately, and a grid pushed 50ms into the future would make the loop's
    // opening note flam against it.
    if (!wasRunning) this.setGrid(ctx.currentTime)
    this.main.top = this.gridTop

    // Take back everything still queued and re-queue from now, so the new
    // pattern is heard at once rather than after the lookahead drains.
    this.main.cancel(ctx.currentTime)
    this.main.seek(ctx.currentTime)
    this.syncClick()
    this.ensureTicker()
  }

  retime(factor: number): void {
    const ctx = this.ctx
    if (!ctx || !this.main.running || !(factor > 0) || factor === 1) return
    const now = ctx.currentTime
    // Everything since the downbeat, stretched: the loop stands where it
    // stood, in loop terms, on the new grid. March is stretched with it.
    this.gridTop = now - (now - this.gridTop) * factor
    this.main.top = this.gridTop
    if (this.march.running) this.march.top = now - (now - this.march.top) * factor
  }

  stopLoop(): void {
    // Without this the loop would keep sounding for a lookahead's worth of
    // notes after PAUSE. Notes already ringing are left alone — stopping the
    // loop silences what comes next, not what is decaying.
    this.main.cancel(this.ctx?.currentTime ?? 0)
    this.main.events = []
    this.main.running = false
    this.syncClick()
    this.stopTickerIfIdle()
  }

  setMetronome(on: boolean, beatsPerLoop: number, beatsPerBar: number, loopSeconds: number): void {
    this.metronomeOn = on
    this.clickPeriod = clamp(loopSeconds, 0.25, 30)
    // Turned on from the button itself: that press may start audio. Anywhere
    // else (a page load remembering it was on) the context waits for the
    // first gesture, as it always does — see start().
    const activation = (navigator as { userActivation?: { isActive: boolean } }).userActivation
    if (on && !this.ctx && activation?.isActive) this.ensureContext()
    const beats = Math.max(1, Math.round(beatsPerLoop))
    const bar = Math.max(1, Math.round(beatsPerBar))
    this.click.events = Array.from({ length: beats }, (_, i) => ({
      pos: i / beats,
      accent: i % bar === 0,
    }))
    this.syncClick()
  }

  /** Put the metronome on MAIN's grid — or, with nothing playing, on its own
      grid starting now — or stop it; then re-queue from now. */
  private syncClick(): void {
    const ctx = this.ctx
    const now = ctx?.currentTime ?? 0
    this.click.cancel(now)
    this.click.running = this.metronomeOn && ctx !== null
    if (!this.click.running || !ctx) {
      this.stopTickerIfIdle()
      return
    }
    if (this.main.running) {
      this.click.period = this.main.period
      this.click.top = this.main.top
    } else {
      this.click.period = this.clickPeriod
      this.click.top = now + LAUNCH_LEAD
    }
    this.click.seek(now)
    // A click due exactly at the downbeat just laid down is still ahead of us.
    if (this.click.top >= now) this.click.seek(this.click.top - 1e-6)
    this.ensureTicker()
  }

  private fireClick(event: ClickEvent, when: number): AudioScheduledSourceNode[] {
    const ctx = this.ctx
    const out = this.clickOut
    if (!ctx || !out) return []
    const osc = ctx.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = event.accent ? 1760 : 1175
    const gain = ctx.createGain()
    const peak = event.accent ? 1 : 0.6
    gain.gain.setValueAtTime(0.0001, when)
    gain.gain.exponentialRampToValueAtTime(peak, when + 0.001)
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.045)
    osc.connect(gain).connect(out)
    osc.start(when)
    osc.stop(when + 0.06)
    return [osc]
  }

  startMarchLoop(
    events: readonly MarchEvent[],
    phraseDuration: number,
    barDuration: number,
  ): void {
    const ctx = this.ensureContext()
    if (!ctx) return
    this.beginMarchLoop(ctx, events, phraseDuration, barDuration)
    if (ctx.state !== 'running') this.resumeContext(ctx)
  }

  private beginMarchLoop(
    ctx: AudioContext,
    events: readonly MarchEvent[],
    phraseDuration: number,
    barDuration: number,
  ): void {
    this.march.events = [...events].sort((a, b) => a.pos - b.pos).slice(0, MAX_MARCH_EVENTS)
    this.march.period = clamp(phraseDuration, 0.25, 60)
    this.march.running = true
    this.marchBar = clamp(barDuration, 0.125, 30)

    const from = ctx.currentTime + LAUNCH_LEAD
    // With nothing else playing, March is what defines the grid. With the tapped
    // loop already running it joins on that loop's next bar line, so the phrase
    // opens on a downbeat the listener can already feel.
    if (!this.main.running) this.gridTop = from
    this.march.top = this.nextBar(from)

    this.march.cancel(ctx.currentTime)
    this.march.seek(ctx.currentTime)
    this.ensureTicker()
  }

  stopMarchLoop(): void {
    this.march.cancel(this.ctx?.currentTime ?? 0)
    this.march.events = []
    this.march.running = false
    this.stopTickerIfIdle()
  }

  marchPhase(): number | null {
    const ctx = this.ctx
    if (!ctx || !this.march.running) return null
    return this.march.phase(ctx.currentTime)
  }

  setTrackGain(track: TrackId, gain: number): void {
    const value = clamp(gain, 0, 1)
    this.gains[track] = value
    this.setRamp((track === 'march' ? this.marchGain : this.mainGain)?.gain, value)
  }

  setVoiceGain(voice: SoundVoiceId, gain: number): void {
    const value = clamp(gain, 0, 1)
    this.voiceLevels[voice] = value
    this.setRamp(this.voiceGains[voice]?.gain, value)
  }

  /**
   * Put the shared downbeat at this instant.
   *
   * For the bridge engine, which plays its own loop in Live and borrows this
   * one only for March: it can say *when* Live's loop started even though it
   * cannot hand over the loop itself.
   */
  alignGrid(): void {
    const ctx = this.ctx
    if (ctx) this.setGrid(ctx.currentTime)
  }

  setPitch(pitch: number): void {
    this.pitch = Math.max(0, Math.min(127, Math.round(pitch)))
  }

  /** Macros are addressed by the same names the Live rack uses. `scope` is
      meaningless here — there is one instrument and one room — so it is
      accepted and ignored. Unknown names are ignored too, the way the bridge
      ignores a name that resolves to nothing in the set. */
  setMacro(name: string, value: number, _scope: MacroScope = 'selected'): void {
    const amount = unit(value)
    switch (name) {
      case 'Energy':
        this.energy = amount
        break
      case 'Length':
        this.length = amount
        break
      case 'Reverb':
        // Sends into the room; 0 leaves it completely dry.
        this.setRamp(this.reverbSend?.gain, amount * 0.75)
        break
      case 'Hi Pass Filter':
        // 20Hz (inaudible, a no-op) up to 2kHz, exponentially — pitch, not Hz,
        // is what the ear reads as an even sweep.
        this.setRamp(this.highpass?.frequency, 20 * Math.pow(100, amount))
        break
      case 'Saturate':
        if (this.saturator) this.saturator.curve = saturationCurve(amount)
        break
    }
  }

  onStatus(listener: (status: EngineStatus) => void): () => void {
    this.listeners.add(listener)
    listener(this.status)
    return () => this.listeners.delete(listener)
  }

  /** No hardware behind this source, so this never fires. */
  onExternalTap(): () => void {
    return () => {}
  }

  dispose(): void {
    this.disposed = true
    // Off first, so stopping the loop doesn't hand the metronome a free grid
    // of its own that would keep the ticker alive.
    this.metronomeOn = false
    this.stopLoop()
    this.stopMarchLoop()
    this.detachGesture?.()
    document.removeEventListener('visibilitychange', this.onVisibility)
    this.listeners.clear()
    void this.ctx?.close()
    this.ctx = null
    this.mainGain = null
    this.marchGain = null
    this.clickOut = null
    this.voiceGains = {}
    this.reverbSend = null
    this.saturator = null
    this.highpass = null
    this.detachTone?.()
    this.detachTone = null
    this.toneNodes = null
  }

  // ── Internals ─────────────────────────────────────────────────────

  /** Move the grid, taking whatever is already running with it. */
  private setGrid(at: number): void {
    this.gridTop = at
    this.main.top = at
    this.syncClick()
    if (this.march.running && this.ctx) {
      this.march.top = this.nextBar(at)
      this.march.cancel(this.ctx.currentTime)
      this.march.seek(this.ctx.currentTime)
    }
  }

  /** The first bar line of the grid at or after `after`. */
  private nextBar(after: number): number {
    const offset = Math.max(0, after - this.gridTop)
    return this.gridTop + Math.ceil(offset / this.marchBar) * this.marchBar
  }

  /**
   * Schedule one note. A note that carries a sound identity plays that
   * identity's voice — KICK is a kick wherever it is played from, which is
   * what makes the eight Selector marks eight sounds rather than eight pictures
   * of the same one. A note without one falls back to the pad the PITCH mapping
   * selects, which is how a hardware pad's own taps still play what is under
   * the finger.
   *
   * `character` is the identity's axis as the event recorded it, so a loop
   * replays each note at the hardness or openness it was played with rather
   * than at whatever the Selector says now. KICK's axis IS energy, which is why
   * the resolver can hand one back and override the live macro for that note.
   *
   * `drum` is a Chladni 2 tap's whole parameter snapshot. It takes over from
   * `character`, and from LENGTH too: that page's DECAY sliders are the
   * length, so the global stretch would only make the sound disagree with the
   * tail its mark draws.
   *
   * Returns the hit's sources so a queued loop note can be taken back; a live
   * tap discards them.
   */
  private fire(
    when: number,
    velocity: number,
    sound?: SoundVoiceId,
    character?: number,
    drum?: DrumParams,
  ): AudioScheduledSourceNode[] {
    const ctx = this.ctx
    // An identity plays through its own mixer channel; a bare pad note has none.
    const bus = (sound && this.voiceGains[sound]) || this.mainGain
    if (!ctx || !bus) return []
    const identity = sound
      ? drum
        ? resolveDrumVoice(sound, drum)
        : resolveSoundVoice(sound, character)
      : undefined
    const voice = identity?.voice ?? KIT[this.pitch - KIT_BASE_PITCH]
    if (!voice) return [] // a pitch outside the pad grid has no sound here
    return playVoice(ctx, bus, voice, when, {
      velocity: Math.min(1, Math.max(0, velocity)) * (identity?.level ?? 1),
      energy: identity?.energy ?? this.energy,
      // LENGTH's midpoint is a voice's natural decay; the ends roughly halve
      // and double it.
      lengthScale: drum ? 1 : 0.45 + this.length * 1.7,
    })
  }

  /** Schedule one March note. Its colour is fixed in the kit rather than taken
      from ENERGY and LENGTH: March is a second instrument, not the one Sound
      Intent is shaping. */
  private fireMarch(event: MarchEvent, when: number): AudioScheduledSourceNode[] {
    const ctx = this.ctx
    const bus = this.marchGain
    if (!ctx || !bus) return []
    const { voice, ...params } = MARCH_KIT[event.voice]
    return playVoice(ctx, bus, voice, when, params)
  }

  private ensureTicker(): void {
    if (this.ticker !== null) return
    this.tick()
    this.ticker = setInterval(() => this.tick(), TICK_MS)
  }

  private stopTickerIfIdle(): void {
    if (this.ticker === null || this.main.running || this.march.running || this.click.running) return
    clearInterval(this.ticker)
    this.ticker = null
  }

  private tick(): void {
    const ctx = this.ctx
    if (!ctx) return
    const now = ctx.currentTime
    const horizon = now + LOOKAHEAD_S
    this.main.pump(now, horizon, (event, at) =>
      this.fire(at, event.velocity, event.voice, event.character, event.drum),
    )
    this.march.pump(now, horizon, (event, at) => this.fireMarch(event, at))
    if (this.click.running) this.click.pump(now, horizon, (event, at) => this.fireClick(event, at))
  }

  /** Move a parameter over a few milliseconds rather than in one step: an
      instant jump on a live signal clicks. */
  private setRamp(param: AudioParam | undefined, value: number): void {
    const ctx = this.ctx
    if (!param || !ctx) return
    param.setTargetAtTime(value, ctx.currentTime, 0.01)
  }

  private setStatus(next: EngineStatus): void {
    this.status = next
    for (const listener of this.listeners) listener(next)
  }
}
