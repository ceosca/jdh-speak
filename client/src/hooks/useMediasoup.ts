import { useRef, useCallback, useEffect } from "react";
import { io, type Socket } from "socket.io-client";
import { Device } from "mediasoup-client";
import type { Transport, Producer, Consumer } from "mediasoup-client/types";
import { forceOpusParams } from "../lib/sdp-munger";
import {
  applySpeakerToContext,
  canSelectElementSink,
  resolveSavedDevice,
} from "../lib/audio-devices";
import { isIOS, getMicrophoneStream } from "../lib/microphone";
import { playCue, preloadCueSamples, playTypingTick, setCueOutput } from "../lib/sounds";
import { getIceServers } from "../lib/ice";
import {
  isFailingState,
  isTerminalState,
  isHealthyState,
  p2pRecoveryAction,
  recoveryBackoffMs,
  missingProducerIds,
} from "../lib/connection-recovery";
import { autoSeat, seatToPoint, type SpatialSeat } from "../lib/spatial";
import { ambienceName, ambienceIrUrl } from "../lib/ambience";
import { analyseImpulse, buildReverbImpulse, wetGainFor } from "../lib/ir-analysis";
import { parseClearKey, type Channel } from "../lib/tv";
import {
  setupJamReceiveBypass,
  setupGeneratorMonitor,
  generatorMonitorSupported,
  type GeneratorMonitorHandle,
} from "../lib/jam-neteq-bypass";
import { setupWtMonitor, wtMonitorSupported, type WtMonitorHandle } from "../lib/jam-wt-monitor";
import { ClockSync } from "../lib/clocksync";
import { Metronome } from "../lib/metronome";
import {
  setupWtMesh,
  wtMeshSupported,
  type WtMeshHandle,
  type JamBufferBounds,
} from "../lib/jam-wt-mesh";
import {
  flattenEpisodes,
  seasonsOf,
  episodeIndexAt,
  serieAudioSrc,
  loadProgress,
  saveProgress,
  type Serie,
  type Episode,
} from "../lib/serieteca";
import { formatMessage, RateLimiter, META_SEP, type ChatMessage } from "../lib/chat";
import { m } from "../paraglide/messages.js";
import {
  announce_chat_hint,
  announce_a_participant,
  announce_recording_on,
  announce_recording_off,
  announce_recording_unavailable,
  announce_recording_failed,
  announce_force_sfu_on,
  announce_force_sfu_off,
  announce_room_closed,
  announce_room_open,
  announce_room_entering,
  announce_room_no_admit,
  announce_jam_on,
  announce_jam_on_sfu,
  announce_jam_off,
  announce_jam_room_on,
  announce_jam_room_off,
  announce_net_monitor_on,
  announce_net_monitor_off,
  announce_net_monitor_forcing_sfu,
  announce_bitrate,
  announce_bitrate_original,
} from "../paraglide/messages.js";
import { useRoomStore, type RoomMode } from "../stores/room";
import type { PlayerRepeat } from "../stores/room";

interface ConsumeResult {
  ok: boolean;
  consumerId: string;
  producerId: string;
  kind: string;
  rtpParameters: Record<string, unknown>;
  error?: string;
}

interface PeerAudio {
  audioEl: HTMLAudioElement;
  gainNode: GainNode;
  sourceNode: MediaStreamAudioSourceNode;
  // Spatial audio: seats this peer at its own direction around the listener.
  // Always created, but only inserted into the chain while spatial audio is on
  // (see applySpatialLayout) — so toggling is a rewire, never a rebuild.
  panner: PannerNode;
  // Low-pass that dulls distant voices (air absorption) — in the chain only
  // while spatial audio is on, like the panner.
  airFilter: BiquadFilterNode;
  // Passive tap off sourceNode (pre-gain) to detect when this peer is speaking,
  // for the "who is talking" indicator. Reads the RAW incoming level, so it's
  // independent of the listener's per-peer volume. Never connected onward → no
  // audio effect.
  analyser?: AnalyserNode;
  // SFU-only
  consumer?: Consumer;
  // Jam mode: when set, this peer's audio is decoded by us (WebCodecs) through a
  // minimal ring buffer instead of NetEQ (see setupJamReceiveBypass). teardown
  // restores the normal NetEQ path.
  jamBypass?: { teardown: () => void } | null;
}

// One of the two persistent file-audio slots. The source and xfadeGain are
// created once (createMediaElementSource may only be called once per element);
// only audioEl.src is swapped when loading a different track.
interface FileSlot {
  audioEl: HTMLAudioElement;
  source: MediaElementAudioSourceNode;
  xfadeGain: GainNode;
  // Per-load AbortController so ended/error handlers from a previous load are
  // revoked cleanly when the slot is reused for a new track.
  abortCtrl: AbortController | null;
  // The object URL for the current track (if any); revoked on next load.
  objectUrl: string | null;
}

// ICE servers come from the server's .env at runtime (see lib/ice.ts and
// docs/turn-server.md) — no third-party TURN or credentials in this repo.
// STUN is tried first, so most P2P connections never hit the relay; TURN only
// kicks in for symmetric NATs and restrictive corporate/hotel networks. TURN
// credentials are visible to clients by design (WebRTC needs them in the
// browser); coturn's denied-peer-ip rules limit the blast radius.

// Shared AudioContext — single output buffer for all peers (lower latency than
// one per peer). On iOS we let it adopt the device-native rate instead of pinning
// 48 kHz, so WebKit doesn't resample/fight the hardware on every route change;
// other browsers honour the pin cleanly.
// Android: start with NO physical output (sinkId "none") so the context never opens a
// MEDIA-usage stream before the mic; its real output is created after the mic opens
// (see androidCtxVoice). Browsers without the option ignore it (setSinkId handles it).
const sharedAudioContext = new AudioContext({
  ...(isIOS ? {} : { sampleRate: 48000 }),
  // Phones: "playback" (bigger render buffer). With "interactive" the phone CPU can't
  // render the whole graph (per-peer gains, analysers, limiter) in the tiny quantum
  // budget → buffer underruns heard as constant crackling on phones only. The phone's
  // output already goes through an <audio> element, so the extra ms barely matter.
  latencyHint:
    typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
      ? "playback"
      : "interactive",
  ...(typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent)
    ? ({ sinkId: { type: "none" } } as unknown as AudioContextOptions)
    : {}),
});

// Master output bus. Every peer pipeline connects here instead of straight to the
// context destination, so ONE node decides how the whole mix reaches the speaker:
//  - normal: masterBus → context.destination (Chrome's AudioContext output, measured
//    ~42 ms on Windows/WASAPI-shared with USB devices — playbackStats confirmed).
//  - jam: masterBus → MediaStreamAudioDestinationNode → <audio> element, which uses
//    Chrome's MEDIA output path (~23 ms measured via WebRTC's media-playout stat).
//    That ~19 ms is the browser's accessible slice of the WASAPI bottleneck — the
//    same "lower the output buffer" Jamulus gets from ASIO, minus what the sandbox
//    won't give (exclusive mode / IAudioClient3, which USB devices can't use anyway).
// Fail-safe: if per-element sinks aren't supported (Safari/Firefox), stays on the
// plain destination, so nothing breaks.
const masterBus = sharedAudioContext.createGain();
// Master SPEAKER mute: the SINGLE node between ALL local playback and the output
// device. Everything speaker-bound routes here — the peer mix (masterBus), the
// reverb tail (reverbWet), a shared tab, a played file/URL/TV (fileVolumeGain) and
// the mic/secondary monitors — so "Silenciar altavoces" (speakersMuted → gain 0)
// kills every sound out the speakers while the mic keeps transmitting. Anti-acople
// for whoever streams an event: with the speakers silent, the rest of the call
// can't bleed back into their open mic, and their own source doesn't duplicate out.
// The metronome (jam) bypasses this mute (it's a jam-only latency path) but still
// goes through masterVolume (the call volume), which adds no latency. Module-scoped
// like masterBus so the module-level graph nodes can reach it.
const masterMute = sharedAudioContext.createGain();
// Call OUTPUT volume ("Volumen de la llamada", store.outputVolume): the last node
// before the output device, right after masterMute, so it scales EVERYTHING the call
// plays locally. It exists because on iPhone the hardware buttons can't take a call to
// silence (while the mic is live WebKit sets the iOS "video chat" session mode, whose
// call volume has an audible floor); this one reaches 0 on every platform. The jam path
// (masterBus → jamOutDest → jamOutEl) gets the twin `jamVolume` so it's scaled too.
const masterVolume = sharedAudioContext.createGain();
// Start at the persisted volume (not 1): the context is often still suspended at
// mount (iOS / autoplay policy), so a ramp from 1 wouldn't progress until it resumes —
// the join cue would blast at full volume for someone who left it at 0. The same
// target seeds jamVolume (reading masterVolume.gain.value would return a stale 1 or a
// mid-ramp value while the context is suspended/ramping).
let outputVolumeTarget = clampVolume(useRoomStore.getState().outputVolume);
masterVolume.gain.value = outputVolumeTarget;
masterMute.connect(masterVolume);
// ANDROID: the call plays through an <audio> element that we RE-OPEN after every mic
// (re)open, instead of straight to the context destination. Why (Chromium source,
// media/audio/android/audio_manager_android.cc + AudioManagerAndroid.java): opening a mic
// WITH echo cancellation (= "supresión de ruidos") switches Android to
// MODE_IN_COMMUNICATION, and each output stream's usage is fixed WHEN IT IS CREATED —
// VOICE_COMMUNICATION if that mode is on, MEDIA otherwise. Our AudioContext's output
// was created before the mic opened → MEDIA, while in communication mode the hardware
// volume buttons drive the CALL stream (STREAM_VOICE_CALL): with suppression on, the
// phone's volume buttons changed nothing we played (Edu, Chrome Android). Re-opening
// the element creates a fresh output stream whose usage matches the current mode, so the
// buttons control what you hear in both modes.
// iOS (every iOS browser is WebKit) has the same symptom by a different route: with
// echo cancellation WebKit runs Apple's voice-processing unit (VPIO) and plays
// MediaStream <audio> elements through ITS speaker bus (call volume, echo-cancelled),
// while an AudioContext always renders through a separate RemoteIO that VPIO treats as
// "other audio" (ducked, not following the buttons). WebKit's own recommended
// workaround is exactly this: render Web Audio via MediaStreamAudioDestinationNode →
// <audio> (bugs.webkit.org 218012 #c31, 236219). WebKit re-routes such elements live
// when capture starts/stops, so no re-open is needed there.
// Desktop keeps the original destination path untouched. A watchdog below falls back to
// the destination if the element ever fails to play, so this can't leave anyone silent.
const isAndroid = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
const isPhone = isAndroid || isIOS;
type SinkableCtx = AudioContext & { setSinkId?: (s: string | { type: "none" }) => Promise<void> };
// ANDROID, PREFERRED PATH ("ctx voice"): no <audio> element at all. The element route
// works for the buttons, but a local MediaStream in an <audio> element goes through
// Chromium's TrackAudioRenderer, whose media::AudioShifter (variable-ratio resampler,
// ±10 %) overshoots after any render hiccup → the call plays FAST (raised pitch) for
// seconds at a time (crbug 410721827; measured +165 cents). The context's OWN
// destination has no shifter. So instead we make the context's own output stream be the
// call-usage one: start it on the silent {type:"none"} sink (no MEDIA stream is opened),
// and once the mic is open (communication mode on) and ≥6 s after the "none" switch
// (so any idle MEDIA stream with the same parameters has been closed — Chromium keeps an
// idle stream 5 s and re-uses it), setSinkId("") → a brand-new physical stream created
// in the current mode (VOICE_COMMUNICATION with suppression on) → volume buttons work,
// no shifter → no pitch drift. If setSinkId isn't available/fails, fall back to the
// element route below.
let androidCtxVoice =
  isAndroid && typeof (sharedAudioContext as SinkableCtx).setSinkId === "function";
let ctxNoneAt = 0; // performance.now() when the context's sink became "none" (0 = not yet)
let ctxVoiceDone = false; // the context's real output has been (re)created for this call
let ctxVoicePending = false;
// The real output was created while NO mic was open (listen-only join). If a mic opens
// later, Android enters call mode → the output must be re-created for it.
let ctxVoiceWithoutMic = false;
let callOutDest: MediaStreamAudioDestinationNode | null = null;
let callOutEl: HTMLAudioElement | null = null;
// Element route (iOS always; Android only as the fallback). See the notes on
// reopenCallOutput / scheduleCallOutSettle for Android's extra steps.
function enableCallOutputElement() {
  if (callOutEl) return;
  try {
    masterVolume.disconnect(sharedAudioContext.destination);
  } catch {
    /* not connected */
  }
  callOutDest = sharedAudioContext.createMediaStreamDestination();
  masterVolume.connect(callOutDest);
  callOutEl = new Audio();
  callOutEl.autoplay = true;
  (callOutEl as unknown as Record<string, boolean>).playsInline = true;
  callOutEl.srcObject = callOutDest.stream;
  callOutEl.play().catch(() => {});
  for (const ev of ["playing", "pause", "emptied", "stalled", "waiting", "error", "ended"]) {
    callOutEl.addEventListener(ev, () => diagEvent(`el:${ev}`));
  }
}
function setCtxSinkNone() {
  const ctx = sharedAudioContext as SinkableCtx;
  ctxVoiceDone = false;
  // Created with sinkId "none" (constructor option honoured): no output stream was ever
  // opened, so there's no idle MEDIA stream to wait out — the switch can happen as soon
  // as the mic is steady.
  if (ctxNoneAt === 0 && typeof (ctx as unknown as { sinkId?: unknown }).sinkId === "object") {
    ctxNoneAt = performance.now() - 6000;
    // Deferred: this runs during module init, before the diagnostics state exists.
    setTimeout(() => diagEvent("ctx-none(ctor)"), 0);
    return;
  }
  ctxNoneAt = 0;
  ctx
    .setSinkId?.({ type: "none" })
    .then(() => {
      ctxNoneAt = performance.now();
      diagEvent("ctx-none");
    })
    .catch(() => {
      // Can't control the context's sink here → element route.
      androidCtxVoice = false;
      enableCallOutputElement();
      diagEvent("ctx-none-fail");
    });
}
// Re-create the context's real output now that the mic is open (see above). Waits until
// the "none" switch is ≥6 s old so no idle MEDIA stream can be re-used.
function switchCtxToVoice() {
  if (!androidCtxVoice || ctxVoiceDone || ctxVoicePending) return;
  if (!ctxNoneAt) {
    setTimeout(switchCtxToVoice, 500);
    return;
  }
  const wait = ctxNoneAt + 6000 - performance.now();
  if (wait > 0) {
    setTimeout(switchCtxToVoice, wait + 50);
    return;
  }
  ctxVoicePending = true;
  (sharedAudioContext as SinkableCtx)
    .setSinkId?.("")
    .then(() => {
      ctxVoiceDone = true;
      diagEvent("ctx-voice");
    })
    .catch(() => {
      androidCtxVoice = false;
      enableCallOutputElement();
      reopenCallOutput();
      diagEvent("ctx-voice-fail");
    })
    .finally(() => {
      ctxVoicePending = false;
    });
}
// Call ended (all mics closed → Android leaves communication mode): park the context
// on "none" again so the NEXT call re-creates its output in whatever mode it starts in.
function resetCallOutputForNextCall() {
  if (!androidCtxVoice) return;
  setCtxSinkNone();
}
if (isIOS) {
  enableCallOutputElement();
} else if (androidCtxVoice) {
  masterVolume.connect(sharedAudioContext.destination);
  setCtxSinkNone();
} else if (isAndroid) {
  enableCallOutputElement();
} else {
  masterVolume.connect(sharedAudioContext.destination);
}
// Force a NEW Android output stream for the call audio, created while the CURRENT audio
// mode is in force (see above). Why not just re-assign srcObject: Chromium's audio
// service keeps a stopped physical output stream idle for 5 s (kStreamCloseDelaySeconds,
// audio_manager_base.cc) and a new sink with the SAME parameters simply re-uses it
// (AudioOutputDispatcherImpl::OpenStream takes idle_streams_) — so the old MEDIA-usage
// stream came straight back and the volume buttons still did nothing. Nothing in Chrome
// re-creates outputs when communication mode turns on. What a page CAN do: change the
// sink's parameters. The dispatcher key includes the channel layout, and changing the
// MediaStreamAudioDestinationNode's channelCount makes the <audio> element's
// TrackAudioRenderer rebuild its sink with that layout (OnSetFormat → ReconfigureSink) →
// no idle stream matches → a fresh physical stream is opened with the current usage.
// So we rotate the channel count among keys not used in the last 6 s (stereo content is
// up-mixed as L,R + silent extra channels and Chrome's channel mixer folds it back to
// stereo at the same level).
const CALL_OUT_KEYS = [2, 4, 6, 8];
const callOutKeyReleasedAt = new Map<number, number>();
let callOutKey = 2;
let reopenRetryTimer: ReturnType<typeof setTimeout> | null = null;
function reopenCallOutput() {
  if (!isAndroid) return;
  if (androidCtxVoice) {
    switchCtxToVoice();
    return;
  }
  if (!callOutDest || !callOutEl) return;
  const now = performance.now();
  const next = CALL_OUT_KEYS.find(
    (k) => k !== callOutKey && now - (callOutKeyReleasedAt.get(k) ?? -Infinity) >= 6000,
  );
  if (next === undefined) {
    // Every other key was used < 6 s ago (rapid toggling): try again shortly rather than
    // land on a key whose idle MEDIA stream would be re-used.
    if (!reopenRetryTimer) {
      reopenRetryTimer = setTimeout(() => {
        reopenRetryTimer = null;
        reopenCallOutput();
      }, 1500);
    }
    return;
  }
  try {
    callOutDest.channelCount = next;
  } catch (err) {
    diagEvent(`key-fail:${next}`);
    console.warn("[audio] could not change call-output channel count", err);
    return;
  }
  callOutKeyReleasedAt.set(callOutKey, now);
  callOutKey = next;
  diagReopens++;
  diagEvent(`reopen:ch${next}`);
  if (callOutEl.paused) callOutEl.play().catch(() => {});
  scheduleCallOutSettle();
}

// PITCH SAFEGUARD. The <audio> element that plays a local MediaStream goes through
// Chromium's TrackAudioRenderer, which inserts a media::AudioShifter — a variable-ratio
// resampler (clamped ±10 %) that tracks the AudioContext's render cadence against the
// output device clock. When it's (re)created during a disturbance (the phone switching to
// communication mode, the context suspending/resuming, our sink re-creation pushing
// pending data with stale timestamps) its ratio can overshoot and the call plays FAST —
// raised pitch — for ~15-20 s until it re-converges (crbug 410721827: same topology on
// Android, "normal after 15s"). Once the output has been re-created and the context has
// run steadily for a bit, re-attach the element ONCE: that builds a fresh renderer +
// shifter from clean timestamps. It re-uses the idle physical stream we just created
// (same parameters, < 5 s), so the VOICE usage — and the volume buttons — are kept.
let callOutSettleTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleCallOutSettle() {
  if (!isAndroid) return;
  if (callOutSettleTimer) clearTimeout(callOutSettleTimer);
  callOutSettleTimer = setTimeout(() => {
    callOutSettleTimer = null;
    const el = callOutEl;
    const dest = callOutDest;
    if (!el || !dest) return;
    // Only in a steady state; otherwise try again shortly (the new shifter must start clean).
    if (sharedAudioContext.state !== "running" || performance.now() - ctxRunningSince < 1500) {
      scheduleCallOutSettle();
      return;
    }
    try {
      if (localStorage.getItem("jdh-speak:diagNoSettle") === "1") return; // TEMP A/B switch
    } catch {
      /* no storage */
    }
    el.srcObject = null;
    el.srcObject = dest.stream;
    el.play().catch(() => {});
    callOutLastTime = -1;
    callOutStuckChecks = 0;
    diagEvent("settle");
  }, 3000);
}
// Safety net: if the call-output element isn't actually playing while the context runs
// (autoplay rejection, a WebKit MediaStream-playback bug…), retry play() and, if it
// still doesn't advance, fall back to the plain context destination for the rest of
// the session. Silence is never an acceptable outcome of this workaround.
let callOutLastTime = -1;
let callOutStuckChecks = 0;
function fallBackToDestination() {
  if (!callOutEl || !callOutDest) return;
  try {
    masterVolume.disconnect(callOutDest);
  } catch {
    /* not connected */
  }
  masterVolume.connect(sharedAudioContext.destination);
  // The context must have a real output again, or the fallback would be silent.
  if (ctxNoneAt && !ctxVoiceDone) {
    (sharedAudioContext as SinkableCtx).setSinkId?.("").catch(() => {});
  }
  try {
    callOutEl.pause();
    callOutEl.srcObject = null;
  } catch {
    /* gone */
  }
  callOutEl = null;
  callOutDest = null;
  console.warn("[audio] call-output element not playing — fell back to AudioContext.destination");
  diagFallbackAt = Math.round(performance.now() / 1000);
  diagEvent("FALLBACK");
  diagSend("fallback");
}
if (isPhone) {
  window.setInterval(() => {
    const el = callOutEl;
    if (!el || sharedAudioContext.state !== "running") {
      callOutStuckChecks = 0;
      return;
    }
    const t = el.currentTime;
    if (!el.paused && t > callOutLastTime) {
      callOutLastTime = t;
      callOutStuckChecks = 0;
      return;
    }
    callOutLastTime = t;
    if (++callOutStuckChecks === 1) {
      el.play().catch(() => {});
    } else if (callOutStuckChecks >= 3) {
      fallBackToDestination();
    }
  }, 2000);
}
// --- TEMPORARY field diagnostics (phone volume buttons with suppression on) ---------
// Phones only. Reports the real audio state to the server's access log (a GET to a
// static path that just 404s), every 10 s and on key events, so we can see what the
// phones actually do instead of guessing. Remove once the bug is closed.
const diagSid = Math.random().toString(36).slice(2, 7);
const diagEvents: string[] = [];
let diagMicTrack: MediaStreamTrack | null = null;
let diagReopens = 0;
let diagFallbackAt = 0;
// Per-remote-peer receive stats (set by the hook; see the diag stats effect).
let diagStatsProvider: (() => Promise<string[]>) | null = null;
let diagPeers: string[] = [];
// Clock health of the Web Audio render (the AudioShifter's INPUT clock): sampled every
// 50 ms. Per 10 s window: rate = Δctx.currentTime / Δwall (1.000 = steady), the longest
// stall (ms without currentTime advancing), stalls >100 ms, and the call element's
// currentTime rate. Irregular render cadence is what drives the shifter's pitch overshoot.
const diagClk = { w0: 0, c0: 0, e0: 0, lastCt: -1, lastMove: 0, maxStall: 0, stalls: 0 };
function diagClockSample() {
  const now = performance.now();
  const ct = sharedAudioContext.currentTime;
  if (ct !== diagClk.lastCt) {
    const stall = diagClk.lastMove ? now - diagClk.lastMove : 0;
    if (stall > diagClk.maxStall) diagClk.maxStall = stall;
    if (stall > 100) diagClk.stalls++;
    diagClk.lastCt = ct;
    diagClk.lastMove = now;
  }
}
function diagClockTake() {
  const now = performance.now();
  const ct = sharedAudioContext.currentTime;
  const et = callOutEl?.currentTime ?? 0;
  const dw = (now - diagClk.w0) / 1000;
  const out =
    diagClk.w0 && dw > 0
      ? {
          ctx: +((ct - diagClk.c0) / dw).toFixed(4),
          el: +((et - diagClk.e0) / dw).toFixed(4),
          maxStall: Math.round(diagClk.maxStall),
          stalls: diagClk.stalls,
        }
      : null;
  diagClk.w0 = now;
  diagClk.c0 = ct;
  diagClk.e0 = et;
  diagClk.maxStall = 0;
  diagClk.stalls = 0;
  return out;
}
function diagEvent(e: string) {
  diagEvents.push(`${Math.round(performance.now() / 1000)}:${e}`);
  if (diagEvents.length > 14) diagEvents.shift();
}
function diagSend(reason: string) {
  if (!PHONE_DIAG) return;
  if (!isPhone) return;
  try {
    const st = useRoomStore.getState();
    const ms = (diagMicTrack?.getSettings?.() ?? {}) as MediaTrackSettings;
    const ctx = sharedAudioContext as AudioContext & { outputLatency?: number; sinkId?: unknown };
    const el = callOutEl;
    const d = {
      r: reason,
      sid: diagSid,
      n: st.displayName,
      ua: navigator.userAgent.slice(0, 150),
      vp: st.voiceProcessingEnabled,
      jam: st.jamMode,
      ov: st.outputVolume,
      smut: st.speakersMuted,
      mode: st.mode,
      ctx: ctx.state,
      sr: ctx.sampleRate,
      bl: ctx.baseLatency,
      ol: ctx.outputLatency,
      el: el
        ? {
            p: el.paused,
            t: +el.currentTime.toFixed(1),
            rs: el.readyState,
            m: el.muted,
            v: el.volume,
          }
        : null,
      fb: diagFallbackAt,
      ro: diagReopens,
      mic: diagMicTrack
        ? {
            ec: ms.echoCancellation,
            ns: ms.noiseSuppression,
            agc: ms.autoGainControl,
            ch: ms.channelCount,
            sr: ms.sampleRate,
            st: diagMicTrack.readyState,
            en: diagMicTrack.enabled,
            lbl: diagMicTrack.label.slice(0, 40),
          }
        : null,
      as: (navigator as unknown as { audioSession?: { type?: string } }).audioSession?.type,
      vis: document.visibilityState,
      pp: diagPeers,
      clk: diagClockTake(),
      sink: String(
        (sharedAudioContext as unknown as { sinkId?: unknown }).sinkId === undefined
          ? "n/a"
          : typeof (sharedAudioContext as unknown as { sinkId?: unknown }).sinkId === "object"
            ? "none"
            : "dev",
      ),
      ev: diagEvents,
    };
    fetch(`/sounds/__diag.mp3?d=${encodeURIComponent(JSON.stringify(d))}`, {
      cache: "no-store",
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* diagnostics must never break audio */
  }
}
// Phone diagnostics OFF: the 50 ms sampler + 10 s getStats/fetch drained phone batteries.
const PHONE_DIAG = false;
// Adaptive uplink bitrate (see the adaptive-bitrate effect).
const ADAPTIVE_BITRATE = true;
if (isPhone && PHONE_DIAG) {
  window.setInterval(diagClockSample, 50);
  window.setInterval(() => {
    void (async () => {
      try {
        diagPeers = diagStatsProvider ? await diagStatsProvider() : [];
      } catch {
        diagPeers = [];
      }
      diagSend("tick");
    })();
  }, 10000);
  sharedAudioContext.addEventListener("statechange", () =>
    diagEvent(`ctx:${sharedAudioContext.state}`),
  );
}

// Debounced: run AFTER the new mic's input stream exists in the browser's audio service
// (that's when the mode switches), and coalesce bursts of re-acquisitions.
let reopenCallOutputTimer: ReturnType<typeof setTimeout> | null = null;
// Time the shared context last (re)entered "running" — the output is re-created only
// once the context has run steadily, never in the middle of the start-up churn (the
// mode switch briefly suspends/resumes it on Android), which is what disturbs the
// AudioShifter (see scheduleCallOutSettle).
let ctxRunningSince = sharedAudioContext.state === "running" ? performance.now() : Infinity;
sharedAudioContext.addEventListener("statechange", () => {
  const running = sharedAudioContext.state === "running";
  ctxRunningSince = running ? performance.now() : Infinity;
  // A suspend/resume mid-call (audio focus, a phone call, backgrounding) disturbs the
  // AudioShifter's input clock the same way → re-settle once it's steady again.
  if (running && isAndroid && callOutEl && callOutEl.srcObject) scheduleCallOutSettle();
});
function scheduleReopenCallOutput() {
  if (!isAndroid) return;
  if (reopenCallOutputTimer) clearTimeout(reopenCallOutputTimer);
  const firstAt = performance.now();
  const attempt = () => {
    // Wait for ≥1.5 s of uninterrupted "running" (give up waiting after 6 s and rotate
    // anyway — the buttons matter more than a possible short pitch wobble).
    const steady =
      sharedAudioContext.state === "running" && performance.now() - ctxRunningSince >= 1500;
    if (!steady && performance.now() - firstAt < 6000) {
      reopenCallOutputTimer = setTimeout(attempt, 250);
      return;
    }
    reopenCallOutputTimer = null;
    reopenCallOutput();
  };
  reopenCallOutputTimer = setTimeout(attempt, 600);
}
masterBus.connect(masterMute);
let jamOutEl: HTMLAudioElement | null = null;
let jamOutDest: MediaStreamAudioDestinationNode | null = null;
let jamVolume: GainNode | null = null;
function clampVolume(volume: number): number {
  return Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1;
}
function applyOutputVolume(volume: number) {
  const v = clampVolume(volume);
  outputVolumeTarget = v;
  const now = sharedAudioContext.currentTime;
  masterVolume.gain.setTargetAtTime(v, now, 0.03);
  jamVolume?.gain.setTargetAtTime(v, now, 0.03);
}
function routeMasterOutput(jam: boolean, speakerDeviceId: string) {
  try {
    masterBus.disconnect();
  } catch {
    /* not connected */
  }
  if (jam && canSelectElementSink()) {
    if (!jamOutDest) {
      jamOutDest = sharedAudioContext.createMediaStreamDestination();
      jamVolume = sharedAudioContext.createGain();
      jamVolume.gain.value = outputVolumeTarget;
      jamVolume.connect(jamOutDest);
    }
    masterBus.connect(jamVolume!);
    if (!jamOutEl) {
      jamOutEl = new Audio();
      jamOutEl.autoplay = true;
      (jamOutEl as unknown as Record<string, boolean>).playsInline = true;
    }
    jamOutEl.srcObject = jamOutDest.stream;
    (jamOutEl as unknown as { setSinkId: (s: string) => Promise<void> })
      .setSinkId(speakerDeviceId || "")
      .catch(() => {});
    jamOutEl.play().catch(() => {});
  } else {
    masterBus.connect(masterMute);
    if (jamOutEl) {
      try {
        jamOutEl.pause();
        jamOutEl.srcObject = null;
      } catch {
        /* gone */
      }
    }
  }
}

// Probe once for any operator-provided cue samples (/sounds/<cue>.<ext>) so the
// first join/leave already uses them; cues with no file fall back to the synth.
preloadCueSamples(sharedAudioContext);
// Cues follow the call volume ("Volumen de la llamada"), like everything else.
setCueOutput(masterVolume);

// setTargetAtTime time-constant (seconds) for per-peer gain ramps. Smaller = snappier.
const GAIN_RAMP = 0.03;

// Rapid mute toggling would otherwise announce + chime on every single
// flip — mute 10× and everyone hears/reads it 10×. Coalesce a burst: surface the
// FIRST change immediately (leading edge, so a deliberate single toggle still
// gives instant feedback), suppress the middle, then surface the final settled
// state once more after TOGGLE_DEDUP_MS of quiet — and only if it actually
// differs from what was last surfaced. So a mash shows at most the first + last.
const TOGGLE_DEDUP_MS = 1000;

// Soft limiter sitting after the outgoing mic gain so boosting a quiet/cheap
// mic doesn't clip: transparent until peaks approaching 0 dBFS, then ~20:1 with a
// fast attack. Adds ~5 ms of look-ahead latency, negligible for voice.
const MIC_LIMITER = { threshold: -3, knee: 0, ratio: 20, attack: 0.003, release: 0.25 };
// Makeup gain (linear) applied to the mic ONLY when noise suppression is OFF, to match
// the louder, AGC-processed level you get with it ON (see makeupGain in ensureOutGraph).
// ~+11 dB; the limiter catches the resulting peaks. Tuned by ear against suppression-ON.
const MIC_MAKEUP_NO_SUPPRESSION = 3.5;

// Crossfade duration (in setTargetAtTime time-constant seconds). ~3 s total
// perceived fade because setTargetAtTime reaches 63 % at one τ; the remainder
// fades exponentially. This value gives a clean, perceptible 3-second cross.
const XFADE_TAU = 1.0;

// Keep the shared context running. iOS needs a user gesture to start it, and it
// also drops to "suspended" or the WebKit-only "interrupted" state whenever the
// audio route changes / the tab backgrounds — and without re-resuming, audio dies
// until a reload (this is what "keeps fucking up" mid-call). So we resume on the
// first AND every gesture, on each statechange, and when the tab refocuses.
function resumeSharedContext() {
  // Android plays the call through callOutEl (see masterVolume): keep it playing too.
  if (callOutEl?.paused && callOutEl.srcObject) callOutEl.play().catch(() => {});
  const state = sharedAudioContext.state as string;
  if (state === "suspended" || state === "interrupted") {
    // iOS rejects resume() while still interrupted (e.g. mid phone call); the
    // statechange/visibility/gesture retries pick it up once it's allowed again.
    sharedAudioContext.resume().catch(() => {});
  }
}
document.addEventListener("touchstart", resumeSharedContext);
document.addEventListener("click", resumeSharedContext);
// Keyboard/screen-reader users may never touch or click: a key press is a gesture too.
document.addEventListener("keydown", resumeSharedContext);
sharedAudioContext.addEventListener("statechange", resumeSharedContext);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") resumeSharedContext();
});

// Audio file extensions accepted by the folder-playlist picker.
const AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "aac", "ogg", "opus", "wav", "flac", "m4b"]);

// Cap a P2P sender's outgoing bitrate directly on the encoder via setParameters
// (Chrome ignores SDP bitrate caps for the P2P audio sender). 128+ = original
// (remove the cap).
// Jitter-buffer floor (seconds) for received audio, via each track's
// playoutDelayHint. Was 0 (minimum latency, but no cushion), which drops audio
// on the slightest packet reordering / variable delay — the "choppy at times" on
// an otherwise-working P2P link between two peers. A small floor lets the
// browser's adaptive buffer (NetEQ) absorb those short jitter bursts. Receiver
// side only, applied to BOTH P2P and SFU received tracks. Tunable.
const JITTER_BUFFER_HINT = 0.05;
// Maintenance / server-down hard cut. While disconnected, we PROBE the server every
// MAINT_PROBE_MS. Only a real "service stopped" (Caddy up, app down → 502 maintenance
// page) makes the client RELOAD onto that page — so pausing the platform cuts EVERYONE,
// incl. already-connected P2P calls whose media is direct. A 200 (server up → it was a
// flaky-network blip) or a fetch failure (OUR connectivity) does NOT reload — otherwise
// clients on unstable links get reload-bounced on every drop, which killed reliability.
const MAINT_PROBE_MS = 8000;
// Reliability guards so a join never hangs forever (the "timeout que a algunos les
// pasa al entrar"). If the mic can't be acquired in this window we join mic-less; if
// the socket can't make its FIRST connection in this window we reject the join with a
// clear error (a recoverable "no se pudo conectar" screen) instead of an eternal
// spinner. Both are generous — they only fire on a genuine stuck state, not a slow link.
const MIC_ACQUIRE_TIMEOUT_MS = 12000;
const CONNECT_TIMEOUT_MS = 25000;
// Media-path recovery timings. A WebRTC connection reporting "disconnected" often
// self-heals within a couple of seconds (a brief reorder/route flap), so we wait this
// grace before rebuilding; "failed" is terminal and recovers immediately. The watchdog
// polls connection state on this interval as a safety net over the state-change events.
const P2P_ICE_GRACE_MS = 4000;
const SFU_ICE_GRACE_MS = 4000;
const MEDIA_WATCHDOG_MS = 3000;
// A P2P leg that hasn't reached "connected"/"completed" within this long since it was
// created is treated as STUCK and rebuilt (offer/answer or an ICE candidate was lost, or a
// glare cross-wired it — none of which flip the PC to "failed"). Generous, so a merely-slow
// TURN/ICE handshake on a weak link isn't rebuilt needlessly.
const P2P_STUCK_MS = 8000;
// Jam receive cushion: NOT 0 (0 makes NetEQ choppy on the slightest reordering — see
// above). It's now the user's "Buffer de jitter" slider (jamBufferMinMs, ms), applied
// live to every receiver, so they trade latency vs stability themselves; default 30 ms
// (clean, below normal's 50). The network-monitor return (your OWN producer, self-consumed via the SFU) is a
// server LOOPBACK — very low jitter, no packet reordering between peers. And it's a
// TIMING reference (you already know what you played), so occasional micro-drops matter
// far less than latency. So it runs a much tighter cushion than peer audio: 8 ms, to
// keep "el audio que vuelve a mí" as immediate as possible. Lower it further only if it
// doesn't start cutting.
const MONITOR_JITTER_HINT = 0.008;

// Set the receiver-side jitter buffer target. `jitterBufferTarget` (RTCRtpReceiver,
// Chrome 124+) is the modern, spec'd successor to the non-standard track
// `playoutDelayHint` — and crucially Chrome now *honours it* while increasingly
// ignoring the old hint. In jam mode we ask for 0 (minimum the UA allows) so the
// return is heard as early as the network permits; otherwise the small floor
// (ms) matching JITTER_BUFFER_HINT. We set BOTH APIs at each receive site: the
// new one for Chrome 124+, the old hint as a fallback for anything older/Firefox.
// Wrapped in try/catch because the setter throws RangeError outside [0, 4000] and
// isn't present on every engine.
function setReceiverJitterTarget(receiver: RTCRtpReceiver | undefined, targetMs: number) {
  if (!receiver || !("jitterBufferTarget" in receiver)) return;
  try {
    (receiver as unknown as Record<string, number | null>).jitterBufferTarget = Math.max(
      0,
      Math.min(4000, targetMs),
    );
  } catch {
    /* unsupported value/engine — the playoutDelayHint fallback still applies */
  }
}

async function setSenderMaxBitrate(
  sender: RTCRtpSender | null | undefined,
  kbps: number,
): Promise<void> {
  if (!sender) return;
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    // Always set an EXPLICIT maxBitrate (128 kbps = full-quality voice ceiling).
    // Leaving it undefined ("unlimited") made Chrome sit at its low mono-voice
    // DEFAULT (~32 kbps) on a fresh sender — that was the "joins at low quality"
    // bug. An explicit cap also makes every re-apply a real parameter change that
    // actually kicks the encoder to the target.
    const max = kbps >= 128 ? 128000 : kbps * 1000;
    for (const enc of params.encodings) enc.maxBitrate = max;
    await sender.setParameters(params);
  } catch (err) {
    console.error("[bitrate] setParameters failed:", err);
  }
}

function createAudioPipeline(track: MediaStreamTrack): Omit<PeerAudio, "consumer"> {
  const stream = new MediaStream([track]);
  const audioEl = new Audio();
  audioEl.srcObject = stream;
  audioEl.autoplay = true;
  // iOS Safari requires webkit attributes
  (audioEl as unknown as Record<string, boolean>).playsInline = true;
  (audioEl as unknown as Record<string, string>).webkitPlaysinline = "true";
  // Mute the HTML element — audio is routed through the shared AudioContext.
  // NOTE: iOS Safari ignores `volume = 0` on media elements (volume is hardware-
  // controlled there), so the element would play at full volume ALONGSIDE the
  // Web Audio graph → doubled/"chorus" audio on iOS. `muted` IS honoured on iOS,
  // so it actually silences the element, leaving the AudioContext as the single
  // playback path (and preserving per-peer gain/ducking).
  audioEl.volume = 0;
  audioEl.muted = true;

  resumeSharedContext();

  const sourceNode = sharedAudioContext.createMediaStreamSource(stream);
  const gainNode = sharedAudioContext.createGain();
  gainNode.gain.value = 1;
  sourceNode.connect(gainNode);

  const panner = sharedAudioContext.createPanner();
  panner.panningModel = "HRTF";
  // Direction only: rolloffFactor 0 means the seat's DISTANCE from the listener
  // never changes loudness — walking around the floor only changes WHERE a voice
  // sounds, never how loud (distance-as-volume was intentionally removed).
  panner.rolloffFactor = 0;

  // Kept as a transparent pass-through so the wiring (and the self-monitor chain)
  // stay identical; it no longer dulls by distance.
  const airFilter = sharedAudioContext.createBiquadFilter();
  airFilter.type = "lowpass";
  airFilter.frequency.value = 22000;
  airFilter.Q.value = 0.7;

  // Start non-spatial; applySpatialLayout inserts the panner when it's enabled.
  // Output goes to the master bus (which routes to the plain or low-latency sink).
  gainNode.connect(masterBus);

  // Speaking detector: a passive analyser tapping the raw source (not connected
  // onward, so it never affects playback). The detection loop reads its level.
  const analyser = sharedAudioContext.createAnalyser();
  analyser.fftSize = 1024;
  sourceNode.connect(analyser);

  return { audioEl, gainNode, sourceNode, panner, airFilter, analyser };
}

// ⚠️ Jam PEER audio path (2026-08-27). CONFIRMED LIVE: the custom low-latency playout —
// the WT mesh (Opus 2.5 ms → our jitter buffer → MediaStreamTrackGenerator) AND the
// NetEQ bypass (encodedInsertableStreams tap) — produces audible crackling/clipping for
// EVERYONE, on every machine (not laptops, not one bad network). Meanwhile the standard
// mediasoup/WebRTC/NetEQ path (what "modo normal" uses) is clean. So jam now plays peers
// through that SAME clean NetEQ path, keeping only the SAFE latency tuning
// (jitterBufferTarget=0 + the send-side ptime/FEC/priority). The custom pipeline is a
// nice idea that didn't deliver clean audio — parked behind these flags. Do NOT flip
// them back on without fixing the underlying crackle first.
const JAM_WT_MESH = false; // WT peer mesh playout
const JAM_NETEQ_BYPASS = false; // encoded-transform NetEQ bypass
// Raw-mic send (skip the outgoing soft limiter for ~6 ms less latency). OFF: it shipped a
// CLIPPING signal for a hot mic/instrument — the "clipeando" everyone heard. Jam now sends
// the limited track like normal mode; clean beats the 6 ms.
const JAM_RAW_SEND = false;

// Does this browser expose the Encoded Transform tap we use to bypass NetEQ?
// Chrome/Edge yes; Safari/Firefox no → they just use NetEQ (no bypass, no harm).
const SUPPORTS_INSERTABLE_STREAMS =
  typeof RTCRtpReceiver !== "undefined" &&
  "createEncodedStreams" in (RTCRtpReceiver.prototype as object);

// Tap an SFU consumer's encoded stream. `tap` MUST be true iff the recv PC was
// created with encodedInsertableStreams — because when it was, Chrome routes every
// frame through the tap and an UNtapped consumer is silent (that was the outage).
// So on a flagged transport we tap EVERY consumer: `bypass` ones decode through our
// minimal ring (low latency), the rest just passthrough to NetEQ. Channels come
// from the negotiated codec so decode never guesses. Always safe: any failure
// returns null and the normal pipeline plays.
async function tapConsumer(
  consumer: Consumer,
  gainNode: GainNode,
  tap: boolean,
  bypass: boolean,
): Promise<{ teardown: () => void } | null> {
  if (!tap) return null;
  const receiver = consumer.rtpReceiver;
  if (!receiver) return null;
  const channels =
    (consumer.rtpParameters.codecs?.[0] as { channels?: number } | undefined)?.channels ?? 1;
  try {
    return await setupJamReceiveBypass(receiver, gainNode, sharedAudioContext, channels, bypass);
  } catch {
    return null;
  }
}

// Cached /api/wt-probe result (the embedded QUIC echo relay's URL + self-signed
// cert hash) for the WebTransport 2.5 ms monitor. Fetched once per session.
let wtProbeInfoCache: {
  enabled: boolean;
  url: string | null;
  jamUrl?: string | null;
  certHash: { value: number[] } | null;
} | null = null;
async function fetchWtProbeInfo() {
  if (wtProbeInfoCache) return wtProbeInfoCache;
  try {
    const r = await fetch("/api/wt-probe");
    wtProbeInfoCache = await r.json();
  } catch {
    wtProbeInfoCache = { enabled: false, url: null, certHash: null };
  }
  return wtProbeInfoCache!;
}

function destroyAudioPipeline(pa: PeerAudio) {
  // Restore NetEQ + free the decoder/worker BEFORE closing the consumer.
  pa.jamBypass?.teardown();
  pa.consumer?.close();
  pa.audioEl.srcObject = null;
  pa.audioEl.pause();
  pa.sourceNode.disconnect();
  pa.gainNode.disconnect();
  pa.panner.disconnect();
  pa.airFilter.disconnect();
}

// --- Spatial audio ----------------------------------------------------------
// Seats each participant somewhere on the sphere around you (left/right,
// front/back, up/down, near/far), so you can tell WHO is talking by WHERE they
// sound — and two people talking at once stay separable (the cocktail-party
// effect) instead of mushing together. Seats are ROOM-WIDE: everyone hears a
// given person from the same place. Geometry lives in lib/spatial.ts.
//
// (Re)wire every peer for the current setting and re-apply the seats. Called
// whenever the toggle flips, a seat moves, or the participant set changes.
//
// Music casters are deliberately EXCLUDED: HRTF collapses its input to a single
// point, which would destroy the stereo image of hi-fi music. They stay centred
// and full-stereo, which is the whole point of the music path.
function applySpatialLayout(
  peerAudios: Map<string, PeerAudio>,
  enabled: boolean,
  // When on, EVERY participant is seated on the even spread, ignoring their
  // configured seat (which is kept elsewhere, so turning it off restores it).
  autoAll: boolean,
  isMusic: (peerId: string) => boolean,
  // True while a peer is streaming audio (file/URL/TV/series/share). Their track
  // carries music mixed into their voice, so it stays CENTRED (never panned) —
  // music shouldn't move around the room with the person, like a music caster.
  isStreaming: (peerId: string) => boolean,
  nameOf: (peerId: string) => string,
  // Room-wide seat overrides keyed by displayName. An explicit seat (from the
  // Ctrl+Alt+U panel, shared by everyone) wins unless auto-all is on.
  positions: Record<string, SpatialSeat>,
  // The even-spread seat for a display name — computed over the whole room's
  // participant list, so it's the same on every client.
  autoSeatOf: (name: string) => SpatialSeat,
  // The shared ambience reverb send bus — every peer taps into it so their
  // voice/music is heard "in" the room's space (dry until an ambience is picked).
  reverbSend: AudioNode | null,
) {
  for (const [peerId, pa] of peerAudios) {
    const spatial = enabled && !isMusic(peerId) && !isStreaming(peerId);
    if (spatial) {
      const name = nameOf(peerId);
      const seat = autoAll ? autoSeatOf(name) : (positions[name] ?? autoSeatOf(name));
      const { x, y, z } = seatToPoint(seat);
      pa.panner.positionX.value = x;
      pa.panner.positionY.value = y;
      pa.panner.positionZ.value = z;
    }
    // Rewire the DRY path: gain → [airFilter → panner] → destination. gain feeds
    // only the output + the reverb send, both re-added here after the wholesale
    // disconnect.
    pa.gainNode.disconnect();
    pa.panner.disconnect();
    pa.airFilter.disconnect();
    if (spatial) {
      pa.gainNode.connect(pa.airFilter);
      pa.airFilter.connect(pa.panner);
      pa.panner.connect(masterBus);
    } else {
      pa.gainNode.connect(masterBus);
    }
    // Wet send (survives the disconnect above): tapped post-volume/deafen, so a
    // quieted or deafened peer contributes nothing to the reverb either.
    if (reverbSend) pa.gainNode.connect(reverbSend);
  }
}

export function useMediasoup() {
  const socketRef = useRef<Socket | null>(null);
  // Server-down PROBE interval while disconnected (see MAINT_PROBE_MS).
  const maintTimerRef = useRef<number | null>(null);
  const deviceRef = useRef<Device | null>(null);
  const sendTransportRef = useRef<Transport | null>(null);
  const recvTransportRef = useRef<Transport | null>(null);
  // Whether the current recv transport's PC was created with encodedInsertableStreams
  // (jam room + Chrome). When true, EVERY consumer on it must be tapped (bypass or
  // passthrough) or it goes silent — see tapConsumer.
  const recvInsertableRef = useRef(false);
  const producerRef = useRef<Producer | null>(null);
  // Opt-in camera (video). `cameraStreamRef` is our own camera MediaStream (kept
  // across SFU rebuilds — stopTracks:false on the producer — so a reconnect
  // re-produces from it), `videoProducerRef` the current video producer, and
  // `peerVideosRef` the consumers+streams of each remote peer's camera. Video is
  // SFU-only (a camera forces the room onto the SFU).
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const videoProducerRef = useRef<Producer | null>(null);
  const peerVideosRef = useRef<Map<string, { consumer: Consumer; stream: MediaStream }>>(new Map());
  const toggleCameraRef = useRef<(() => Promise<void>) | null>(null);
  // Network-monitor self-consumer (our own producer returned via the server, as
  // a Jamulus-style timing reference). SFU-only; keyed by the producer id it
  // follows so a re-produce re-establishes it.
  const netMonitorRef = useRef<
    | (ReturnType<typeof createAudioPipeline> & {
        consumer?: Consumer;
        producerId?: string;
        jamBypass?: { teardown: () => void } | null;
        // Optional dedicated output: when the user picks a second card for the
        // return, its gain feeds this MediaStreamDestination → <audio> (setSinkId)
        // instead of the shared context's primary output.
        monitorDest?: MediaStreamAudioDestinationNode;
        monitorEl?: HTMLAudioElement;
      })
    | null
  >(null);
  // Alternative monitor playout: our WebCodecs decode written to a
  // MediaStreamTrackGenerator → <audio> (WebRTC's ~23ms output instead of the
  // AudioContext graph's ~42ms). Used for the network monitor in jam on Chrome/Edge;
  // mutually exclusive with netMonitorRef (createEncodedStreams is once-per-receiver).
  const netMonitorGenRef = useRef<{
    gen: GeneratorMonitorHandle;
    consumer: Consumer;
    producerId: string;
  } | null>(null);
  // WebTransport 2.5 ms monitor (Jamulus-frame-size self-return over QUIC, bypassing
  // WebRTC's audio path). Mutually exclusive with the two refs above.
  const netMonitorWtRef = useRef<{ handle: WtMonitorHandle; producerId: string } | null>(null);
  // Jam PEER mesh over WebTransport (2.5 ms frames, routed between clients). While
  // it's up, masterBus is muted so the mediasoup peer audio doesn't double it.
  const wtMeshRef = useRef<WtMeshHandle | null>(null);
  // Shared metronome: server clock-sync + a locally-generated, server-locked click.
  const clockSyncRef = useRef<ClockSync | null>(null);
  const metronomeRef = useRef<Metronome | null>(null);
  const metronomeAnchorRef = useRef<number>(0);
  // Live jitter-buffer bounds (ms) for every jam playout path — a SHARED object the
  // sliders mutate in place, so the running buffers pick up new min/max without a
  // rebuild. Seeded from the persisted store values.
  const jamBoundsRef = useRef<JamBufferBounds>({
    minMs: useRoomStore.getState().jamBufferMinMs,
    maxMs: useRoomStore.getState().jamBufferMaxMs,
  });
  const peerAudiosRef = useRef<Map<string, PeerAudio>>(new Map());
  const localStreamRef = useRef<MediaStream | null>(null);
  // True when we joined WITHOUT a microphone (opted out, or none available /
  // permission denied) — we listen and use text chat only. The outgoing track is
  // always outDest's (silent with no mic connected), so producing/adding it
  // still works; we just never acquire a mic and stay muted. Persists across
  // reconnects so a rejoin doesn't re-prompt.
  const noMicRef = useRef(false);
  // Current room voice bitrate in kbps (128 = original). Re-applied to new
  // senders on (re)produce / new P2P connection so they match the room.
  const roomBitrateRef = useRef(128);
  // Local adaptive uplink cap (kbps), <= roomBitrateRef. See the adaptive-bitrate effect.
  const adaptiveCapRef = useRef(128);
  // P2P
  const p2pConnectionsRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  // Remote ICE candidates that arrived before their peer connection had a
  // remote description (or before it existed at all) — applied after
  // setRemoteDescription instead of being dropped (addIceCandidate throws
  // without a remote description, and a lost host candidate can stall ICE).
  const pendingCandidatesRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  // Monotonic per-peer offer counter: a queued offer handler bails when a
  // newer offer from the same peer arrived while it waited in the transition
  // chain — answering the superseded one would consume the newer session's
  // queued candidates and build a dead connection.
  const offerSeqRef = useRef<Map<string, number>>(new Map());
  // P2P NEGOTIATION GENERATIONS. Every offer carries a `gen` (a counter on the offering
  // side — the lower id, which always owns the leg), echoed in the answer and in both
  // sides' ICE candidates. Without it, a leg rebuilt twice in quick succession (both sides
  // detecting the same outage) accepted a STALE answer on the new connection (the old
  // connection's ICE/DTLS credentials → stuck "connecting"), and candidates of a newer
  // offer landed on the previous connection and were lost — "can't hear someone" until the
  // stuck-leg watchdog rebuilt it, and the race could repeat. Messages without `gen` (a
  // peer still on an older bundle) are handled exactly as before. (P2P audit.)
  const pcGenRef = useRef<WeakMap<RTCPeerConnection, number>>(new WeakMap());
  const genCounterRef = useRef(0);
  // Peer ids that LEFT (socket ids never come back). Queued jobs (offer / recover /
  // renegotiate) that run after a peer-left must not build a ghost connection to them.
  const leftPeersRef = useRef<Set<string>>(new Set());
  // Last recovery attempt per peer, for the back-off that replaced the old give-up cap.
  const p2pLastRecoverAtRef = useRef<Map<string, number>>(new Map());
  // One mic (re)acquisition at a time, shared by every caller.
  const micAcquireRef = useRef<Promise<MediaStream | null> | null>(null);
  // Re-acquire the mic when its track ends mid-call (set once the helpers exist).
  const onMicEndedRef = useRef<() => void>(() => {});
  // Mode transitions / rejoins queued or running (the watchdog stays out of their way).
  const transitionsBusyRef = useRef(0);
  // Check the signalling socket is really alive (see probeSocket in join()).
  const probeSocketRef = useRef<(why: string) => void>(() => {});
  // Removes the network/visibility listeners join() installs.
  const netListenersCleanupRef = useRef<(() => void) | null>(null);
  // Forced rejoins (failed SFU switch, SFU without transports, failed rejoin, dead
  // socket) with a growing back-off, so a persistent server-side failure can't make
  // every client reconnect every ~20 s forever (each cycle = leave/join cues for all).
  const forcedRejoinsRef = useRef(0);
  const forceRejoinTimerRef = useRef<number | null>(null);
  const forceRejoinRef = useRef<(why: string, minDelayMs?: number) => void>(() => {});
  const modeRef = useRef<RoomMode>("p2p");
  // --- Media-path recovery (independent of the signaling socket) ---
  // A P2P peer's grace timer: "disconnected" may self-heal, so we wait briefly before
  // rebuilding; "failed" recovers immediately (no timer). Keyed by peerId.
  const p2pGraceTimersRef = useRef<Map<string, number>>(new Map());
  // Per-peer recovery attempt counters (reset to 0 on a healthy state) — bound retries
  // and back off a flapping link.
  const p2pRecoverAttemptsRef = useRef<Map<string, number>>(new Map());
  // SFU transport recovery: grace timers + attempt counters, keyed by "send"/"recv".
  const sfuGraceTimersRef = useRef<Map<"send" | "recv", number>>(new Map());
  const sfuRecoverAttemptsRef = useRef<Map<"send" | "recv", number>>(new Map());
  // producerIds we currently hold a consumer for — used by the resync to consume only
  // what we're MISSING (a missed new-producer / a raced consume) without double-consuming.
  const consumedProducerIdsRef = useRef<Set<string>>(new Set());
  const sfuMissingTicksRef = useRef(0);
  // Producers with a consume IN FLIGHT, and the consumer that currently OWNS each
  // producer. Three paths consume concurrently (the new-producer event, the resync after
  // join/ICE restart/watchdog, and the pending-queue drain), and consumedProducerIdsRef
  // was only filled AFTER the async consume finished — so the same producer got consumed
  // twice; the second replaced the first, whose close handler then removed the producer
  // from the "consumed" set although the new consumer was alive → every 15 s resync
  // re-consumed it (an audio cut each time) and each round leaked a server consumer
  // still forwarding RTP (bandwidth growing all call long). Found by the SFU audit.
  const consumingProducerIdsRef = useRef<Set<string>>(new Set());
  const consumerOwnerRef = useRef<Map<string, Consumer>>(new Map());
  // When each P2P PC was (re)created — so the watchdog can rebuild a leg STUCK in
  // "connecting"/"new" (offer/answer or an ICE candidate lost on a flaky link, or a
  // glare cross-wire) that never reaches "connected" and never flips to "failed" either.
  // That stuck state was the invisible, unrecoverable case behind "los demás dejan de
  // escuchar a X tras reconectar". Cleared when the leg is dropped.
  const p2pCreatedAtRef = useRef<Map<string, number>>(new Map());
  // The media watchdog interval (a safety net over the event handlers): polls every
  // connection's state and triggers recovery even if a state-change event was missed.
  const watchdogTimerRef = useRef<number | null>(null);
  // Recovery entry points held in refs so the connection builders can call them without
  // a useCallback ordering / circular-dependency knot (the builder creates the handler
  // that triggers recovery, and recovery rebuilds via the builder).
  const recoverP2pPeerRef = useRef<(peerId: string) => void>(() => {});
  const recoverSfuTransportRef = useRef<(direction: "send" | "recv") => void>(() => {});
  const resyncProducersRef = useRef<() => void>(() => {});
  // Producers announced while the SFU transports were still being built —
  // consumed at the end of setupSfu instead of being silently dropped.
  const pendingProducersRef = useRef<Array<{ peerId: string; producerId: string; source: string }>>(
    [],
  );
  // P2P↔SFU transitions (and reconnect rebuilds) are serialized through this
  // promise chain so an in-flight transition always finishes tearing down /
  // building up before the next starts — overlapping async handlers could
  // otherwise re-add stale connections after a newer teardown already ran.
  const transitionChainRef = useRef<Promise<void>>(Promise.resolve());
  // Outgoing audio graph: mic → micGain → limiter → outDest → outgoing track.
  // The track added to peers / produced to the SFU is always outDest's, so the
  // mic slider just rides `micGain` and shared system audio is mixed straight
  // into `outDest` (bypassing the gain/limiter so the music keeps its dynamics).
  const outGraphRef = useRef<{
    micSource: MediaStreamAudioSourceNode | null;
    micGain: GainNode;
    makeupGain: GainNode;
    limiter: DynamicsCompressorNode;
    outDest: MediaStreamAudioDestinationNode;
    displaySource: MediaStreamAudioSourceNode | null;
    // Two persistent file slots feed the shared fileVolumeGain → outDest chain.
    // The file mixes directly into the voice track (no separate producer).
    // The active slot's xfadeGain is 1; the idle slot's is 0.
    // (createMediaElementSource may only be called once per element — the slots
    // are created lazily and reused; only .src is swapped per load.)
    fileSlots: [FileSlot, FileSlot] | null;
    activeSlot: 0 | 1;
    // Source-side volume gain for the file stream on the SENT path. Inserted
    // before outDest so lowering it quiets the file for ALL listeners.
    // The local monitor (source → sharedAudioContext.destination) bypasses this
    // and stays at full volume. Null until the file path is first started.
    fileVolumeGain: GainNode | null;
    micStream: MediaStream | null;
    // Mono-centering stage (see ensureOutGraph). `centerRKeep` passes the mic's own
    // R channel; `centerLToR` cross-feeds L into the R output. When the mic's R is
    // detected SILENT (iPhone built-in arrives as 2ch with R=zeros, or a genuine mono
    // mic), detectMonoCentering flips these so R := L → the mono is CENTRED instead of
    // left-only; a real stereo mic keeps its R. `centerAnalyserR` taps the raw mic R
    // for that detection.
    centerRKeep: GainNode;
    centerLToR: GainNode;
    centerAnalyserR: AnalyserNode;
    // Raw mic L tap: tells a muted/disabled track (L AND R exactly 0) apart from a
    // mono-on-the-left capture (L has signal, R is 0), so detection never decides on
    // a silent track.
    centerAnalyserL: AnalyserNode;
    // Self-monitor spatialisation (see applyMicMonitor).
    monitorAir: BiquadFilterNode;
    monitorPanner: PannerNode;
    // Secondary input device: captured stereo + no voice-processing, mixed
    // directly into outDest alongside the mic chain.
    secondarySource: MediaStreamAudioSourceNode | null;
    secondaryGain: GainNode | null;
    secondaryStream: MediaStream | null;
    // Room ambience (reverb): everything speaker-bound sends into reverbInput →
    // convolver → reverbWet → destination. reverbWet is 0 (dry) until an ambience
    // is picked. See applyAmbience.
    reverbInput: GainNode;
    reverbConvolver: ConvolverNode;
    reverbWet: GainNode;
  } | null>(null);
  // Audio share (system / tab audio mixed into the voice track via outDest)
  const displayStreamRef = useRef<MediaStream | null>(null);
  // Timer for the one-shot mono-centering detection (see detectMonoCentering).
  const monoDetectTimerRef = useRef<number | null>(null);
  // Local anti-spam guard for instant "thunk" feedback (the server enforces the
  // same 5-per-10s budget authoritatively).
  const chatLimiterRef = useRef(new RateLimiter());
  // Precomputed shuffled play order for the current playlist. Rebuilt whenever
  // the playlist is set or shuffle is toggled. Each entry is a playlist index.
  const shuffleOrderRef = useRef<number[]>([]);
  // Live-TV playback (Shaka + a dedicated <audio>, routed through fileVolumeGain).
  // createMediaElementSource is one-shot per element, so element + source are made
  // once and reused; only the Shaka player's loaded content changes per channel.
  const tvAudioRef = useRef<HTMLAudioElement | null>(null);
  const tvSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  // Loosely typed: the shaka.Player instance (lazy-loaded).
  const tvPlayerRef = useRef<{
    configure(c: unknown): void;
    load(u: string): Promise<void>;
    unload(): Promise<void>;
  } | null>(null);
  // True while a TV channel is the current streamer source. TV audio is a live
  // Shaka stream, not a file slot, so it can't cross-fade — startFileSource and
  // startPlaylist check this and force a clean stopFileStream first instead of
  // taking the crossfade branch (which would leave TV running alongside the
  // new source).
  const tvActiveRef = useRef(false);
  // Series playback: a dedicated <audio> whose src is the same-origin
  // /api/audio-proxy (the .m4b lacks CORS), routed through fileVolumeGain like TV.
  // createMediaElementSource is one-shot per element, so element + source persist.
  const serieAudioRef = useRef<HTMLAudioElement | null>(null);
  const serieSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const serieActiveRef = useRef(false);
  const serieEpisodesRef = useRef<Episode[]>([]);
  const serieIndexRef = useRef(0);
  const serieNameRef = useRef<string | null>(null);
  const serieProgressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Stable ref so that ended handlers can call playTrack without a stale closure.
  // Updated synchronously every render after playTrack is defined.
  const playTrackRef = useRef<((index: number) => Promise<void>) | null>(null);
  // Per-slot generation counter for stale fade-pause cancellation. Each entry
  // is incremented before scheduling a fade-pause on that slot. A scheduled
  // timeout checks that the captured generation still matches before pausing,
  // so a rapid skip (which increments the counter) makes the old timer a no-op.
  // Indexed by slot index (0 or 1). Also holds the pending timer IDs so they
  // can be cancelled on teardown.
  const fadeGenRef = useRef<[number, number]>([0, 0]);
  const fadeTimerRef = useRef<[number | null, number | null]>([null, null]);
  // The first received chat message carries a one-time hint that Alt+1..0
  // reads recent messages aloud even with the chat panel closed.
  const chatHintGivenRef = useRef(false);
  // Last time we emitted a chat typing tick, to throttle key repeat (see below).
  const lastTypingTickRef = useRef(0);
  const store = useRoomStore;
  // One tick per keystroke while composing chat: play it here (so the typist
  // hears their own rhythm) and send it to the room. Throttled so a held key
  // can't machine-gun; the server enforces the same floor authoritatively.
  const typingTick = useCallback(() => {
    const now = Date.now();
    if (now - lastTypingTickRef.current < 40) return;
    lastTypingTickRef.current = now;
    playTypingTick(sharedAudioContext);
    socketRef.current?.emit("typing-tick");
  }, []);

  // Queue `fn` behind any in-flight mode transition. The chain itself never
  // breaks (failures are surfaced to the caller's promise, then swallowed for
  // the next link), so one failed transition can't wedge all later ones.
  const runTransition = useCallback(<T>(fn: () => Promise<T>): Promise<T> => {
    transitionsBusyRef.current += 1;
    const run = transitionChainRef.current.then(fn);
    transitionChainRef.current = run.then(
      () => {
        transitionsBusyRef.current -= 1;
      },
      () => {
        transitionsBusyRef.current -= 1;
      },
    );
    return run;
  }, []);

  const emit = useCallback(
    <T>(event: string, data?: unknown): Promise<T> =>
      new Promise((resolve, reject) => {
        const socket = socketRef.current;
        if (!socket) return reject(new Error("No socket"));
        // The timeout matters beyond slow servers: if the socket drops while
        // an ack is pending, socket.io NEVER invokes the callback — an
        // un-timed-out emit inside a queued transition would leave the
        // transition chain pending forever and block the reconnect rejoin.
        socket
          .timeout(20_000)
          .emit(event, data, (err: Error | null, res: T & { ok: boolean; error?: string }) => {
            if (err) return reject(err);
            if (res.ok) resolve(res);
            else reject(new Error(res.error || "Unknown error"));
          });
      }),
    [],
  );

  // The gain a peer's audio should currently play at: the listener's per-peer
  // volume, zeroed while deafened.
  // Nudge ("zumbido"): buzz the whole room, MSN-style. Played locally right away
  // so the sender gets instant feedback, then broadcast by the server. If the
  // server refuses (throttled), the "thunk" cue + an announcement say so — the
  // same feedback a rate-limited chat message gets.
  const sendNudge = useCallback(async () => {
    playCue(sharedAudioContext, "zumbido");
    try {
      await emit("nudge");
    } catch {
      playCue(sharedAudioContext, "thunk");
      store.getState().announce(m.nudge_too_soon());
    }
  }, [emit, store]);

  const effectiveGain = useCallback(
    (peerId: string): number => {
      const state = store.getState();
      const peer = state.peers.get(peerId);
      if (!peer || state.isDeafened) return 0;
      return peer.volume;
    },
    [store],
  );

  // Per-key state for the toggle coalescer (see TOGGLE_DEDUP_MS): a debounce
  // timer, the value we last surfaced, and the latest pending value + emitter.
  const surfaceRef = useRef<
    Map<
      string,
      {
        timer: number | null;
        lastEmitted: boolean | undefined;
        latestValue: boolean;
        latestEmit: () => void;
      }
    >
  >(new Map());

  // Coalesce a rapid run of boolean-state toggles (mute, ducking, …) into at
  // most a leading + a trailing announcement. `emit` does the actual
  // announce/chime for THIS change; it runs immediately on the first change of a
  // burst, and again when the burst settles iff the final value differs from the
  // last surfaced one. The underlying effect (mute/gain) is applied by the
  // caller BEFORE this — only the user-facing surfacing is debounced.
  const surfaceToggle = useCallback((key: string, value: boolean, emit: () => void) => {
    const map = surfaceRef.current;
    const s = map.get(key) ?? {
      timer: null,
      lastEmitted: undefined as boolean | undefined,
      latestValue: value,
      latestEmit: emit,
    };
    s.latestValue = value;
    s.latestEmit = emit;
    // Leading edge: nothing pending and this is a genuine change → surface now.
    if (s.timer === null && value !== s.lastEmitted) {
      s.lastEmitted = value;
      emit();
    }
    if (s.timer !== null) clearTimeout(s.timer);
    s.timer = window.setTimeout(() => {
      s.timer = null;
      if (s.latestValue !== s.lastEmitted) {
        s.lastEmitted = s.latestValue;
        s.latestEmit();
      }
    }, TOGGLE_DEDUP_MS);
    map.set(key, s);
  }, []);

  // The even-spread seat for a display name, computed over the WHOLE room's
  // participant list (me + non-music peers, sorted by name) — so the automatic
  // seating (and the "auto-position everyone" mode) is identical on every
  // client, and each voice keeps its spot as others come and go.
  const spatialAutoSeatOf = useCallback(() => {
    const state = store.getState();
    const names = new Set<string>();
    if (state.displayName) names.add(state.displayName);
    for (const p of state.peers.values()) if (!p.isMusic) names.add(p.displayName);
    const sorted = [...names].sort();
    return (name: string): SpatialSeat =>
      autoSeat(Math.max(0, sorted.indexOf(name)), sorted.length || 1);
  }, [store]);

  // Re-seat everyone for the current spatial setting. Called when the toggle
  // flips and whenever the participant set changes (so seats stay spread out).
  const refreshSpatial = useCallback(() => {
    const state = store.getState();
    applySpatialLayout(
      peerAudiosRef.current,
      state.spatialAudio,
      state.spatialAutoAll,
      (peerId) => !!state.peers.get(peerId)?.isMusic,
      (peerId) => !!state.peers.get(peerId)?.isStreaming,
      (peerId) => state.peers.get(peerId)?.displayName ?? "",
      state.spatialPositions,
      spatialAutoSeatOf(),
      outGraphRef.current?.reverbInput ?? null,
    );
  }, [store, spatialAutoSeatOf]);

  // Decoded real-space impulse responses, cached by preset id after the first
  // fetch. `null` marks a load that failed, so we don't retry it every time.
  const irCacheRef = useRef<Map<string, AudioBuffer | null>>(new Map());
  // Prepared reverb impulses: direct removed + unit-energy normalised, with the
  // wet gain derived from the file's own measurements (see lib/ir-analysis).
  const irPreparedRef = useRef<Map<string, { buffer: AudioBuffer; gain: number }>>(new Map());
  const loadIr = useCallback(async (id: string, url: string): Promise<AudioBuffer | null> => {
    const cache = irCacheRef.current;
    if (cache.has(id)) return cache.get(id) ?? null;
    try {
      const res = await fetch(url);
      const buf = await sharedAudioContext.decodeAudioData(await res.arrayBuffer());
      cache.set(id, buf);
      return buf;
    } catch {
      cache.set(id, null);
      return null;
    }
  }, []);

  // Load the room's chosen ambience into the shared reverb and ramp the wet
  // return. Every ambience is a recorded impulse (genuine convolution of a real
  // space): built-ins bundled at /ir/<id>.ogg, extras streamed from the server's
  // IR folder (see ambienceIrUrl). "seco"/unknown = fully dry.
  const applyAmbience = useCallback(async () => {
    const g = outGraphRef.current;
    if (!g) return;
    const id = store.getState().ambience;
    const url = ambienceIrUrl(id, store.getState().serverAmbiences);
    const now = sharedAudioContext.currentTime;
    if (!url) {
      g.reverbWet.gain.setTargetAtTime(0, now, 0.05);
      return;
    }
    const buffer = await loadIr(id, url);
    // The room may have changed ambience while the IR was loading — only apply
    // if this is still the current one.
    if (store.getState().ambience !== id) return;
    if (!buffer) {
      // Impulse missing/failed to load → stay dry (no synthetic fallback).
      g.reverbWet.gain.setTargetAtTime(0, sharedAudioContext.currentTime, 0.05);
      return;
    }
    // Measure THIS impulse and derive its wet level from the file itself
    // (ISO 3382-1 metrics — see lib/ir-analysis.ts). Replaces the single
    // hand-tuned constant that every space used to share: across this library
    // the measured DRR spans ~34 dB, i.e. spaces whose natural reverberation
    // differs by ~50x were all getting the same dose, which is why small rooms
    // sounded artificial. Cached per impulse, so it's computed once.
    let prepared = irPreparedRef.current.get(id);
    if (!prepared) {
      const analysis = analyseImpulse(buffer);
      const { gain, source } = wetGainFor(analysis);
      prepared = { buffer: buildReverbImpulse(sharedAudioContext, buffer, analysis), gain };
      irPreparedRef.current.set(id, prepared);
      console.log(
        `[ambience] ${id}: RT60=${analysis.rt60?.toFixed(2) ?? "—"}s ` +
          `DRR=${analysis.drr?.toFixed(1) ?? "—"}dB C50=${analysis.c50?.toFixed(1) ?? "—"}dB ` +
          `SNR=${analysis.snr.toFixed(0)}dB fit=${analysis.decayFit.toFixed(3)} ` +
          `→ wet=${gain.toFixed(3)} (via ${source})`,
      );
    }
    // normalize=false: the impulse is normalised to unit energy by
    // buildReverbImpulse, which is what makes the derived gain exact. Leaving
    // the browser's own normalisation on would rescale by an unknown factor and
    // put the guesswork straight back in.
    g.reverbConvolver.normalize = false;
    g.reverbConvolver.buffer = prepared.buffer;
    g.reverbWet.gain.setTargetAtTime(prepared.gain, sharedAudioContext.currentTime, 0.05);
  }, [store, loadIr]);

  // Pick the room's ambience (Ctrl+Alt+A panel). Server-owned and broadcast:
  // every client applies it from the `ambience` handler.
  const setAmbience = useCallback((id: string) => {
    socketRef.current?.emit("set-ambience", { id });
  }, []);

  // Move a participant's seat in the room's 3D field. Room-wide: the server
  // stores it (by display name) and broadcasts to everyone, so a person sounds
  // like they're in the same place for ALL listeners. Called live while dragging
  // the slider in the hidden Ctrl+Alt+U panel.
  const setSpatialPosition = useCallback((name: string, seat: SpatialSeat) => {
    socketRef.current?.emit("set-spatial-position", { name, ...seat });
  }, []);

  // Toggle spatial audio (Ctrl+Alt+E) for the WHOLE room. Like the bitrate
  // shortcut, whoever presses it flips it for everyone: the server stores it and
  // broadcasts, and every client (including this one) applies it from the
  // `spatial-enabled` handler — so there's no local-only state to drift.
  const toggleSpatialAudio = useCallback(() => {
    socketRef.current?.emit("set-spatial-enabled", { enabled: !store.getState().spatialAudio });
  }, [store]);

  // Turn "auto-position everyone" on/off for the WHOLE room (the panel checkbox).
  // Server-owned and broadcast, like the spatial toggle: every client applies it
  // from the `spatial-auto` handler.
  const setSpatialAutoAll = useCallback((enabled: boolean) => {
    socketRef.current?.emit("set-spatial-auto", { enabled });
  }, []);

  // --- Shared: clean up all peer audio ---
  const cleanupAllPeerAudio = useCallback(() => {
    for (const pa of peerAudiosRef.current.values()) {
      destroyAudioPipeline(pa);
    }
    peerAudiosRef.current.clear();
  }, []);

  // Drop one peer's incoming video (camera off, peer left, or SFU teardown): close
  // the consumer and clear the store so their <video> disappears.
  const dropPeerVideo = useCallback((peerId: string) => {
    const v = peerVideosRef.current.get(peerId);
    if (v) {
      try {
        v.consumer.close();
      } catch {
        /* already closed */
      }
      peerVideosRef.current.delete(peerId);
    }
    useRoomStore.getState().setPeerVideo(peerId, null);
  }, []);

  const cleanupAllPeerVideo = useCallback(() => {
    for (const peerId of Array.from(peerVideosRef.current.keys())) {
      dropPeerVideo(peerId);
    }
  }, [dropPeerVideo]);

  // --- Outgoing audio graph (mic gain + soft limiter, + optional shared audio) ---
  // Built lazily and reused for the whole session. The produced/added track is
  // always `outDest`'s, so we never have to swap tracks on senders/producer.
  const ensureOutGraph = useCallback(() => {
    if (outGraphRef.current) return outGraphRef.current;
    // The mic now flows through the shared context, so it must be running
    // (it starts suspended on iOS until a user gesture).
    resumeSharedContext();
    const ctx = sharedAudioContext;
    const micGain = ctx.createGain();
    micGain.gain.value = store.getState().micGain;
    // MAKEUP GAIN for the suppression-OFF path. With noise suppression ON, iOS/WebKit's
    // VPIO applies its own AGC — it compresses and lifts the quiet body of speech, so the
    // voice sounds loud and even. With suppression OFF we send the raw mic: peaks are fine
    // (measured ~0.4 on a real iPhone) but the average is low, so it's perceived quiet and
    // the slider has to go to 400%. This makeup gain drives the signal into the existing
    // limiter (threshold -3, ratio 20), which catches the peaks — so the body of the voice
    // comes up to roughly the suppression-ON loudness without clipping. Transparent (1.0)
    // when suppression is ON (VPIO already did it) and in jam (wants the rawest path).
    // applyMicMakeup sets it from the current voice-processing / jam state.
    const makeupGain = ctx.createGain();
    makeupGain.gain.value = 1;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = MIC_LIMITER.threshold;
    limiter.knee.value = MIC_LIMITER.knee;
    limiter.ratio.value = MIC_LIMITER.ratio;
    limiter.attack.value = MIC_LIMITER.attack;
    limiter.release.value = MIC_LIMITER.release;
    const outDest = ctx.createMediaStreamDestination();
    outDest.channelCount = 2;
    outDest.channelCountMode = "explicit";
    outDest.channelInterpretation = "speakers";
    // MONO-CENTERING STAGE. MEASURED on a real iPhone: WebKit's getUserMedia hands the
    // BUILT-IN mics back as a 2-CHANNEL track whose RIGHT channel is filled with ZEROS
    // (a mono signal masquerading as stereo — no web API reaches the native AVFAudio
    // stereo built-in capture; WebKit bug #210231). Negotiated as stereo Opus that
    // plays back ONLY on the LEFT. A real stereo mic (external interface like the
    // Maono) has signal in BOTH channels. So we split the mic and cross-feed L into the
    // R output ONLY when R is silent: `centerRKeep` (R→R) starts at 1 and `centerLToR`
    // (L→R) at 0 (stereo default); detectMonoCentering measures the mic's R after
    // connect and, if silent, ramps to R:=L → the mono is CENTRED. Real stereo keeps
    // its R untouched. Shared music/files mix straight into outDest (already stereo),
    // bypassing this stage. `centerAnalyserR` taps the raw mic R for the detection.
    const micSplit = ctx.createChannelSplitter(2);
    const micMerge = ctx.createChannelMerger(2);
    const centerRKeep = ctx.createGain();
    centerRKeep.gain.value = 1;
    const centerLToR = ctx.createGain();
    centerLToR.gain.value = 0;
    const centerAnalyserR = ctx.createAnalyser();
    centerAnalyserR.fftSize = 2048;
    const centerAnalyserL = ctx.createAnalyser();
    centerAnalyserL.fftSize = 2048;
    micGain.connect(makeupGain);
    makeupGain.connect(limiter);
    limiter.connect(micSplit);
    micSplit.connect(micMerge, 0, 0); // mic L -> output L (always)
    micSplit.connect(centerRKeep, 1); // mic R -> keep-gain -> output R
    centerRKeep.connect(micMerge, 0, 1);
    micSplit.connect(centerLToR, 0); // mic L -> cross-feed-gain -> output R (when R silent)
    centerLToR.connect(micMerge, 0, 1);
    micSplit.connect(centerAnalyserR, 1); // tap the raw mic R for silence detection
    micSplit.connect(centerAnalyserL, 0); // tap the raw mic L (is the track live at all?)
    micMerge.connect(outDest);
    // Spatialised self-monitor: when the monitor is on AND spatial audio is on,
    // your own voice is played back through YOUR seat, so you hear yourself
    // where the room hears you (and can hear your own position change as you
    // drag the sliders). Built once; applyMicMonitor wires/unwires it.
    const monitorAir = ctx.createBiquadFilter();
    monitorAir.type = "lowpass";
    monitorAir.frequency.value = 22000; // transparent pass-through (no distance dulling)
    monitorAir.Q.value = 0.7;
    const monitorPanner = ctx.createPanner();
    monitorPanner.panningModel = "HRTF";
    monitorPanner.rolloffFactor = 0; // direction only — never changes loudness
    // Shared ambience reverb bus: every speaker-bound source sends into
    // reverbInput; the wet return goes to the speakers. Dry until an ambience is
    // picked (reverbWet 0). applyAmbience loads the impulse + sets the wet level.
    const reverbInput = ctx.createGain();
    const reverbConvolver = ctx.createConvolver();
    // Normalise the impulse (the default): keeps reverb loudness consistent
    // across rooms regardless of tail length. "Raw energy" (normalize=false) let
    // long tails accumulate huge energy and SATURATE — this is the clean setting.
    reverbConvolver.normalize = true;
    const reverbWet = ctx.createGain();
    reverbWet.gain.value = 0;
    reverbInput.connect(reverbConvolver);
    reverbConvolver.connect(reverbWet);
    reverbWet.connect(masterMute);
    // The monitor edge is wired by applyMicMonitor (called right after this and
    // whenever the monitor / spatial settings change).
    outGraphRef.current = {
      micSource: null,
      micGain,
      makeupGain,
      limiter,
      outDest,
      displaySource: null,
      fileSlots: null,
      activeSlot: 0,
      fileVolumeGain: null,
      micStream: null,
      centerRKeep,
      centerLToR,
      centerAnalyserR,
      centerAnalyserL,
      monitorAir,
      monitorPanner,
      secondarySource: null,
      secondaryGain: null,
      secondaryStream: null,
      reverbInput,
      reverbConvolver,
      reverbWet,
    };
    return outGraphRef.current;
  }, [store]);

  // Detection of a SILENT right channel (the iPhone built-in mic arrives as 2ch with
  // R=zeros; a genuine mono mic is also effectively R-silent). Starts CENTRED (R := L)
  // and flips to the mic's own R as soon as R carries signal (a real stereo mic's noise
  // floor is far above the threshold), so a mono capture is never sent left-only.
  // Re-runs on every mic (re)connect.
  const detectMonoCentering = useCallback((g: NonNullable<typeof outGraphRef.current>) => {
    if (monoDetectTimerRef.current != null) {
      window.clearInterval(monoDetectTimerRef.current);
      monoDetectTimerRef.current = null;
    }
    const anR = g.centerAnalyserR;
    const anL = g.centerAnalyserL;
    const buf = new Float32Array(anR.fftSize);
    const peak = (an: AnalyserNode) => {
      an.getFloatTimeDomainData(buf);
      let p = 0;
      for (let i = 0; i < buf.length; i++) {
        const a = Math.abs(buf[i]);
        if (a > p) p = a;
      }
      return p;
    };
    const setCentred = (centre: boolean, tau: number) => {
      const now = sharedAudioContext.currentTime;
      g.centerRKeep.gain.setTargetAtTime(centre ? 0 : 1, now, tau);
      g.centerLToR.gain.setTargetAtTime(centre ? 1 : 0, now, tau);
    };
    // Start CENTRED (R := L) on every (re)connect. Sending L on both sides never changes
    // the level, whereas the old "start stereo, then decide" sent a mono capture — or a
    // stereo mic that turned mono with voice processing on (WebKit) — LEFT-ONLY for the
    // whole ~1.2 s detection: a mono receiver heard ≈ −6 dB right after every
    // suppression toggle. Flip to the mic's own R the MOMENT R shows signal (a real
    // stereo mic has a noise floor on R orders of magnitude above 1e-6), so a genuine
    // stereo mic is only centred for a few tens of ms.
    setCentred(true, 0.02);
    let silentRTicks = 0;
    monoDetectTimerRef.current = window.setInterval(() => {
      const r = peak(anR);
      const l = peak(anL);
      if (r >= 1e-6) {
        // Real stereo: keep its own R.
        window.clearInterval(monoDetectTimerRef.current!);
        monoDetectTimerRef.current = null;
        setCentred(false, 0.08);
        return;
      }
      // Track muted/disabled (L and R exactly zero): no information — stay centred and
      // keep watching (a real stereo mic re-acquired while muted flips once unmuted).
      if (l < 1e-6) {
        silentRTicks = 0;
        return;
      }
      // Live L with an exactly-zero R for ~1.2 s → confirmed mono/phantom-R: stay
      // centred and stop watching.
      if (++silentRTicks >= 24) {
        window.clearInterval(monoDetectTimerRef.current!);
        monoDetectTimerRef.current = null;
      }
    }, 50);
  }, []);

  // Set the makeup gain from the current voice-processing / jam state: boost only when
  // suppression is OFF and not jamming (see MIC_MAKEUP_NO_SUPPRESSION). Ramped so a
  // mid-call suppression toggle doesn't jump.
  const applyMicMakeup = useCallback(() => {
    const g = outGraphRef.current;
    if (!g) return;
    const st = store.getState();
    // iOS ONLY: the quiet raw mic is a WebKit/iPhone thing. On desktop/Android the
    // boost drove every voice into the limiter (heavy audible compression for everyone).
    const boost =
      isIOS && !st.voiceProcessingEnabled && !st.jamMode ? MIC_MAKEUP_NO_SUPPRESSION : 1;
    g.makeupGain.gain.setTargetAtTime(boost, sharedAudioContext.currentTime, 0.05);
  }, [store]);

  // (Re)route the raw mic into the outgoing graph. Idempotent for a given
  // stream; re-runs when the mic is re-acquired (track died / device change).
  const connectMicToGraph = useCallback(
    (stream: MediaStream) => {
      const g = ensureOutGraph();
      if (g.micStream === stream && g.micSource) return;
      // Android: Chromium sets communication mode only when the FIRST mic stream opens
      // with no other mic open (audio_manager_android.cc: has_input_streams). A normal
      // re-acquisition (suppression toggle, device switch) opens the new mic BEFORE the
      // old one is stopped → the mode can't change → the output made for this call stays
      // right. But if the previous mic had already DIED, the new one starts a fresh mode
      // decision → re-create the context's output for it.
      const prevTrack = g.micStream?.getAudioTracks()[0];
      if (
        androidCtxVoice &&
        ctxVoiceDone &&
        ((prevTrack && prevTrack.readyState === "ended") || ctxVoiceWithoutMic)
      ) {
        ctxVoiceWithoutMic = false;
        setCtxSinkNone();
      }
      g.micSource?.disconnect();
      g.micSource = sharedAudioContext.createMediaStreamSource(stream);
      g.micSource.connect(g.micGain);
      // The mic monitor edge lives on micGain (a permanent node), not on
      // micSource — so it survives this re-acquisition and needs no re-wiring here.
      g.micStream = stream;
      // A mic that dies mid-call (Bluetooth headset gone, USB unplugged, iOS interruption)
      // used to send silence until a mode switch / reconnect / refresh — nothing listened
      // for it. Re-acquire right away.
      stream.getAudioTracks()[0]?.addEventListener(
        "ended",
        () => {
          if (outGraphRef.current?.micStream === stream) onMicEndedRef.current();
        },
        { once: true },
      );
      // Re-detect on every (re)connect — including toggling noise suppression, which
      // re-opens the mic. Detection starts centred and flips to stereo as soon as the
      // mic's R carries signal (see detectMonoCentering), so no case sends left-only.
      detectMonoCentering(g);
      // Match the makeup gain to the current suppression state (this re-runs on a
      // suppression toggle, which re-acquires the mic).
      applyMicMakeup();
      // Android: a new mic can switch the phone into/out of call mode — re-open the call
      // output so the hardware volume buttons keep controlling what you hear.
      scheduleReopenCallOutput();
      diagMicTrack = stream.getAudioTracks()[0] ?? null;
      const ms = diagMicTrack?.getSettings();
      diagEvent(`mic ec=${ms?.echoCancellation} ch=${ms?.channelCount}`);
      diagSend("mic");
    },
    [ensureOutGraph, detectMonoCentering, applyMicMakeup],
  );

  // --- Device selection (set in the lobby or via the in-call settings) ---
  const micDeviceId = useRoomStore((s) => s.micDeviceId);
  const speakerDeviceId = useRoomStore((s) => s.speakerDeviceId);
  const voiceProcessingEnabled = useRoomStore((s) => s.voiceProcessingEnabled);
  const jamMode = useRoomStore((s) => s.jamMode);
  const speakersMuted = useRoomStore((s) => s.speakersMuted);
  const networkMonitor = useRoomStore((s) => s.networkMonitor);
  const secondaryEnabled = useRoomStore((s) => s.secondaryEnabled);
  const secondaryDeviceId = useRoomStore((s) => s.secondaryDeviceId);
  const secondaryMonitor = useRoomStore((s) => s.secondaryMonitor);
  const micMonitor = useRoomStore((s) => s.micMonitor);
  const shareMonitor = useRoomStore((s) => s.shareMonitor);
  const fileStreamNameLocal = useRoomStore((s) => s.fileStreamName);
  const isSharingAudioLocal = useRoomStore((s) => s.isSharingAudio);

  // Tell the room when WE start/stop streaming audio (a file/URL/TV/series or a
  // system-audio share), so others keep our track centred (never spatialised)
  // while music is playing through it — music shouldn't follow our 3D seat.
  useEffect(() => {
    socketRef.current?.emit("set-streaming", {
      streaming: fileStreamNameLocal != null || isSharingAudioLocal,
    });
  }, [fileStreamNameLocal, isSharingAudioLocal]);

  // All incoming audio plays through the shared context, so the speaker pick
  // is one setSinkId there — it covers every peer, current and future.
  useEffect(() => {
    // Android manages the context's sink itself ("none" → real output after the mic;
    // see androidCtxVoice) and phones don't offer output-device choice anyway.
    if (!isAndroid) applySpeakerToContext(sharedAudioContext, speakerDeviceId);
    // Android/iOS: the call plays through callOutEl, not the context destination.
    (callOutEl as unknown as { setSinkId?: (id: string) => Promise<void> } | null)
      ?.setSinkId?.(speakerDeviceId || "")
      .catch(() => {});
  }, [speakerDeviceId]);

  // Route the whole mix through the low-latency media output when jam is on (the
  // ~19 ms WASAPI win), or the plain context destination otherwise. Re-applied when
  // jam toggles or the speaker changes.
  useEffect(() => {
    routeMasterOutput(jamMode, speakerDeviceId);
  }, [jamMode, speakerDeviceId]);

  // "Silenciar altavoces": drive the master mute from the flag. masterMute (the sole
  // node before the output device) at 0 silences ALL local playback — peers, reverb
  // tail, shared tab, played file/URL/TV, mic/secondary monitors — while the mic keeps
  // transmitting. In jam the peer mix plays through jamOutEl (bypasses masterMute), so
  // mute that element too for parity. Runs after routeMasterOutput so jamOutEl exists;
  // ramped so it never clicks. See the anti-acople note on masterMute.
  useEffect(() => {
    masterMute.gain.setTargetAtTime(
      speakersMuted ? 0 : 1,
      sharedAudioContext.currentTime,
      GAIN_RAMP,
    );
    if (jamOutEl) jamOutEl.muted = speakersMuted;
  }, [speakersMuted, jamMode]);

  // "Volumen de la llamada": scale everything the call plays locally (see masterVolume).
  const outputVolume = useRoomStore((s) => s.outputVolume);
  // TEMP diagnostics: per remote peer, how fast Chrome is PULLING its audio
  // (totalSamplesReceived/s — 48000 is normal; a rate far off = played too fast/slow =
  // pitch shift), plus NetEQ concealment/acceleration and buffer. Phones only.
  useEffect(() => {
    if (!isPhone) return;
    const prev = new Map<
      string,
      {
        t: number;
        tsr: number;
        cs: number;
        ins: number;
        rem: number;
        jbd: number;
        jbe: number;
        lost: number;
      }
    >();
    diagStatsProvider = async () => {
      const reports: RTCStatsReport[] = [];
      for (const pc of p2pConnectionsRef.current.values()) {
        try {
          reports.push(await pc.getStats());
        } catch {
          /* closed */
        }
      }
      const rt = recvTransportRef.current;
      if (rt) {
        try {
          reports.push(await rt.getStats());
        } catch {
          /* closed */
        }
      }
      const names = useRoomStore.getState().peers;
      const byTrack = new Map<string, string>();
      for (const [key, pa] of peerAudiosRef.current) {
        const tr = (pa.audioEl.srcObject as MediaStream | null)?.getAudioTracks()[0];
        if (tr) byTrack.set(tr.id, (names.get(key)?.displayName ?? key).slice(0, 14));
      }
      const now = performance.now();
      const out: string[] = [];
      for (const rep of reports) {
        rep.forEach((st: Record<string, unknown>) => {
          if (st.type !== "inbound-rtp" || st.kind !== "audio") return;
          const n = (k: string) => Number(st[k] ?? 0);
          const cur = {
            t: now,
            tsr: n("totalSamplesReceived"),
            cs: n("concealedSamples"),
            ins: n("insertedSamplesForDeceleration"),
            rem: n("removedSamplesForAcceleration"),
            jbd: n("jitterBufferDelay"),
            jbe: n("jitterBufferEmittedCount"),
            lost: n("packetsLost"),
          };
          const id = String(st.id);
          const p = prev.get(id);
          prev.set(id, cur);
          if (!p) return;
          const dt = (cur.t - p.t) / 1000;
          const dS = cur.tsr - p.tsr;
          if (dt <= 0) return;
          const who =
            byTrack.get(String(st.trackIdentifier)) ?? String(st.trackIdentifier).slice(0, 6);
          const jb = cur.jbe > p.jbe ? ((cur.jbd - p.jbd) / (cur.jbe - p.jbe)) * 1000 : 0;
          out.push(
            `${who}:sps${Math.round(dS / dt)} c${dS > 0 ? (((cur.cs - p.cs) / dS) * 100).toFixed(1) : "-"}% ` +
              `+${cur.ins - p.ins}/-${cur.rem - p.rem} jb${Math.round(jb)} l${cur.lost - p.lost}`,
          );
        });
      }
      return out;
    };
    return () => {
      diagStatsProvider = null;
    };
  }, []);

  useEffect(() => {
    applyOutputVolume(outputVolume);
    const el = netMonitorRef.current?.monitorEl;
    if (el) el.volume = outputVolume;
  }, [outputVolume]);

  // Jam PEER mesh over WebTransport: hear the others at 2.5 ms Opus over QUIC instead
  // of mediasoup's 10 ms path. When it's up we mute masterBus so the mediasoup peer
  // audio doesn't play the same voices twice. Fail-safe: if the relay/mic/APIs aren't
  // there, the mesh stays off and mediasoup peer audio plays as usual.
  const applyJamMesh = useCallback(async () => {
    const stopMesh = () => {
      if (wtMeshRef.current) {
        wtMeshRef.current.teardown();
        wtMeshRef.current = null;
      }
      masterBus.gain.value = 1; // mediasoup peer audio audible again
    };
    // Parked (see JAM_WT_MESH): the mesh crackled for everyone → jam plays peers through
    // the clean mediasoup/NetEQ path instead. Always keep the mesh off + masterBus live.
    if (!JAM_WT_MESH) return stopMesh();
    if (!store.getState().jamMode || !wtMeshSupported()) return stopMesh();
    if (wtMeshRef.current) return; // already meshing
    const micTrack = localStreamRef.current?.getAudioTracks()[0];
    const room = store.getState().roomName;
    if (!micTrack || !room) return stopMesh();
    const probe = await fetchWtProbeInfo();
    const jamUrl = probe.jamUrl;
    if (!probe.enabled || !jamUrl) return stopMesh();
    // Follow the mic's real channel count so a STEREO input stays stereo in jam
    // (mono mics → 1, no change). Fixes "jam collapses everything to mono".
    const micChannels = micTrack.getSettings().channelCount === 2 ? 2 : 1;
    const handle = await setupWtMesh(
      micTrack,
      jamUrl,
      probe.certHash?.value ?? null,
      room,
      store.getState().speakerDeviceId,
      micChannels,
      store.getState().localPeerId ?? "",
      // Per-peer volume, but a peer the store doesn't know (e.g. a NATIVE jam client
      // that's on the WT mesh but not in socket signaling) defaults to AUDIBLE at unity
      // instead of effectiveGain's 0 — otherwise browser peers would silence it. Deafen
      // still wins.
      (peerId: string) => {
        const st = store.getState();
        if (st.isDeafened) return 0;
        const peer = st.peers.get(peerId);
        return peer ? peer.volume : 1;
      },
      jamBoundsRef.current,
      sharedAudioContext,
    );
    if (handle) {
      wtMeshRef.current = handle;
      masterBus.gain.value = 0; // silence the mediasoup peer mix — the mesh plays it
    } else {
      masterBus.gain.value = 1;
    }
  }, [store]);

  useEffect(() => {
    void applyJamMesh();
    // Keep the mesh peers on the chosen speaker.
    if (wtMeshRef.current) wtMeshRef.current.setDevice(speakerDeviceId);
  }, [jamMode, speakerDeviceId, applyJamMesh]);

  // "Buffer de jitter" slider (jamBufferMinMs, ms): the ONE knob for jam latency. It sets
  // the NetEQ jitterBufferTarget for everyone you hear — lower = less latency but more
  // crackle risk, higher = more stable. Applied LIVE to every active receiver (SFU
  // consumers + P2P) so sliding it is heard immediately, no reconnect. The self-return
  // monitor auto-stays tighter (≤8 ms) but follows the slider down.
  const jamBufferMinMs = useRoomStore((s) => s.jamBufferMinMs);
  const jamBufferMaxMs = useRoomStore((s) => s.jamBufferMaxMs);
  useEffect(() => {
    jamBoundsRef.current.minMs = jamBufferMinMs;
    jamBoundsRef.current.maxMs = jamBufferMaxMs;
    // Re-tune EVERY live receiver to the current mode's target, so both sliding the
    // buffer AND toggling jam are heard immediately (no reconnect). jam → the slider;
    // normal → the standard 50 ms. Works on P2P and SFU alike (jam is P2P now for ≤5).
    const peerMs = jamMode ? jamBufferMinMs : JITTER_BUFFER_HINT * 1000;
    const applyTo = (rcv: RTCRtpReceiver | undefined | null, targetMs: number) => {
      if (!rcv) return;
      setReceiverJitterTarget(rcv, targetMs);
      const t = rcv.track as unknown as Record<string, number> | undefined;
      if (t && "playoutDelayHint" in t) t.playoutDelayHint = targetMs / 1000;
    };
    for (const pa of peerAudiosRef.current.values()) applyTo(pa.consumer?.rtpReceiver, peerMs);
    for (const pc of p2pConnectionsRef.current.values()) {
      for (const r of pc.getReceivers()) {
        if (r.track?.kind === "audio") applyTo(r, peerMs);
      }
    }
    // Self-return monitor: in JAM it is the Jamulus timing reference, so it MUST ride the
    // SAME buffer as the peers (peerMs) — you play until your own return lines up in tempo
    // with the others you hear, and that only equals "aligned at the server for everyone"
    // if your return traversed the identical down-path+buffer+output (the common term
    // cancels). A tighter return would make you play early for everyone. Outside jam the
    // monitor is just a "hear yourself" diagnostic, so it can stay tight (≤8 ms).
    const monMs = jamMode ? peerMs : MONITOR_JITTER_HINT * 1000;
    applyTo(netMonitorRef.current?.consumer?.rtpReceiver, monMs);
  }, [jamBufferMinMs, jamBufferMaxMs, jamMode]);

  // "Who is talking" detector — drives the visual speaking indicator on each card.
  // A passive analyser per peer (created in createAudioPipeline) + one on your own
  // mic; ~10 Hz RMS with a short HOLD so the ring doesn't flicker between syllables.
  // VISUAL ONLY: writes isSpeaking to the store (guarded to no-op when unchanged),
  // never announces anything, so it can't disturb a screen reader (dual-a11y rule).
  useEffect(() => {
    const SPEAK_ON = 0.018; // RMS threshold (time-domain, [-1,1]) to count as talking
    const HOLD_MS = 300; // stay "talking" this long after the level last crossed ON
    const buf = new Float32Array(1024);
    const lastAbove = new Map<string, number>();
    const shown = new Map<string, boolean>(); // last value pushed to the store
    let localAnalyser: AnalyserNode | null = null;
    let localShown = false;

    const rms = (an: AnalyserNode): number => {
      an.getFloatTimeDomainData(buf);
      let s = 0;
      for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      return Math.sqrt(s / buf.length);
    };

    const id = window.setInterval(() => {
      const now = performance.now();
      const st = store.getState();

      const seen = new Set<string>();
      for (const [peerId, pa] of peerAudiosRef.current) {
        seen.add(peerId);
        if (!pa.analyser) continue;
        if (rms(pa.analyser) > SPEAK_ON) lastAbove.set(peerId, now);
        const speaking = now - (lastAbove.get(peerId) ?? -1e9) < HOLD_MS;
        if (shown.get(peerId) !== speaking) {
          shown.set(peerId, speaking);
          st.setPeerSpeaking(peerId, speaking);
        }
      }
      for (const peerId of [...shown.keys()])
        if (!seen.has(peerId)) {
          shown.delete(peerId);
          lastAbove.delete(peerId);
        }

      // You. Lazily tap your mic gain once the outgoing graph exists.
      if (!localAnalyser && outGraphRef.current?.micGain) {
        localAnalyser = sharedAudioContext.createAnalyser();
        localAnalyser.fftSize = 1024;
        outGraphRef.current.micGain.connect(localAnalyser);
      }
      let localSpeaking = false;
      if (localAnalyser && st.hasMic && !st.isMuted) {
        if (rms(localAnalyser) > SPEAK_ON) lastAbove.set("__local", now);
        localSpeaking = now - (lastAbove.get("__local") ?? -1e9) < HOLD_MS;
      }
      if (localShown !== localSpeaking) {
        localShown = localSpeaking;
        st.setLocalSpeaking(localSpeaking);
      }
    }, 100);

    return () => {
      window.clearInterval(id);
      try {
        localAnalyser?.disconnect();
      } catch {
        /* already gone */
      }
    };
  }, [store]);

  // Shared metronome: start/stop + BPM changes drive the local, server-clock-locked
  // click. Reads clockSyncRef/metronomeRef (created on join); the click self-corrects as
  // clock-sync refines its offset, so starting slightly before it converges is fine.
  const metronomeRunning = useRoomStore((s) => s.metronomeRunning);
  const metronomeBpm = useRoomStore((s) => s.metronomeBpm);
  useEffect(() => {
    const metro = metronomeRef.current;
    const clk = clockSyncRef.current;
    if (!metro || !clk) return;
    if (metronomeRunning) {
      void sharedAudioContext.resume().catch(() => {});
      metro.start(metronomeBpm, metronomeAnchorRef.current, clk);
    } else {
      metro.stop();
    }
  }, [metronomeRunning, metronomeBpm]);

  // ADAPTIVE UPLINK BITRATE. The room bitrate is a fixed ceiling; on a weak uplink
  // (phone on the move) sending it anyway saturates the upload and everyone loses you
  // while you still hear them. Every 2 s read the receiver's RTCP reports for our audio
  // senders (P2P + SFU producer): on loss > 5 % or RTT > 800 ms step the cap down (x0.6,
  // floor 24 kbps); after 10 s clean (loss < 1 %, RTT < 400 ms) step back up (x1.3) to
  // the room bitrate. Local only — the room setting is untouched.
  useEffect(() => {
    if (!ADAPTIVE_BITRATE) return;
    let goodStreak = 0;
    let lastApplied = 0;
    const senders = (): RTCRtpSender[] => {
      const out: RTCRtpSender[] = [];
      for (const pc of p2pConnectionsRef.current.values()) {
        if (pc.connectionState !== "connected") continue;
        const s = pc.getSenders().find((x) => x.track?.kind === "audio");
        if (s) out.push(s);
      }
      const prod = producerRef.current;
      if (modeRef.current === "sfu" && prod && !prod.closed && !prod.paused && prod.rtpSender)
        out.push(prod.rtpSender);
      return out;
    };
    const id = window.setInterval(() => {
      void (async () => {
        const list = senders();
        const room = roomBitrateRef.current;
        if (adaptiveCapRef.current > room) adaptiveCapRef.current = room;
        if (list.length === 0) return;
        let loss = 0;
        let rtt = 0;
        let seen = false;
        for (const s of list) {
          try {
            const stats = await s.getStats();
            stats.forEach((r) => {
              if (r.type !== "remote-inbound-rtp") return;
              seen = true;
              if (typeof r.fractionLost === "number") loss = Math.max(loss, r.fractionLost);
              if (typeof r.roundTripTime === "number") rtt = Math.max(rtt, r.roundTripTime);
            });
          } catch {
            /* sender closed meanwhile */
          }
        }
        if (!seen) return;
        const cur = adaptiveCapRef.current;
        let next = cur;
        if (loss > 0.05 || rtt > 0.8) {
          goodStreak = 0;
          next = Math.max(24, Math.floor(cur * 0.6));
        } else if (loss < 0.01 && rtt < 0.4) {
          if (++goodStreak >= 5 && cur < room) {
            goodStreak = 0;
            next = Math.min(room, Math.ceil(cur * 1.3));
          }
        } else {
          goodStreak = 0;
        }
        adaptiveCapRef.current = next;
        if (next !== lastApplied) {
          lastApplied = next;
          if (next !== cur)
            console.info(
              `[bitrate] adapt ${cur}→${next} kbps (loss=${loss.toFixed(3)} rtt=${rtt.toFixed(3)})`,
            );
          for (const s of list) void setSenderMaxBitrate(s, next);
        }
      })();
    }, 2000);
    return () => window.clearInterval(id);
  }, []);

  // MEASURED receive latency (objective, from getStats): the NetEQ jitterBufferDelay per
  // incoming audio stream, windowed over the last second, averaged across peers. This is
  // the part of mouth-to-ear latency that differs between jam and normal — so comparing
  // this number in jam vs normal is the objective A/B (no ear needed). Exposed on
  // window.__rxLatencyMs and surfaced in the settings readout.
  const rxPrevRef = useRef(new WeakMap<RTCRtpReceiver, { delay: number; count: number }>());
  // Outgoing audio bitrate (kbps) per sender, from outbound-rtp bytesSent deltas —
  // diagnostic for "some join at low quality until a bitrate cycle fixes it".
  const txPrevRef = useRef(new WeakMap<RTCRtpSender, { bytes: number; ts: number }>());
  useEffect(() => {
    const id = window.setInterval(async () => {
      const receivers: RTCRtpReceiver[] = [];
      for (const pa of peerAudiosRef.current.values()) {
        if (pa.consumer?.rtpReceiver) receivers.push(pa.consumer.rtpReceiver);
      }
      for (const pc of p2pConnectionsRef.current.values()) {
        for (const r of pc.getReceivers()) if (r.track?.kind === "audio") receivers.push(r);
      }
      let sum = 0;
      let n = 0;
      for (const r of receivers) {
        try {
          const stats = await r.getStats();
          stats.forEach((s: Record<string, unknown>) => {
            if (
              s.type === "inbound-rtp" &&
              s.kind === "audio" &&
              typeof s.jitterBufferDelay === "number" &&
              typeof s.jitterBufferEmittedCount === "number"
            ) {
              const delay = s.jitterBufferDelay as number;
              const count = s.jitterBufferEmittedCount as number;
              const prev = rxPrevRef.current.get(r);
              if (prev && count > prev.count) {
                sum += ((delay - prev.delay) / (count - prev.count)) * 1000;
                n++;
              }
              rxPrevRef.current.set(r, { delay, count });
            }
          });
        } catch {
          /* receiver gone */
        }
      }
      (window as unknown as { __rxLatencyMs: number | null }).__rxLatencyMs =
        n > 0 ? +(sum / n).toFixed(0) : null;

      // Self-return buffer, measured SEPARATELY from the peers (the monitor consumer is not
      // in peerAudiosRef). This is the Jamulus-model check: in jam it MUST equal the peer
      // buffer above, else the down-path+buffer+output no longer cancels and aligning your
      // return to the peers puts you off for everyone. Exposed on __selfReturnMs.
      let selfMs: number | null = null;
      const selfRcv = netMonitorRef.current?.consumer?.rtpReceiver;
      if (selfRcv) {
        try {
          const stats = await selfRcv.getStats();
          stats.forEach((s: Record<string, unknown>) => {
            if (
              s.type === "inbound-rtp" &&
              s.kind === "audio" &&
              typeof s.jitterBufferDelay === "number" &&
              typeof s.jitterBufferEmittedCount === "number"
            ) {
              const delay = s.jitterBufferDelay as number;
              const count = s.jitterBufferEmittedCount as number;
              const prev = rxPrevRef.current.get(selfRcv);
              if (prev && count > prev.count) {
                selfMs = +(((delay - prev.delay) / (count - prev.count)) * 1000).toFixed(0);
              }
              rxPrevRef.current.set(selfRcv, { delay, count });
            }
          });
        } catch {
          /* monitor receiver gone */
        }
      }
      (window as unknown as { __selfReturnMs: number | null }).__selfReturnMs = selfMs;

      // SEND path (the user's actual complaint: their voice reaching a peer). In P2P the
      // remote-inbound-rtp roundTripTime is the DIRECT RTT to each peer — i.e. exactly
      // the path jam now uses (vs the old SFU detour via the Pi). Exposed on __txRttMs.
      let rttSum = 0;
      let rttN = 0;
      const senders: RTCRtpSender[] = [];
      for (const pc of p2pConnectionsRef.current.values()) {
        for (const s of pc.getSenders()) if (s.track?.kind === "audio") senders.push(s);
      }
      // SFU: the producer's sender too, so the diagnostic covers both transports.
      const prodSender = (producerRef.current as unknown as { rtpSender?: RTCRtpSender } | null)
        ?.rtpSender;
      if (prodSender) senders.push(prodSender);
      const kbpsList: number[] = [];
      for (const snd of senders) {
        try {
          const stats = await snd.getStats();
          stats.forEach((s: Record<string, unknown>) => {
            if (s.type === "remote-inbound-rtp" && typeof s.roundTripTime === "number") {
              rttSum += (s.roundTripTime as number) * 1000;
              rttN++;
            }
            // Outgoing bitrate: bytesSent delta over the timestamp delta.
            if (
              s.type === "outbound-rtp" &&
              s.kind === "audio" &&
              typeof s.bytesSent === "number"
            ) {
              const bytes = s.bytesSent as number;
              const ts = s.timestamp as number;
              const prev = txPrevRef.current.get(snd);
              if (prev && ts > prev.ts) {
                const kbps = ((bytes - prev.bytes) * 8) / (ts - prev.ts); // bytes*8/ms = kbps
                if (kbps >= 0 && kbps < 1000) kbpsList.push(kbps);
              }
              txPrevRef.current.set(snd, { bytes, ts });
            }
          });
        } catch {
          /* sender gone */
        }
      }
      (window as unknown as { __txRttMs: number | null }).__txRttMs =
        rttN > 0 ? +(rttSum / rttN).toFixed(0) : null;
      // Report the MIN across senders (the worst/struggling connection — that's the
      // one that "joins low"), plus we keep it simple with one number.
      (window as unknown as { __txKbps: number | null }).__txKbps =
        kbpsList.length > 0 ? +Math.min(...kbpsList).toFixed(0) : null;
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  const netMonitorDeviceId = useRoomStore((s) => s.netMonitorDeviceId);

  // Mid-call mic setting change: re-acquire the mic with the selected device
  // and voice-processing preference, then reroute it into the outgoing graph.
  // Senders/producers never see the swap because they always carry outDest's
  // track. Before a call (no local stream), join() picks the settings up.
  // Jam ("modo ensayo") forces capture UNPROCESSED (echo cancel / noise suppress
  // / AGC off) for full-band instrument tone with no processing latency — so the
  // effective processing is voiceProcessing AND NOT jam.
  // Send-path bypass for jam: send the RAW mic track directly instead of the
  // processed outDest track, dropping the outgoing Web Audio graph latency — the
  // soft limiter's ~6 ms lookahead plus the MediaStreamDestination→source buffer.
  // Live via replaceTrack (no renegotiation), so it toggles seamlessly.
  //
  // Trade-offs, all fine for jamming: no send-side limiter (an interface's line
  // level won't clip anyway), and shared/secondary audio (which mix into outDest)
  // aren't sent while raw — you're playing, not sharing. Mute still works: it
  // disables the raw mic track upstream either way. Contained to jam (opt-in), so
  // normal calls are untouched.
  const applyJamSendPath = useCallback(async () => {
    const jam = store.getState().jamMode;
    const raw = localStreamRef.current?.getAudioTracks()[0] ?? null;
    const processed = outGraphRef.current?.outDest.stream.getAudioTracks()[0] ?? null;
    const track = JAM_RAW_SEND && jam && raw ? raw : processed;
    if (!track) return;
    if (modeRef.current === "sfu") {
      const producer = producerRef.current;
      if (producer && producer.track !== track) {
        try {
          await producer.replaceTrack({ track });
        } catch (err) {
          console.error("[jam] SFU replaceTrack failed:", err);
        }
      }
    } else {
      for (const pc of p2pConnectionsRef.current.values()) {
        const sender = pc.getSenders().find((s) => s.track?.kind === "audio");
        if (sender && sender.track !== track) {
          try {
            await sender.replaceTrack(track);
          } catch (err) {
            console.error("[jam] P2P replaceTrack failed:", err);
          }
        }
      }
    }
  }, [store]);

  const effectiveProcessing = voiceProcessingEnabled && !jamMode;
  const prevMicSettingsRef = useRef({ micDeviceId, effectiveProcessing, jamMode });
  useEffect(() => {
    const previous = prevMicSettingsRef.current;
    if (
      previous.micDeviceId === micDeviceId &&
      previous.effectiveProcessing === effectiveProcessing &&
      previous.jamMode === jamMode
    )
      return;
    prevMicSettingsRef.current = { micDeviceId, effectiveProcessing, jamMode };
    if (!localStreamRef.current) return;
    let cancelled = false;
    void (async () => {
      // ANDROID: close the old capture BEFORE opening the new one. Chromium only puts
      // the phone in MODE_IN_COMMUNICATION when a processed (AEC) input opens while NO
      // other input is open (AudioManagerAndroid::MakeAudioInputStream,
      // `has_input_streams`). Opening the new one first (suppression OFF → ON mid-call,
      // or leaving jam) left the processed capture outside communication mode — on
      // Samsung that captures SILENCE: the others stopped hearing her until she left and
      // re-entered with suppression already on (Maga, 2026-10-04). Costs a short gap in
      // the outgoing audio while switching; desktop/iOS keep the seamless order.
      const stopFirst = isAndroid;
      if (stopFirst) {
        localStreamRef.current?.getTracks().forEach((t) => t.stop());
        // Margin for the browser to release the old input (asynchronous) first.
        await new Promise((r) => setTimeout(r, 200));
      }
      let stream: MediaStream;
      try {
        // jam = lowLatency capture (smallest input buffer).
        stream = await getMicrophoneStream(micDeviceId, effectiveProcessing, jamMode);
      } catch (err) {
        console.error("[mic] device switch failed:", err);
        if (!stopFirst || cancelled) return;
        // The old capture is already closed: don't leave the user without a mic —
        // go back to the previous settings.
        try {
          stream = await getMicrophoneStream(
            previous.micDeviceId,
            previous.effectiveProcessing,
            previous.jamMode,
          );
        } catch (err2) {
          console.error("[mic] restoring the previous mic failed:", err2);
          return;
        }
      }
      if (cancelled) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      // Carry an active mute onto the fresh track before it can leak audio.
      if (store.getState().isMuted) stream.getAudioTracks().forEach((t) => (t.enabled = false));
      const old = localStreamRef.current;
      localStreamRef.current = stream;
      connectMicToGraph(stream);
      // Remember the picked device's REAL label from the live track (the dropdown label
      // can be empty when permission hasn't unlocked names yet). Only when the acquired
      // device IS the requested one (same id) — never overwrite the choice with a
      // fallback default. Lets the next session re-find it by name if its id rotates.
      const liveTrack = stream.getAudioTracks()[0];
      const liveId = liveTrack?.getSettings().deviceId ?? "";
      const liveLabel = liveTrack?.label ?? "";
      if (liveId && liveLabel && liveId === store.getState().micDeviceId) {
        store.getState().setMicDeviceId(liveId, liveLabel);
      }
      // Jam sends the raw mic directly, so a device change must re-point the
      // producer/senders at the new raw track (a no-op when jam is off).
      void applyJamSendPath();
      old?.getTracks().forEach((t) => t.stop());
    })();
    return () => {
      cancelled = true;
    };
  }, [micDeviceId, effectiveProcessing, jamMode, connectMicToGraph, applyJamSendPath, store]);

  // Jam mode ("modo ensayo") toggled: re-apply the jitter-buffer target to the
  // tracks we're already receiving (0 for jam = lowest latency; the normal floor
  // otherwise) so it takes effect live, and give the honest guidance. The
  // unprocessed-capture half is handled by the mic effect above (effectiveProcessing).
  // Mark our OUTGOING audio as high network priority while jamming, so the OS/
  // network stack sets DSCP/QoS on those packets — many networks then queue them
  // ahead of bulk traffic, shaving jitter/latency on a busy link. Applied to the
  // SFU producer's sender and every P2P audio sender; re-applied on rebuild.
  const applyJamSenderPriority = useCallback(async () => {
    const priority: RTCPriorityType = store.getState().jamMode ? "high" : "medium";
    const setPrio = async (sender: RTCRtpSender | null | undefined) => {
      if (!sender) return;
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
        for (const enc of params.encodings) enc.networkPriority = priority;
        await sender.setParameters(params);
      } catch {
        /* not renegotiated yet / unsupported — best-effort */
      }
    };
    if (modeRef.current === "sfu") {
      await setPrio(producerRef.current?.rtpSender);
    } else {
      for (const pc of p2pConnectionsRef.current.values()) {
        await setPrio(pc.getSenders().find((s) => s.track?.kind === "audio"));
      }
    }
  }, [store]);

  const prevJamRef = useRef(jamMode);
  useEffect(() => {
    const hint = jamMode ? 0 : JITTER_BUFFER_HINT;
    for (const pa of peerAudiosRef.current.values()) {
      const track = (pa.audioEl.srcObject as MediaStream | null)?.getAudioTracks()[0];
      if (track && "playoutDelayHint" in track) {
        (track as unknown as Record<string, number>).playoutDelayHint = hint;
      }
    }
    void applyJamSenderPriority();
    void applyJamSendPath();
    // Only speak on an actual toggle, not on initial mount.
    if (prevJamRef.current === jamMode) return;
    prevJamRef.current = jamMode;
    if (jamMode) {
      // In SFU the media detours through the server, so latency won't drop — warn.
      store
        .getState()
        .announce(modeRef.current === "sfu" ? announce_jam_on_sfu() : announce_jam_on());
    } else {
      store.getState().announce(announce_jam_off());
    }
  }, [jamMode, applyJamSenderPriority, applyJamSendPath, store]);

  // Track previously-applied secondary settings so a monitor-only change can
  // skip the getUserMedia round-trip (mirrors prevMicSettingsRef pattern).
  const prevSecondaryRef = useRef({ enabled: secondaryEnabled, deviceId: secondaryDeviceId });

  // Acquire/release the secondary input device and wire it into outDest.
  // Re-runs whenever secondaryEnabled, secondaryDeviceId, or secondaryMonitor
  // changes. Uses a cancellation flag to avoid stale getUserMedia races.
  const applySecondaryDevice = useCallback(async () => {
    const g = ensureOutGraph();
    const state = store.getState();
    const enabled = state.secondaryEnabled;
    const deviceId = state.secondaryDeviceId;
    const monitor = state.secondaryMonitor;

    // Tear down any existing secondary path before rebuilding.
    if (g.secondarySource) {
      g.secondarySource.disconnect();
      g.secondarySource = null;
    }
    if (g.secondaryGain) {
      g.secondaryGain.disconnect();
      g.secondaryGain = null;
    }
    if (g.secondaryStream) {
      g.secondaryStream.getTracks().forEach((t) => t.stop());
      g.secondaryStream = null;
    }

    if (!enabled || !deviceId) return;

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: { exact: deviceId },
          channelCount: 2,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
    } catch (err) {
      console.error("[secondary] getUserMedia failed:", err);
      return;
    }

    // Re-check after the async boundary — effect may have been superseded.
    // We return the cancellation check to the caller via a captured flag.
    // (The caller sets it; we read it via the closure created in the effect.)
    return { stream, monitor };
  }, [ensureOutGraph, store]);

  // Live effect: acquire/release the secondary device whenever its settings change.
  useEffect(() => {
    const state = store.getState();
    const enabled = state.secondaryEnabled;
    const deviceId = state.secondaryDeviceId;
    const monitor = state.secondaryMonitor;
    const prev = prevSecondaryRef.current;
    const g = outGraphRef.current;

    // Monitor-only change: enabled and deviceId are unchanged, and the source
    // node is already live — just connect/disconnect the destination edge
    // without re-acquiring the device (avoids an audible gap on monitor toggle).
    if (enabled === prev.enabled && deviceId === prev.deviceId && g?.secondaryGain) {
      if (monitor) {
        // Guard against double-connect: disconnect first (no-op if not connected),
        // then reconnect — Web Audio silently allows duplicate connects but it
        // stacks, so a disconnect/reconnect cycle keeps exactly one connection.
        // Tapped at secondaryGain (post-gain) so the monitor matches what's sent.
        try {
          g.secondaryGain.disconnect(masterMute);
        } catch {
          /* not connected */
        }
        g.secondaryGain.connect(masterMute);
      } else {
        try {
          g.secondaryGain.disconnect(masterMute);
        } catch {
          /* already disconnected */
        }
      }
      return;
    }

    // Enabled or deviceId changed — full acquire/release path.
    prevSecondaryRef.current = { enabled, deviceId };
    let cancelled = false;
    void (async () => {
      const result = await applySecondaryDevice();
      if (cancelled || !result) return;

      const { stream, monitor: mon } = result;
      const graph = outGraphRef.current;
      if (!graph) {
        // Graph was torn down (leave) between the async call and here.
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      const ctx = sharedAudioContext;
      const secondarySource = ctx.createMediaStreamSource(stream);
      const secondaryGain = ctx.createGain();
      // Start at your current "mic level" so the secondary placa matches it from
      // the first sample; setMicGain keeps the two in lockstep afterward.
      secondaryGain.gain.value = store.getState().micGain;
      secondarySource.connect(secondaryGain);
      secondaryGain.connect(graph.outDest);
      // Monitor tapped at secondaryGain (post-gain) so it matches what's sent.
      if (mon) secondaryGain.connect(masterMute);

      graph.secondarySource = secondarySource;
      graph.secondaryGain = secondaryGain;
      graph.secondaryStream = stream;
    })();
    return () => {
      cancelled = true;
    };
  }, [secondaryEnabled, secondaryDeviceId, secondaryMonitor, applySecondaryDevice, store]);

  // Toggle the local primary-mic monitor live: connect/disconnect the
  // micGain → destination edge so you hear yourself through your speakers AT THE
  // SAME volume people receive (post-gain) — lowering "your mic level" lowers the
  // monitor too. For-you only (never reaches the room). micGain is permanent, so
  // a single disconnect-then-connect keeps exactly one edge.
  // Wire the self-monitor for the current settings. With spatial audio ON it
  // goes through YOUR seat (air filter → HRTF panner), so you hear yourself from
  // where the room hears you — and hear your own position move as you drag the
  // Ctrl+Alt+U sliders. With it off, it's the plain dry tap as before.
  //
  // IMPORTANT: micGain also feeds the limiter → outDest (what the room hears),
  // so only ever disconnect the SPECIFIC monitor edges here. A bare
  // micGain.disconnect() would cut your outgoing audio.
  const applyMicMonitor = useCallback(() => {
    const g = outGraphRef.current;
    if (!g) return;
    try {
      g.micGain.disconnect(masterMute);
    } catch {
      /* not connected */
    }
    try {
      g.micGain.disconnect(g.monitorAir);
    } catch {
      /* not connected */
    }
    try {
      g.micGain.disconnect(g.reverbInput);
    } catch {
      /* not connected */
    }
    g.monitorAir.disconnect();
    g.monitorPanner.disconnect();

    const state = store.getState();
    // Network monitoring (your own return via the server) replaces the local
    // monitor — otherwise you'd hear yourself twice (locally at 0 ms AND the
    // network return). So the local monitor stands down while it's on.
    if (!state.micMonitor || state.networkMonitor) return;

    if (state.spatialAudio) {
      // Your own seat: your configured spot, or the even-spread spot — matching
      // exactly what the room hears of you (auto-all forces the spread).
      const myName = state.displayName ?? "";
      const seat = state.spatialAutoAll
        ? spatialAutoSeatOf()(myName)
        : (state.spatialPositions[myName] ?? spatialAutoSeatOf()(myName));
      const { x, y, z } = seatToPoint(seat);
      g.monitorPanner.positionX.value = x;
      g.monitorPanner.positionY.value = y;
      g.monitorPanner.positionZ.value = z;
      g.micGain.connect(g.monitorAir);
      g.monitorAir.connect(g.monitorPanner);
      g.monitorPanner.connect(masterMute);
    } else {
      g.micGain.connect(masterMute);
    }
    // Wet send: hear your OWN monitored voice in the room's ambience too (only
    // while monitoring, so you don't hear a reverb tail without the dry tap).
    g.micGain.connect(g.reverbInput);
  }, [store, spatialAutoSeatOf]);

  useEffect(() => {
    applyMicMonitor();
  }, [micMonitor, applyMicMonitor]);

  // Network monitoring ("a lo Jamulus"): hear your OWN signal returned via the
  // server (consume your own producer) so you can play to the shared timing —
  // you anticipate your own return instead of your local sound. SFU-only (P2P has
  // no producer and never returns your audio). Re-established whenever the
  // producer is (re)built, since consuming needs the current producer id.
  // Route the network-monitor return to its own output device (a second card /
  // headphones), or back to the primary output when the picker is "". Live: called
  // both when the monitor is (re)built and when the user changes the device.
  const routeNetMonitorOutput = useCallback((deviceId: string) => {
    // In JAM the return is the Jamulus reference: it must sit in the SAME mix, on the SAME
    // output, as the peers (masterBus) so you hear one coherent server mix and calibrate
    // against it. A separate card would give the return a different output latency and
    // break the "aligned in my ear ⇒ aligned at the server" cancellation. So force the
    // masterBus in jam regardless of the picker (the picker still applies outside jam).
    if (useRoomStore.getState().jamMode) deviceId = "";
    // WebTransport 2.5 ms monitor: re-point its <audio> sink.
    if (netMonitorWtRef.current) {
      netMonitorWtRef.current.handle.setDevice(deviceId);
      return;
    }
    // Generator-playout monitor: just re-point its <audio> element's sink.
    if (netMonitorGenRef.current) {
      netMonitorGenRef.current.gen.setDevice(deviceId);
      return;
    }
    const nm = netMonitorRef.current;
    if (!nm) return;
    // Drop any previous dedicated output.
    if (nm.monitorEl) {
      try {
        nm.monitorEl.pause();
        nm.monitorEl.srcObject = null;
      } catch {
        /* gone */
      }
      nm.monitorEl = undefined;
    }
    try {
      nm.gainNode.disconnect(); // clears whatever it fed (dest or primary)
    } catch {
      /* not connected */
    }
    nm.monitorDest = undefined;
    if (deviceId && canSelectElementSink()) {
      // gain → MediaStreamDestination → <audio> pinned to the chosen card.
      const dest = sharedAudioContext.createMediaStreamDestination();
      nm.gainNode.connect(dest);
      const el = new Audio();
      el.srcObject = dest.stream;
      // Its own element (not the context destination), so the call volume is applied
      // here directly. Chrome/Edge only (setSinkId), where element volume is honoured.
      el.volume = useRoomStore.getState().outputVolume;
      (el as unknown as { setSinkId: (id: string) => Promise<void> })
        .setSinkId(deviceId)
        .catch(() => {
          /* stale/unplugged device — the element then plays on default */
        });
      el.play().catch(() => {});
      nm.monitorDest = dest;
      nm.monitorEl = el;
    } else {
      // Default: back to the primary output via the master bus (so the monitor
      // rides the same low-latency media sink as the peers in jam).
      nm.gainNode.connect(masterBus);
    }
  }, []);

  const applyNetworkMonitor = useCallback(async () => {
    const tearDown = () => {
      const nm = netMonitorRef.current;
      if (nm) {
        if (nm.monitorEl) {
          try {
            nm.monitorEl.pause();
            nm.monitorEl.srcObject = null;
          } catch {
            /* gone */
          }
        }
        destroyAudioPipeline(nm);
        netMonitorRef.current = null;
      }
      const g = netMonitorGenRef.current;
      if (g) {
        g.gen.teardown();
        try {
          g.consumer.close();
        } catch {
          /* gone */
        }
        netMonitorGenRef.current = null;
      }
      const w = netMonitorWtRef.current;
      if (w) {
        w.handle.teardown();
        netMonitorWtRef.current = null;
      }
    };
    const on = store.getState().networkMonitor;
    if (!on) return tearDown();

    // Needs the server in the loop and our own producer to consume back.
    const producer = producerRef.current;
    const device = deviceRef.current;
    const recvTransport = recvTransportRef.current;
    if (modeRef.current !== "sfu" || !producer || !device || !recvTransport) {
      tearDown();
      return;
    }
    // Already monitoring THIS producer — nothing to do.
    if (
      netMonitorRef.current?.producerId === producer.id ||
      netMonitorGenRef.current?.producerId === producer.id ||
      netMonitorWtRef.current?.producerId === producer.id
    )
      return;
    tearDown();

    // Lowest-latency return (jam + Chrome/Edge + relay up): 2.5 ms Opus frames over
    // WebTransport, echoed by the relay — bypasses WebRTC's audio path entirely for
    // the timing reference. Falls through to the mediasoup self-consume if the relay
    // is off or anything fails.
    if (JAM_WT_MESH && store.getState().jamMode && wtMonitorSupported()) {
      const micTrack = localStreamRef.current?.getAudioTracks()[0];
      if (micTrack) {
        const info = await fetchWtProbeInfo();
        if (info.enabled && info.url) {
          const handle = await setupWtMonitor(
            micTrack,
            info.url,
            info.certHash?.value ?? null,
            store.getState().netMonitorDeviceId,
            micTrack.getSettings().channelCount === 2 ? 2 : 1,
            jamBoundsRef.current,
          );
          if (handle) {
            netMonitorWtRef.current = { handle, producerId: producer.id };
            return;
          }
        }
      }
    }

    try {
      const res = await emit<ConsumeResult>("consume", {
        producerId: producer.id,
        rtpCapabilities: device.recvRtpCapabilities,
      });
      const consumer = await recvTransport.consume({
        id: res.consumerId,
        producerId: res.producerId,
        kind: res.kind as "audio",
        rtpParameters: res.rtpParameters as Parameters<
          typeof recvTransport.consume
        >[0]["rtpParameters"],
      });
      // Buffer on the return. In JAM this is the Jamulus timing reference and MUST match
      // the PEER buffer (jamBufferMinMs) so it traverses the identical path — see the live
      // buffer effect for why. Outside jam it's just a self-echo diagnostic → stays tight.
      const jamOn = useRoomStore.getState().jamMode;
      const monMs = jamOn
        ? jamBoundsRef.current.minMs
        : Math.min(jamBoundsRef.current.minMs, MONITOR_JITTER_HINT * 1000);
      if ("playoutDelayHint" in consumer.track) {
        (consumer.track as unknown as Record<string, number>).playoutDelayHint = monMs / 1000;
      }
      setReceiverJitterTarget(consumer.rtpReceiver, monMs);

      // Lowest-latency monitor (jam + Chrome/Edge + flagged recv): decode the tapped
      // frames ourselves and play them through a MediaStreamTrackGenerator → <audio>
      // (WebRTC's ~23ms output) instead of the AudioContext graph (~42ms) — the
      // biggest browser-side win, no ASIO. Falls through to the graph path if
      // unsupported/fails (createEncodedStreams is once-per-receiver, so it's this OR
      // the graph+bypass, never both).
      const rcv = consumer.rtpReceiver;
      if (
        useRoomStore.getState().jamMode &&
        recvInsertableRef.current &&
        rcv &&
        generatorMonitorSupported(rcv)
      ) {
        const channels =
          (consumer.rtpParameters.codecs?.[0] as { channels?: number } | undefined)?.channels ?? 1;
        const gen = setupGeneratorMonitor(
          rcv,
          store.getState().netMonitorDeviceId,
          channels,
          1,
          jamBoundsRef.current,
        );
        if (gen) {
          netMonitorGenRef.current = { gen, consumer, producerId: producer.id };
          return;
        }
      }

      const pipeline = createAudioPipeline(consumer.track); // gain → destination
      pipeline.gainNode.gain.value = 1;
      // Jam: bypass NetEQ on your OWN return too — this is the timing reference you
      // play against, so its latency matters most.
      const jamBypass = await tapConsumer(
        consumer,
        pipeline.gainNode,
        recvInsertableRef.current,
        useRoomStore.getState().jamMode,
      );
      netMonitorRef.current = { ...pipeline, consumer, producerId: producer.id, jamBypass };
      // Send the return out the user's chosen card (or the primary if unset).
      routeNetMonitorOutput(store.getState().netMonitorDeviceId);
    } catch (err) {
      console.error("[net-monitor] self-consume failed:", err);
    }
  }, [emit, store, routeNetMonitorOutput]);

  // Live re-route of the network-monitor return to its own card when the picker
  // changes (no-op unless the monitor is currently up).
  useEffect(() => {
    routeNetMonitorOutput(netMonitorDeviceId);
  }, [netMonitorDeviceId, routeNetMonitorOutput]);

  const prevNetMonRef = useRef(networkMonitor);
  // Did network-monitor auto-force the SFU (so it should release it on off)? Kept
  // separate from a MANUAL force-SFU (Ctrl+Alt+S) or jam, which we must not undo.
  const netMonitorForcedSfuRef = useRef(false);
  useEffect(() => {
    void applyNetworkMonitor();
    applyMicMonitor(); // local monitor stands down (or returns) to avoid doubling
    if (prevNetMonRef.current === networkMonitor) return;
    prevNetMonRef.current = networkMonitor;
    if (networkMonitor) {
      if (modeRef.current !== "sfu" && !store.getState().forceSfu) {
        // Network monitoring needs the server in the loop (your signal has to
        // return via it). Auto-force SFU for the room instead of just warning:
        // the switch-to-SFU then produces, and the post-produce hook wires the
        // self-return automatically.
        void emit("set-force-sfu", { force: true })
          .then(() => store.getState().setForceSfu(true))
          .catch((err) => console.error("[net-monitor] auto force-SFU failed:", err));
        netMonitorForcedSfuRef.current = true;
        store.getState().announce(announce_net_monitor_forcing_sfu());
      } else {
        store.getState().announce(announce_net_monitor_on());
      }
    } else {
      // Release the SFU pin we set — but ONLY if WE set it (never undo a manual
      // Ctrl+Alt+S or jam). The server re-evaluates the mode, so if nothing else
      // needs the SFU (≤5 peers, no jam/recording/caster) the room returns to P2P,
      // exactly as it was before network monitoring was turned on.
      if (netMonitorForcedSfuRef.current) {
        netMonitorForcedSfuRef.current = false;
        void emit("set-force-sfu", { force: false })
          .then(() => store.getState().setForceSfu(false))
          .catch((err) => console.error("[net-monitor] release force-SFU failed:", err));
      }
      store.getState().announce(announce_net_monitor_off());
    }
  }, [networkMonitor, applyNetworkMonitor, applyMicMonitor, emit, store]);

  // Toggle the shared-audio monitor live: also play the shared tab/system audio
  // out the app's selected playback device (it follows the speaker pick via the
  // context sinkId), in addition to sending it to peers. Off by default; may
  // echo if the shared tab already plays on that same device.
  useEffect(() => {
    const g = outGraphRef.current;
    if (!g?.displaySource) return;
    try {
      g.displaySource.disconnect(masterMute);
    } catch {
      /* not connected */
    }
    if (shareMonitor) g.displaySource.connect(masterMute);
  }, [shareMonitor]);

  // --- P2P: create a peer connection ---
  // Acquire the mic on the user's SAVED device, robust to a deviceId that ROTATED across
  // sessions (Firefox regenerates ids every session; Chrome sometimes does too). The old
  // code passed the raw stored id with `ideal`, so a rotated id silently fell back to the
  // OS DEFAULT device — "elegí un micro, salí y volví, y me puso el Quadcast" (Pablo). Now:
  //   1. resolve the saved (id,label) to a CURRENTLY-present id via labels (resolveSavedDevice);
  //   2. acquire it (ideal — never hang on a truly-missing device);
  //   3. once permission is granted (labels now available), if we landed on the WRONG device
  //      (ideal fell back), re-acquire the intended one by exact id;
  //   4. remember the actual device's id+label — but ONLY when it's the intended device, so a
  //      fallback to the default never overwrites the user's saved choice.
  // A plain "Predeterminado" selection (no id, no label) skips all of this. The re-acquire
  // (step 3) is skipped on iOS, which exposes a single input anyway and dislikes a second
  // getUserMedia mid-session.
  const getSelectedMicStream = useCallback(
    async (lowLatency: boolean): Promise<MediaStream> => {
      const st = useRoomStore.getState();
      const processing = st.voiceProcessingEnabled && !st.jamMode;
      const savedId = st.micDeviceId;
      const savedLabel = st.micDeviceLabel;

      const enumerateMics = async (): Promise<MediaDeviceInfo[]> => {
        try {
          return (await navigator.mediaDevices.enumerateDevices()).filter(
            (d) => d.kind === "audioinput" && d.deviceId,
          );
        } catch {
          return [];
        }
      };

      // 1) Resolve to a present id when we can (labels may already be available if the
      //    browser persists mic permission — the common Chrome case).
      let targetId = savedId;
      if (savedId || savedLabel) {
        const r = resolveSavedDevice(savedId, savedLabel, await enumerateMics());
        if (r.value) targetId = r.value;
      }

      // 2) Acquire (ideal, so a genuinely-missing device just falls back instead of failing).
      let stream = await getMicrophoneStream(targetId, processing, lowLatency, false);

      // Nothing specific requested → default is correct; don't resolve or remember.
      if (!savedId && !savedLabel) return stream;

      // 3) Permission is granted now → labels are available. If we didn't land on the
      //    intended device, re-acquire it by exact id (skip on iOS).
      const mics = await enumerateMics();
      const r = resolveSavedDevice(savedId, savedLabel, mics);
      const got = stream.getAudioTracks()[0]?.getSettings().deviceId ?? "";
      if (!isIOS && r.value && r.value !== got) {
        if (isAndroid) {
          // Android: close the old mic FIRST. Opening a second input while one is open
          // keeps Chrome out of MODE_IN_COMMUNICATION and Samsung then captures silence.
          stream.getTracks().forEach((t) => t.stop());
          try {
            stream = await getMicrophoneStream(r.value, processing, lowLatency, true);
          } catch {
            stream = await getMicrophoneStream(targetId, processing, lowLatency, false);
          }
        } else {
          try {
            const better = await getMicrophoneStream(r.value, processing, lowLatency, true);
            stream.getTracks().forEach((t) => t.stop());
            stream = better;
          } catch {
            /* the intended device is busy/gone — keep what we have */
          }
        }
      }

      // 4) Remember the actual device — but only if it's the intended one, so a fallback
      //    to the default can never overwrite the saved choice (that was the bug).
      const finalTrack = stream.getAudioTracks()[0];
      const finalId = finalTrack?.getSettings().deviceId ?? "";
      const finalLabel = finalTrack?.label ?? "";
      const onIntended =
        (!!r.value && finalId === r.value) ||
        (!!savedLabel && !!finalLabel && finalLabel === savedLabel);
      if (onIntended && finalId && finalLabel) {
        store.getState().setMicDeviceId(finalId, finalLabel);
      }
      return stream;
    },
    [store],
  );

  const ensureLocalStream = useCallback(async () => {
    // Mic-less session: never acquire (or re-acquire) a microphone. Callers
    // build/produce from outDest's silent track instead, guarding the null.
    if (noMicRef.current) return null;

    const existing = localStreamRef.current;
    const track = existing?.getAudioTracks()[0];
    if (track && track.readyState === "live") return existing!;

    // Re-acquire mic on the user's selected device (robust to id rotation — see above).
    // Shared: concurrent callers (several legs rebuilding at once) wait on ONE
    // getUserMedia instead of piling up parallel captures.
    if (micAcquireRef.current) return micAcquireRef.current;
    const acquiring = (async () => {
      const before = localStreamRef.current;
      // Bounded: a getUserMedia that never settles must not block every later retry.
      const gum = getSelectedMicStream(useRoomStore.getState().jamMode);
      let timer = 0;
      const stream = await Promise.race([
        gum,
        new Promise<never>((_, rej) => {
          timer = window.setTimeout(
            () => rej(new Error("mic-acquire-timeout")),
            MIC_ACQUIRE_TIMEOUT_MS,
          );
        }),
      ]).catch((err) => {
        // If it resolves after we gave up, release it.
        gum.then((late) => late.getTracks().forEach((t) => t.stop())).catch(() => {});
        throw err;
      });
      window.clearTimeout(timer);
      // The user switched device / processing meanwhile (that effect installs its own
      // stream): keep theirs, drop ours.
      const current = localStreamRef.current;
      if (current !== before && current?.getAudioTracks()[0]?.readyState === "live") {
        stream.getTracks().forEach((t) => t.stop());
        return current;
      }
      if (store.getState().isMuted) stream.getAudioTracks().forEach((t) => (t.enabled = false));
      localStreamRef.current = stream;
      connectMicToGraph(stream);
      if (before && before !== stream) before.getTracks().forEach((t) => t.stop());
      return stream;
    })().finally(() => {
      micAcquireRef.current = null;
    });
    micAcquireRef.current = acquiring;
    return acquiring;
  }, [connectMicToGraph, getSelectedMicStream, store]);

  // Same, but it can NEVER block or abort building the media paths: a mic that can't be
  // re-acquired (taken by a phone call / another app, permission revoked, getUserMedia
  // hanging) used to throw — or hang — before the RTCPeerConnection / SFU transports were
  // created, so the RECEIVE side was never built and those peers stayed silent for us until
  // a refresh (a hang even wedged every later mode transition). Now we just send outDest's
  // (silent) track; if the mic acquisition completes later, ensureLocalStream still wires it.
  const ensureLocalStreamSafe = useCallback(async (): Promise<MediaStream | null> => {
    try {
      return await Promise.race([
        ensureLocalStream(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), MIC_ACQUIRE_TIMEOUT_MS)),
      ]);
    } catch (err) {
      console.warn("[mic] re-acquire failed — building media without the mic:", err);
      return null;
    }
  }, [ensureLocalStream]);
  useEffect(() => {
    // (track.stop() — hang-up, device switch — never fires "ended"; only a real loss does.)
    onMicEndedRef.current = () => {
      if (!socketRef.current) return;
      console.warn("[mic] track ended mid-call — re-acquiring");
      void ensureLocalStreamSafe();
    };
  }, [ensureLocalStreamSafe]);

  const createP2pConnection = useCallback(
    async (peerId: string, isOfferer: boolean, answerGen?: number) => {
      const socket = socketRef.current;
      if (!socket) return;

      // If we already have a connection to this peer (a re-offer, or a mode
      // switch re-establishing the mesh), tear it down first so the peer map
      // never ends up pointing at a stale/duplicate RTCPeerConnection — ICE
      // candidates are routed by peer id, and a dead PC in the map silently
      // sinks them so ICE never completes.
      const stale = p2pConnectionsRef.current.get(peerId);
      if (stale) {
        stale.close();
        p2pConnectionsRef.current.delete(peerId);
      }
      // Clear any pending grace timer for this peer — a leftover one would fire against
      // the PC we're replacing and block the mesh-completeness/stuck branches meanwhile.
      // (The attempt counter is NOT cleared here: it caps retries within a session and is
      // reset on a healthy connection or when the peer leaves.)
      const staleTimer = p2pGraceTimersRef.current.get(peerId);
      if (staleTimer != null) {
        window.clearTimeout(staleTimer);
        p2pGraceTimersRef.current.delete(peerId);
      }

      // Never wait for the mic here: the sender always sends outDest's track, so building
      // the connection (and above all RECEIVING) must not depend on getUserMedia — it used
      // to wait up to 12 s per leg inside the serialized chain (longer than the 8 s
      // stuck-leg watchdog). A (re)acquired mic is wired into outDest when it arrives.
      void ensureLocalStreamSafe();
      if (leftPeersRef.current.has(peerId)) return null;

      const pc = new RTCPeerConnection({
        iceServers: getIceServers(),
      });

      // Send the processed outgoing track (mic gain + limiter, + shared audio),
      // not the raw mic.
      const g = ensureOutGraph();
      const voiceSender = pc.addTrack(g.outDest.stream.getAudioTracks()[0], g.outDest.stream);
      // Apply the current room bitrate to this new P2P sender's encoder.
      void setSenderMaxBitrate(
        voiceSender,
        Math.min(roomBitrateRef.current, adaptiveCapRef.current),
      );
      // Re-assert jam high network priority on this new sender.
      void applyJamSenderPriority();
      void applyJamSendPath();

      // ICE candidates → relay via server
      pc.onicecandidate = (e) => {
        if (e.candidate) {
          socket.emit("p2p-signal", {
            targetPeerId: peerId,
            type: "ice-candidate",
            payload: { ...e.candidate.toJSON(), gen: pcGenRef.current.get(pc) },
          });
        }
      };

      // Remote track → audio pipeline
      pc.ontrack = (e) => {
        // A replaced connection must never swap out the live one's pipeline.
        if (p2pConnectionsRef.current.get(peerId) !== pc) return;
        const remoteTrack = e.track;
        const jam = useRoomStore.getState().jamMode;
        const jamMs = jamBoundsRef.current.minMs; // live from the "Buffer de jitter" slider
        if ("playoutDelayHint" in remoteTrack) {
          (remoteTrack as unknown as Record<string, number>).playoutDelayHint = jam
            ? jamMs / 1000
            : JITTER_BUFFER_HINT;
        }
        setReceiverJitterTarget(e.receiver, jam ? jamMs : JITTER_BUFFER_HINT * 1000);
        const pipeline = createAudioPipeline(remoteTrack);
        // Destroy any previous pipeline for this peer BEFORE replacing it (a re-offer /
        // rebuild fires ontrack again). Without this the old MediaStreamSource→gain→bus
        // stays wired: if its track is still live it DOUBLES the audio, if it's dead the
        // new one can end up silent, and either way the old nodes leak. The SFU path
        // already does this; the P2P path didn't — a source of "connected but muted".
        const prevPipeline = peerAudiosRef.current.get(peerId);
        if (prevPipeline) destroyAudioPipeline(prevPipeline);
        // Respect deafen / per-peer volume on a (re)built P2P pipeline too —
        // otherwise an SFU→P2P switch resets everyone to full volume and a
        // deafened listener starts hearing audio again.
        pipeline.gainNode.gain.value = effectiveGain(peerId);
        peerAudiosRef.current.set(peerId, pipeline);
        refreshSpatial();
      };

      // Connection-state handler: (1) on "connected", re-apply the room bitrate (the
      // encoder target set at addTrack doesn't reliably stick until the PC is live —
      // this is the automatic version of a manual bitrate cycle) and clear any pending
      // recovery for this peer; (2) on "failed"/"disconnected", schedule ICE recovery
      // so a dead media leg rebuilds itself instead of staying silent until a refresh
      // (the "Edu heard everyone but Franco" bug). Both `connectionstatechange` and
      // `iceconnectionstatechange` are watched — browsers differ in which fires first.
      const onP2pState = () => {
        const st = pc.connectionState;
        if (isHealthyState(st)) {
          const t = p2pGraceTimersRef.current.get(peerId);
          if (t != null) {
            window.clearTimeout(t);
            p2pGraceTimersRef.current.delete(peerId);
          }
          p2pRecoverAttemptsRef.current.set(peerId, 0);
          if (st === "connected") {
            const s = pc.getSenders().find((x) => x.track?.kind === "audio");
            void setSenderMaxBitrate(s, Math.min(roomBitrateRef.current, adaptiveCapRef.current));
            window.setTimeout(() => {
              // Closed/replaced meanwhile (e.g. a switch to SFU) → setParameters would throw.
              if (pc.connectionState === "closed" || p2pConnectionsRef.current.get(peerId) !== pc)
                return;
              void setSenderMaxBitrate(s, Math.min(roomBitrateRef.current, adaptiveCapRef.current));
            }, 1200);
          }
          return;
        }
        if (!isFailingState(st)) return; // "connecting"/"new" — nothing to do
        // Only the CURRENT pc for this peer may schedule recovery (a stale replaced pc
        // firing late must not stomp the fresh one). A grace timer already pending wins.
        if (p2pConnectionsRef.current.get(peerId) !== pc) return;
        if (p2pGraceTimersRef.current.has(peerId)) return;
        const delay = isTerminalState(st) ? 0 : P2P_ICE_GRACE_MS;
        const timer = window.setTimeout(() => {
          p2pGraceTimersRef.current.delete(peerId);
          const cur = p2pConnectionsRef.current.get(peerId);
          // Recover only if THIS pc is still the live one and still unhealthy.
          if (cur !== pc) return;
          if (isHealthyState(pc.connectionState)) return;
          recoverP2pPeerRef.current(peerId);
        }, delay);
        p2pGraceTimersRef.current.set(peerId, timer);
      };
      pc.addEventListener("connectionstatechange", onP2pState);
      pc.addEventListener("iceconnectionstatechange", onP2pState);

      p2pConnectionsRef.current.set(peerId, pc);
      p2pCreatedAtRef.current.set(peerId, Date.now()); // for the stuck-leg watchdog
      const gen = isOfferer ? ++genCounterRef.current : answerGen;
      if (gen !== undefined) pcGenRef.current.set(pc, gen);

      if (isOfferer) {
        // Create offer with stereo 128k low-latency Opus params.
        pc.createOffer()
          .then(async (offer) => {
            offer.sdp = forceOpusParams(offer.sdp!, 128, useRoomStore.getState().jamMode);
            await pc.setLocalDescription(offer);
            // Superseded while we were creating it → don't send a stale offer.
            if (p2pConnectionsRef.current.get(peerId) !== pc) return;
            socket.emit("p2p-signal", {
              targetPeerId: peerId,
              type: "offer",
              payload: { type: offer.type, sdp: offer.sdp, gen: pcGenRef.current.get(pc) },
            });
          })
          .catch((err) => console.error("[p2p] create offer failed:", err));
      }

      return pc;
    },
    [
      ensureLocalStreamSafe,
      ensureOutGraph,
      effectiveGain,
      refreshSpatial,
      applyJamSenderPriority,
      applyJamSendPath,
    ],
  );

  // Apply candidates that were queued for a peer while its connection had no
  // remote description yet. Call right after setRemoteDescription.
  const flushPendingCandidates = useCallback(async (peerId: string, pc: RTCPeerConnection) => {
    const pending = pendingCandidatesRef.current.get(peerId);
    pendingCandidatesRef.current.delete(peerId);
    if (!pending) return;
    // Apply only this connection's generation; keep candidates of a NEWER offer queued
    // for the connection it will create; drop older ones.
    const pcGen = pcGenRef.current.get(pc);
    const keep: RTCIceCandidateInit[] = [];
    const apply: RTCIceCandidateInit[] = [];
    for (const c of pending) {
      const g = (c as { gen?: number }).gen;
      if (g === undefined || pcGen === undefined || g === pcGen) apply.push(c);
      else if (g > pcGen) keep.push(c);
    }
    if (keep.length) pendingCandidatesRef.current.set(peerId, keep);
    for (const queued of apply) {
      const { gen: _g, ...candidate } = queued as RTCIceCandidateInit & { gen?: number };
      void _g;
      await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch((err) => {
        console.error("[p2p] queued addIceCandidate failed:", err);
      });
    }
  }, []);

  // --- P2P: tear down all connections ---
  const teardownP2p = useCallback(() => {
    for (const pc of p2pConnectionsRef.current.values()) {
      pc.close();
    }
    p2pConnectionsRef.current.clear();
    pendingCandidatesRef.current.clear();
    // Cancel any pending recovery timers so they can't fire against torn-down peers.
    for (const t of p2pGraceTimersRef.current.values()) window.clearTimeout(t);
    p2pGraceTimersRef.current.clear();
    p2pRecoverAttemptsRef.current.clear();
    cleanupAllPeerAudio();
  }, [cleanupAllPeerAudio]);

  // --- SFU: tear down mediasoup transports ---
  const teardownSfu = useCallback(() => {
    producerRef.current?.close();
    producerRef.current = null;
    // Close our video producer but KEEP cameraStreamRef alive (stopTracks:false) so
    // a reconnect / re-setup re-produces it via ensureVideoProducer. Drop everyone
    // else's incoming video (their consumers belong to the now-closed transport).
    videoProducerRef.current?.close();
    videoProducerRef.current = null;
    cleanupAllPeerVideo();
    sendTransportRef.current?.close();
    sendTransportRef.current = null;
    recvTransportRef.current?.close();
    recvTransportRef.current = null;
    pendingProducersRef.current = [];
    // Candidates queued here can only be trailing ones from a dead P2P epoch
    // (a new P2P session's candidates can't arrive before its offer) — drop
    // them so they never flush into a future session's connection.
    // (P2P candidates queued for an offer still waiting in the chain are NOT cleared
    // here — they belong to the P2P leg that offer is about to build.)
    // The network-monitor self-consumer belongs to the (now-closed) producer.
    if (netMonitorRef.current) {
      destroyAudioPipeline(netMonitorRef.current);
      netMonitorRef.current = null;
    }
    if (netMonitorGenRef.current) {
      netMonitorGenRef.current.gen.teardown();
      netMonitorGenRef.current = null;
    }
    if (netMonitorWtRef.current) {
      netMonitorWtRef.current.handle.teardown();
      netMonitorWtRef.current = null;
    }
    if (wtMeshRef.current) {
      wtMeshRef.current.teardown();
      wtMeshRef.current = null;
      masterBus.gain.value = 1;
    }
    // Reset SFU recovery state: the consumed-producer set and any pending transport
    // recovery timers belong to the transports we just closed.
    consumedProducerIdsRef.current.clear();
    consumingProducerIdsRef.current.clear();
    consumerOwnerRef.current.clear();
    for (const t of sfuGraceTimersRef.current.values()) window.clearTimeout(t);
    sfuGraceTimersRef.current.clear();
    sfuRecoverAttemptsRef.current.clear();
    cleanupAllPeerAudio();
  }, [cleanupAllPeerAudio, cleanupAllPeerVideo]);

  // --- SFU: consume a producer ---
  const consumeProducer = useCallback(
    async (peerId: string, producerId: string, source: string = "voice") => {
      const device = deviceRef.current;
      const recvTransport = recvTransportRef.current;
      if (!device || !recvTransport) {
        // SFU setup is still in flight — queue it for the end of setupSfu
        // (dropping it would permanently silence this producer for us).
        pendingProducersRef.current.push({ peerId, producerId, source });
        return;
      }
      // Already held, or a consume for it is already in flight → never double-consume.
      if (
        consumedProducerIdsRef.current.has(producerId) ||
        consumingProducerIdsRef.current.has(producerId)
      ) {
        return;
      }
      consumingProducerIdsRef.current.add(producerId);
      let res: ConsumeResult;
      let consumer: Consumer;
      try {
        res = await emit<ConsumeResult>("consume", {
          producerId,
          rtpCapabilities: device.recvRtpCapabilities,
        });
        consumer = await recvTransport.consume({
          id: res.consumerId,
          producerId: res.producerId,
          kind: res.kind as "audio" | "video",
          rtpParameters: res.rtpParameters as Parameters<
            typeof recvTransport.consume
          >[0]["rtpParameters"],
        });
      } finally {
        consumingProducerIdsRef.current.delete(producerId);
      }

      // Track that we now hold this producer, so the resync (get-producers) only
      // consumes what we're MISSING. The close handler only releases the producer if THIS
      // consumer is still its owner (a replacement must not un-mark it), and tells the
      // server to close its side (otherwise it keeps forwarding RTP to us).
      consumedProducerIdsRef.current.add(res.producerId);
      consumerOwnerRef.current.set(res.producerId, consumer);
      const closedConsumer = consumer;
      consumer.observer.on("close", () => {
        socketRef.current?.emit("close-consumer", { consumerId: closedConsumer.id });
        if (consumerOwnerRef.current.get(res.producerId) !== closedConsumer) return;
        consumerOwnerRef.current.delete(res.producerId);
        consumedProducerIdsRef.current.delete(res.producerId);
      });

      // VIDEO (opt-in camera): no audio graph — wrap the track in a MediaStream and
      // hand it to the store so the peer's <video> renders it. One video consumer
      // per peer; a re-consume (mode switch / reconnect) replaces the previous one.
      if (res.kind === "video") {
        const existingVideo = peerVideosRef.current.get(peerId);
        if (existingVideo) {
          try {
            existingVideo.consumer.close();
          } catch {
            /* already closed */
          }
        }
        const stream = new MediaStream([consumer.track]);
        peerVideosRef.current.set(peerId, { consumer, stream });
        store.getState().setPeerVideo(peerId, stream);
        return;
      }

      {
        const jam = useRoomStore.getState().jamMode;
        const jamMs = jamBoundsRef.current.minMs; // live from the "Buffer de jitter" slider
        if ("playoutDelayHint" in consumer.track) {
          (consumer.track as unknown as Record<string, number>).playoutDelayHint = jam
            ? jamMs / 1000
            : JITTER_BUFFER_HINT;
        }
        setReceiverJitterTarget(consumer.rtpReceiver, jam ? jamMs : JITTER_BUFFER_HINT * 1000);
      }

      const pipeline = createAudioPipeline(consumer.track);

      // Drop any previous pipeline for this peer first (a re-consume on a mode
      // switch, reconnect, or a live bitrate re-produce) so it never leaks or
      // doubles up.
      const existingPeerAudio = peerAudiosRef.current.get(peerId);
      if (existingPeerAudio) destroyAudioPipeline(existingPeerAudio);
      // On a flagged (jam) transport we MUST tap every consumer: voice peers get the
      // low-latency bypass; the music caster is passthrough (bypass=false) so NetEQ
      // plays it untouched — but it still MUST be tapped or it'd be silent.
      const jamBypass = await tapConsumer(
        consumer,
        pipeline.gainNode,
        recvInsertableRef.current,
        useRoomStore.getState().jamMode && source !== "music",
      );
      peerAudiosRef.current.set(peerId, { ...pipeline, consumer, jamBypass });
      refreshSpatial();

      // Flag a music-caster peer (e.g. Ecobox) so the UI shows it as a media
      // source. Stereo is preserved end-to-end by createAudioPipeline.
      if (source === "music") {
        store.getState().setPeerMusic(peerId, true);
      }

      // Start at the correct gain (respects per-peer volume and deafen).
      pipeline.gainNode.gain.value = effectiveGain(peerId);
    },
    [emit, store, effectiveGain, refreshSpatial],
  );

  // --- Media-path recovery (runs independently of the signaling socket) ------------
  // Recover a P2P leg whose ICE died (NAT rebinding / route flap) while the signaling
  // socket stayed up. The LOWER-id peer owns the (re)offer (the glare convention used at
  // join and switch-to-p2p); the higher-id side sends a "renegotiate" nudge so the lower
  // side re-offers. Rebuilding the whole PC (createP2pConnection already closes the stale
  // one and re-runs the tested offer/answer path) is a superset of a bare ICE restart and
  // reuses code we trust. Bounded + backed-off so a flapping link can't storm restarts.
  const recoverP2pPeer = useCallback(
    (peerId: string) => {
      if (modeRef.current !== "p2p") return; // switched to SFU meanwhile — not our job
      const socket = socketRef.current;
      const myId = socket?.id;
      if (!socket || !myId) return;
      if (leftPeersRef.current.has(peerId)) return;
      // Spaced out with a growing back-off, but NEVER abandoned: giving up after 40 tries
      // (≈2 min for the nudging side) left that leg silent until someone refreshed.
      const attempt = (p2pRecoverAttemptsRef.current.get(peerId) ?? 0) + 1;
      const lastAt = p2pLastRecoverAtRef.current.get(peerId) ?? 0;
      if (attempt > 1 && Date.now() - lastAt < recoveryBackoffMs(attempt - 1, 3000, 30000)) return;
      p2pRecoverAttemptsRef.current.set(peerId, attempt);
      p2pLastRecoverAtRef.current.set(peerId, Date.now());
      const action = p2pRecoveryAction(myId, peerId);
      console.warn(`[p2p] recovering leg to ${peerId} (attempt ${attempt}, ${action})`);
      probeSocketRef.current("p2p-failed");
      if (action === "nudge") {
        // Ask the offer owner (lower id) to re-offer. If the nudge is lost, the watchdog
        // re-triggers on the next tick.
        socket.emit("p2p-signal", { targetPeerId: peerId, type: "renegotiate", payload: {} });
        return;
      }
      // We own the offer → rebuild as offerer (fresh ICE), serialized behind any
      // in-flight transition so it never interleaves with a mode switch.
      void runTransition(async () => {
        if (modeRef.current !== "p2p") return;
        await createP2pConnection(peerId, true);
      }).catch((err) => console.error("[p2p] recovery rebuild failed:", err));
    },
    [runTransition, createP2pConnection],
  );
  useEffect(() => {
    recoverP2pPeerRef.current = recoverP2pPeer;
  }, [recoverP2pPeer]);

  // Recover an SFU transport whose ICE died. First try a cheap ICE restart (mediasoup
  // re-gathers; the transport's consumers/producers survive). If it keeps failing,
  // escalate to a full reconnect — socket.disconnect().connect() runs the tested rejoin
  // that rebuilds the whole SFU stack and re-consumes everyone. Bounded + backed off.
  const recoverSfuTransport = useCallback(
    (direction: "send" | "recv") => {
      if (modeRef.current !== "sfu") return;
      const transport = direction === "send" ? sendTransportRef.current : recvTransportRef.current;
      const socket = socketRef.current;
      if (!transport || transport.closed || !socket) return;
      // Socket down: restart-ice can't reach the server; the reconnect rebuilds everything.
      if (!socket.connected) return;
      probeSocketRef.current("sfu-failed");
      const attempt = (sfuRecoverAttemptsRef.current.get(direction) ?? 0) + 1;
      sfuRecoverAttemptsRef.current.set(direction, attempt);
      if (attempt > 2) {
        // Two ICE restarts didn't hold → rebuild the whole stack via a reconnect.
        console.warn(`[sfu] ${direction} transport unrecovered — forcing full reconnect`);
        sfuRecoverAttemptsRef.current.set(direction, 0);
        try {
          socket.disconnect().connect();
        } catch {
          /* torn down */
        }
        return;
      }
      console.warn(`[sfu] restarting ICE on ${direction} transport (attempt ${attempt})`);
      void (async () => {
        try {
          const res = await emit<{
            iceParameters: Parameters<typeof transport.restartIce>[0]["iceParameters"];
          }>("restart-ice", { direction });
          await transport.restartIce({ iceParameters: res.iceParameters });
          // Successful restart re-establishes the media; consumers survived, but resync
          // in case a producer was advertised while we were down.
          resyncProducersRef.current();
        } catch (err) {
          console.error(`[sfu] restart-ice (${direction}) failed:`, err);
          // Leave it to the watchdog to escalate on the next tick.
        }
      })();
    },
    [emit],
  );
  useEffect(() => {
    recoverSfuTransportRef.current = recoverSfuTransport;
  }, [recoverSfuTransport]);

  // Resync consumers: ask the server for every peer's current producers and consume the
  // ones we're MISSING (a missed new-producer, or a consume that raced a mode switch) so
  // we never stay silent for someone until a refresh — the listener side of "Edu heard
  // everyone but Franco". SFU-only (P2P media is direct). Idempotent + cheap.
  const resyncProducers = useCallback(() => {
    if (modeRef.current !== "sfu") return;
    const recv = recvTransportRef.current;
    if (!recv || recv.closed) return;
    void (async () => {
      try {
        const res = await emit<{
          producers: { peerId: string; producerId: string; source: string }[];
        }>("get-producers", {});
        const missing = missingProducerIds(res.producers, consumedProducerIdsRef.current);
        for (const producerId of missing) {
          const p = res.producers.find((x) => x.producerId === producerId);
          if (!p) continue;
          await consumeProducer(p.peerId, p.producerId, p.source).catch((err) =>
            console.error("[sfu] resync consume failed (skipped):", err),
          );
        }
      } catch (err) {
        // Socket dropped mid-resync: the reconnect resyncs again — not an error.
        if (!socketRef.current?.connected) return;
        console.error("[sfu] get-producers failed:", err);
      }
    })();
  }, [emit, consumeProducer]);
  useEffect(() => {
    resyncProducersRef.current = resyncProducers;
  }, [resyncProducers]);

  // Media watchdog — a safety net OVER the per-connection state-change events (some
  // browsers coalesce/miss a transition). Catches a connection stuck in "failed" that the
  // event handler didn't act on, and periodically resyncs SFU consumers (the only thing
  // that recovers a missed producer, which is unrelated to ICE events). Runs only while
  // joined; the event handlers remain the primary, prompter mechanism (incl. the grace
  // for "disconnected").
  const watchdogTickRef = useRef(0);
  useEffect(() => {
    forceRejoinRef.current = (why: string, minDelayMs = 1500) => {
      const sock = socketRef.current;
      if (!sock || forceRejoinTimerRef.current != null) return;
      const n = ++forcedRejoinsRef.current;
      const delay = Math.max(minDelayMs, n > 1 ? recoveryBackoffMs(n - 1, 3000, 60000) : 0);
      console.warn(`[ws] forcing a rejoin (${why}) in ${delay} ms (#${n})`);
      forceRejoinTimerRef.current = window.setTimeout(() => {
        forceRejoinTimerRef.current = null;
        if (socketRef.current !== sock) return; // left / replaced meanwhile
        try {
          sock.disconnect().connect();
        } catch {
          /* torn down */
        }
      }, delay);
    };
  }, []);

  const startMediaWatchdog = useCallback(() => {
    if (watchdogTimerRef.current != null) return;
    watchdogTimerRef.current = window.setInterval(() => {
      watchdogTickRef.current += 1;
      // Socket down: nothing can be signalled (socket.io would BUFFER these emits and
      // flush stale renegotiates on reconnect) and the reconnect rebuilds everything.
      if (!socketRef.current?.connected) return;
      // A rejoin / mode switch is rebuilding the media right now: don't "repair" legs
      // it's about to build (that raced it with duplicate offers).
      const busy = transitionsBusyRef.current > 0;
      if (modeRef.current === "p2p" && !busy) {
        const nowMs = Date.now();
        // (a) Recover a DEAD leg ("failed") OR a leg STUCK never reaching "connected".
        // The stuck case (present, not failed, never healthy past P2P_STUCK_MS) was the
        // invisible one: a lost offer/answer/candidate or a glare cross-wire leaves the PC
        // in "connecting"/"new" forever — Chrome won't flip it to "failed" if it never saw
        // a remote candidate — so nothing recovered it and that peer stayed silent until a
        // refresh. Now we rebuild it. Skip while a grace timer is already pending.
        for (const [peerId, pc] of p2pConnectionsRef.current) {
          if (p2pGraceTimersRef.current.has(peerId)) continue;
          const failed = pc.connectionState === "failed";
          const created = p2pCreatedAtRef.current.get(peerId) ?? nowMs;
          const stuck = !isHealthyState(pc.connectionState) && nowMs - created > P2P_STUCK_MS;
          if (failed || stuck) recoverP2pPeerRef.current(peerId);
        }
        // (b) MESH COMPLETENESS — recover a MISSING leg. If a mode-switch race ever left us
        // with no connection at all to a peer we should be meshed with, there's no "failed"
        // PC to catch above, so this is the only thing that heals it: the exact
        // "Edu no escucha a Franco" case. Every ~9 s, for each peer the room says is here,
        // if we hold no PC to them, (re)establish it (lower id offers, higher id nudges —
        // recoverP2pPeer picks). Casters (music, send-only) never mesh, so skip them.
        if (watchdogTickRef.current % 3 === 0) {
          const myId = socketRef.current?.id;
          if (myId) {
            for (const [peerId, ps] of store.getState().peers) {
              if (peerId === myId || ps.isMusic) continue;
              if (
                !p2pConnectionsRef.current.has(peerId) &&
                !p2pGraceTimersRef.current.has(peerId)
              ) {
                recoverP2pPeerRef.current(peerId);
              }
            }
          }
        }
      } else if (modeRef.current === "sfu") {
        // Safety net: SFU mode but no transports at all for 7 ticks (~21 s — longer than
        // any setup with its 20 s ack timeout) = a build that failed without recovery.
        const sock = socketRef.current;
        if (!sendTransportRef.current && !recvTransportRef.current && sock?.connected) {
          // While a transition is still running (a slow mobile link can take a while)
          // wait much longer before declaring it dead.
          if (++sfuMissingTicksRef.current >= (busy ? 40 : 7)) {
            sfuMissingTicksRef.current = 0;
            forceRejoinRef.current("sfu-without-transports", 0);
          }
        } else {
          sfuMissingTicksRef.current = 0;
        }
        for (const dir of ["send", "recv"] as const) {
          const t = dir === "send" ? sendTransportRef.current : recvTransportRef.current;
          if (
            t &&
            !t.closed &&
            t.connectionState === "failed" &&
            !sfuGraceTimersRef.current.has(dir)
          ) {
            recoverSfuTransportRef.current(dir);
          }
        }
        // Resync every ~5th tick (~15s): cheap, only consumes what's missing.
        if (watchdogTickRef.current % 5 === 0) resyncProducersRef.current();
      }
    }, MEDIA_WATCHDOG_MS);
  }, [store]);
  const stopMediaWatchdog = useCallback(() => {
    if (watchdogTimerRef.current != null) {
      window.clearInterval(watchdogTimerRef.current);
      watchdogTimerRef.current = null;
    }
  }, []);
  // Safety net: clear the watchdog interval on unmount even if leave() wasn't called.
  useEffect(() => stopMediaWatchdog, [stopMediaWatchdog]);

  // Produce our camera track on the SFU. Idempotent + self-guarding: no-op unless
  // the camera is on, we're on a live SFU send transport, and there's no live video
  // producer yet. Called from toggleCamera (if already SFU) and from setupSfuInner
  // (so a mode switch / reconnect re-produces the video, like the audio producer).
  const ensureVideoProducer = useCallback(async () => {
    const track = cameraStreamRef.current?.getVideoTracks()[0];
    if (!track || track.readyState === "ended") return;
    if (videoProducerRef.current && !videoProducerRef.current.closed) return;
    const sendTransport = sendTransportRef.current;
    if (modeRef.current !== "sfu" || !sendTransport || sendTransport.closed) return;
    try {
      const producer = await sendTransport.produce({
        track,
        // Cap the camera at a modest bitrate — the SFU fans this out to every peer,
        // and this runs on a Raspberry Pi. 640x480@24 is plenty for a face.
        encodings: [{ maxBitrate: 500_000 }],
        codecOptions: { videoGoogleStartBitrate: 300 },
        appData: { source: "camera" },
        // The camera track is app-owned and reused across SFU rebuilds (reconnect /
        // mode switch); mediasoup must NOT stop it when this producer closes — we
        // stop it ourselves only when the user turns the camera off.
        stopTracks: false,
      });
      videoProducerRef.current = producer;
    } catch (err) {
      console.error("[camera] produce failed:", err);
    }
  }, []);

  // --- SFU: set up transports and produce ---
  // Re-apply a local MUTE to a freshly built send path (new SFU producer after a mode
  // switch, or a new server peer after a reconnect). Before, the new producer ran
  // unpaused and — after a reconnect — the server's fresh peer said "unmuted", so the
  // others saw a muted user as live (and the SFU forwarded their silence). Mirrors mute().
  const reassertMuteState = useCallback(async () => {
    const st = store.getState();
    if (!st.isMuted) {
      // Unmuted while the socket was down: that producer-resume never reached the
      // server, which may still say "muted" (carried over from the old session). The
      // server only broadcasts a real change, so this is silent when already in sync.
      if (st.hasMic) await emit("set-mute-state", { muted: false }).catch(() => {});
      return;
    }
    const extra =
      (st.secondaryEnabled && !!outGraphRef.current?.secondarySource) ||
      st.isSharingAudio ||
      st.fileStreamName != null;
    if (extra) {
      await emit("set-mute-state", { muted: true }).catch(() => {});
      return;
    }
    if (modeRef.current === "sfu" && producerRef.current && !producerRef.current.closed) {
      producerRef.current.pause();
    }
    await emit("producer-pause", {}).catch(() => {});
  }, [emit, store]);

  const setupSfuInner = useCallback(
    async (rtpCapabilities: Record<string, unknown>) => {
      // Re-acquires the mic if its track died (e.g. iOS killed it during the
      // outage that preceded a reconnect) — producing from a dead source
      // would silently send silence for the rest of the session. Null in a
      // mic-less session; the produce below still uses outDest's silent track.
      const localStream = await ensureLocalStreamSafe();
      if (localStream) connectMicToGraph(localStream);

      // Load device if needed
      let device = deviceRef.current;
      if (!device) {
        device = new Device();
        deviceRef.current = device;
      }
      if (!device.loaded) {
        await device.load({
          routerRtpCapabilities: rtpCapabilities as Parameters<
            typeof device.load
          >[0]["routerRtpCapabilities"],
        });
      }

      // Watch a transport's ICE/DTLS health and recover a dead media path WITHOUT a page
      // refresh: "failed" recovers now, "disconnected" waits a short grace (it often
      // self-heals), "connected" clears any pending recovery. Recovery = ICE restart, then
      // a full reconnect if that doesn't hold (see recoverSfuTransport). This is the SFU
      // analog of the P2P leg recovery — the transport used to go dead silently.
      const wireTransportRecovery = (transport: Transport, direction: "send" | "recv") => {
        transport.on("connectionstatechange", (state: string) => {
          if (state === "connected") {
            const t = sfuGraceTimersRef.current.get(direction);
            if (t != null) {
              window.clearTimeout(t);
              sfuGraceTimersRef.current.delete(direction);
            }
            sfuRecoverAttemptsRef.current.set(direction, 0);
            return;
          }
          if (!isFailingState(state)) return; // "connecting"/"new"
          const live = direction === "send" ? sendTransportRef.current : recvTransportRef.current;
          if (live !== transport || transport.closed) return; // stale/closed transport
          if (sfuGraceTimersRef.current.has(direction)) return;
          const delay = isTerminalState(state) ? 0 : SFU_ICE_GRACE_MS;
          const timer = window.setTimeout(() => {
            sfuGraceTimersRef.current.delete(direction);
            const now = direction === "send" ? sendTransportRef.current : recvTransportRef.current;
            if (now !== transport || transport.closed) return;
            if (!isFailingState(transport.connectionState)) return;
            recoverSfuTransportRef.current(direction);
          }, delay);
          sfuGraceTimersRef.current.set(direction, timer);
        });
      };

      // Create send transport
      const sendRes = await emit<{ ok: boolean; params: Record<string, unknown> }>(
        "create-transport",
        { direction: "send" },
      );
      const sendTransport = device.createSendTransport({
        ...(sendRes.params as Parameters<typeof device.createSendTransport>[0]),
        iceServers: getIceServers(),
      });
      wireTransportRecovery(sendTransport, "send");

      sendTransport.on("connect", async ({ dtlsParameters }, callback, errback) => {
        try {
          await emit("connect-transport", { direction: "send", dtlsParameters });
          callback();
        } catch (e) {
          errback(e as Error);
        }
      });

      sendTransport.on("produce", async ({ kind, rtpParameters, appData }, callback, errback) => {
        try {
          // Forward the track's source ("voice" default, or "share" for a
          // stereo audio share) so the server tags/routes it correctly.
          const res = await emit<{ producerId: string }>("produce", {
            kind,
            rtpParameters,
            source: (appData as { source?: string })?.source,
          });
          callback({ id: res.producerId });
        } catch (e) {
          errback(e as Error);
        }
      });

      sendTransportRef.current = sendTransport;

      // Create recv transport
      const recvRes = await emit<{ ok: boolean; params: Record<string, unknown> }>(
        "create-transport",
        { direction: "recv" },
      );
      // Enable Encoded Transform ONLY in a jam room on a browser that supports it.
      // This is the safe gate learned from the outage: when the flag is on, Chrome
      // routes every frame through the tap, so EVERY consumer must be tapped (bypass
      // or passthrough) — which we can only guarantee in an all-or-nobody jam room.
      // Off for normal calls entirely, so they're byte-for-byte the old path.
      const useInsertable =
        JAM_NETEQ_BYPASS && SUPPORTS_INSERTABLE_STREAMS && store.getState().jamMode;
      recvInsertableRef.current = useInsertable;
      const recvTransport = device.createRecvTransport({
        ...(recvRes.params as Parameters<typeof device.createRecvTransport>[0]),
        iceServers: getIceServers(),
        ...(useInsertable ? { additionalSettings: { encodedInsertableStreams: true } } : {}),
      } as Parameters<typeof device.createRecvTransport>[0]);
      wireTransportRecovery(recvTransport, "recv");

      recvTransport.on("connect", async ({ dtlsParameters }, callback, errback) => {
        try {
          await emit("connect-transport", { direction: "recv", dtlsParameters });
          callback();
        } catch (e) {
          errback(e as Error);
        }
      });

      recvTransportRef.current = recvTransport;

      // Produce the processed outgoing track (mic gain + limiter, + shared audio).
      // Voice is always stereo 128k.
      const producer = await sendTransport.produce({
        track: ensureOutGraph().outDest.stream.getAudioTracks()[0],
        // outDest's track is SHARED with the P2P senders and outlives this producer.
        // mediasoup-client's default pause() also sets track.enabled=false — so muting
        // on the SFU and then switching to P2P left the track disabled and unmuting sent
        // silence until a refresh. The server-side pause already stops the forwarding.
        disableTrackOnPause: false,
        codecOptions: {
          opusStereo: true,
          opusDtx: false,
          // Jam mode: FEC off — in-band FEC recovers a lost packet from the NEXT
          // one, so the decoder holds a packet back "just in case", adding one
          // packet-time of latency. A musician wants the earliest sample, not the
          // safest. Read at produce time (like hi-fi voice), so it applies on the
          // next call / mode switch. Normal calls keep FEC on for resilience.
          opusFec: !store.getState().jamMode,
          opusMaxPlaybackRate: 48000,
          // Jam mode: 10ms packetisation (default is 20ms — a full 20ms buffered on
          // the sender before the first packet leaves). MEASURED: pushing ptime to 5
          // doesn't help — Chrome mixes 5/10ms frames (~8.5ms avg), so the receive
          // floor (which must cover the LARGEST frame) stays ~10ms while packet rate
          // rises. 10ms is the sweet spot; the receive-side ring floor auto-tracks
          // the actual frame size (jam-neteq-bypass) so this stays coupled.
          ...(store.getState().jamMode ? { opusPtime: 10 } : {}),
          // Honour the room's current quality at produce time (a mode switch or
          // late join rebuilds the producer); 128 = original.
          opusMaxAverageBitrate:
            roomBitrateRef.current < 128 ? roomBitrateRef.current * 1000 : 128000,
        },
        codec: device.recvRtpCapabilities.codecs?.find(
          (c) => c.mimeType.toLowerCase() === "audio/opus",
        ),
        // outDest is an app-owned, long-lived Web Audio track reused for the
        // whole session and across P2P↔SFU switches; mediasoup-client must NOT
        // stop it when this producer closes (default stopTracks:true would kill
        // it, so the next produce sends a dead track and no RTP flows).
        stopTracks: false,
      });
      producerRef.current = producer;
      void reassertMuteState();
      // (Re)establish network monitoring on the fresh producer, if it's on, and
      // re-assert the jam high-priority marking on the new sender.
      void applyNetworkMonitor();
      void applyJamSenderPriority();
      void applyJamSendPath();
      // The mic/producer is now live — (re)start the jam mesh if we joined a room
      // that was ALREADY in jam (the jamMode effect may have run before the mic was
      // ready and bailed). Idempotent: no-op if the mesh is already up.
      void applyJamMesh();

      // Share audio and file audio both mix directly into outDest (no separate
      // producer for either — no rebuild needed on SFU setup).

      // (Re)produce the camera if it's on — so enabling the camera (which switches
      // the room to SFU), a mode switch, or a reconnect all rebuild the video.
      void ensureVideoProducer();

      // Consume any producers announced while the transports were still being
      // built (their new-producer events arrived too early and were queued).
      while (pendingProducersRef.current.length > 0) {
        const pending = pendingProducersRef.current.shift()!;
        await consumeProducer(pending.peerId, pending.producerId, pending.source).catch((err) => {
          console.error("[sfu] queued consume failed:", err);
        });
      }
    },
    [
      emit,
      connectMicToGraph,
      ensureLocalStreamSafe,
      ensureOutGraph,
      consumeProducer,
      applyNetworkMonitor,
      applyJamSenderPriority,
      applyJamSendPath,
      applyJamMesh,
      ensureVideoProducer,
      reassertMuteState,
      store,
    ],
  );

  // setupSfu never leaves a half-built SFU behind on failure — a live-but-
  // broken sendTransport would arm the switch-to-sfu idempotency guard and
  // block the next rebuild from ever running.
  const setupSfu = useCallback(
    async (rtpCapabilities: Record<string, unknown>) => {
      try {
        await setupSfuInner(rtpCapabilities);
      } catch (err) {
        teardownSfu();
        throw err;
      }
    },
    [setupSfuInner, teardownSfu],
  );

  // --- Main join ---
  const join = useCallback(
    async (
      roomName: string,
      displayName: string,
      opts?: { disableP2p?: boolean; noMic?: boolean; preStream?: MediaStream | null },
    ) => {
      // Acquire stereo audio + build the outgoing graph BEFORE connecting so
      // it's ready the moment we (re)join. The mic, AudioContext and outgoing
      // track are reused for the whole session and survive reconnects, so a
      // network blip never re-prompts for the mic or rebuilds the send chain.
      //
      // A microphone must NEVER block joining: if the user opted out ("Join
      // without a microphone") we don't even prompt, and if acquisition fails
      // (no device, or permission denied) we fall back to the same mic-less
      // mode instead of throwing. Either way they can still listen and chat —
      // the outgoing track is outDest's, which is valid (silent) without a mic.
      let stream: MediaStream | null = null;
      if (opts?.preStream) {
        // Caller already acquired the mic (the Apple auto-detect probe in Room —
        // it holds a live gesture-free stream when the permission is granted). Reuse
        // it verbatim so we don't call getUserMedia a second time on iOS.
        stream = opts.preStream;
      } else if (!opts?.noMic) {
        try {
          // Bound the mic acquisition. getUserMedia can HANG indefinitely (not
          // reject) — a stuck permission prompt the user never answers, a device
          // the OS is busy with — and since joining awaits this, a hang here means
          // the room never loads at all (a silent "timeout al entrar"). After
          // MIC_ACQUIRE_TIMEOUT_MS we give up and join mic-less; they can still
          // listen/chat, and re-enable the mic later from device settings.
          // Initial join: acquire the SAVED device robustly (resolve a rotated id by
          // label, correct a fallback-to-default, remember the real id+label) — see
          // getSelectedMicStream. Never pins a missing device (won't hang).
          stream = await Promise.race([
            getSelectedMicStream(store.getState().jamMode),
            new Promise<never>((_, rej) =>
              window.setTimeout(
                () => rej(new Error("mic-acquire-timeout")),
                MIC_ACQUIRE_TIMEOUT_MS,
              ),
            ),
          ]);
        } catch (err) {
          console.warn("[mic] no microphone — joining in listen/chat-only mode:", err);
        }
      }
      if (stream) {
        noMicRef.current = false;
        localStreamRef.current = stream;
        connectMicToGraph(stream);
        store.getState().setHasMic(true);
      } else {
        // Mic-less: build the (silent) outgoing graph so producing/adding the
        // outDest track still works, and reflect the state in the store (gates
        // the mute control + mic slider, shows a "text only" indicator).
        noMicRef.current = true;
        localStreamRef.current = null;
        ensureOutGraph();
        // Android: the context was created with no physical output and only gets its real
        // one after a mic opens. Without a mic there is no call mode to wait for → give it
        // its real output NOW, or a listen-only Android user hears nobody.
        if (androidCtxVoice) {
          ctxVoiceWithoutMic = true;
          switchCtxToVoice();
        }
        store.getState().setHasMic(false);
        store.getState().setMuted(true);
      }

      // transports: try WebSocket first (lowest latency) but FALL BACK to HTTP
      // long-polling. WS-only was silently fatal on networks that block WebSocket
      // upgrades (some mobile carriers, corporate/CGNAT proxies) — the socket never
      // connected, `connect` never fired, and the join hung forever ("a algunos no
      // les carga, aleatorio"). tryAllTransports makes socket.io actually attempt
      // the next transport when the first fails on the initial connection.
      // Phones start on long-polling (rides the HTTP/2 connection the page already loaded
      // over) and UPGRADE to WebSocket once connected. On a weak mobile link (Edu's
      // Samsung) the page loaded fine but the separate WebSocket connection never got
      // through, so the join never reached the server. Desktop keeps WebSocket-first.
      const socket = io({
        transports: isPhone ? ["polling", "websocket"] : ["websocket", "polling"],
        tryAllTransports: true,
        // Android: STAY on polling. Measured on Edu's Samsung: polling connected fine,
        // the upgrade to WebSocket (a separate TCP connection) died with "transport
        // error" after ~80 s on his weak cell link. Signaling traffic is tiny, so
        // polling over the page's own HTTP/2 connection costs nothing audible.
        upgrade: !isAndroid,
      });
      socketRef.current = socket;

      // DEAD-SOCKET PROBE. When the network changes under us (wifi <-> mobile data, a
      // cell handover, the phone waking up) the socket's connection often dies SILENTLY:
      // socket.io only notices after the heartbeat (pingInterval 25 s + pingTimeout 30 s
      // = ~55 s). Meanwhile every recovery message (renegotiate, ICE restart) went into a
      // dead socket, so that user heard nobody for about a minute. Now, on any sign of a
      // network change, we ping the server; two unanswered pings (~16 s) -> a fresh
      // reconnect -> rejoin -> media rebuilt.
      let probing = false;
      let lastProbeAt = 0;
      const probeSocket = (why: string) => {
        if (socketRef.current !== socket || !socket.connected || probing) return;
        if (Date.now() - lastProbeAt < 5000) return;
        probing = true;
        lastProbeAt = Date.now();
        const ping = (left: number) => {
          socket.timeout(12000).emit("time-sync", {}, (err: Error | null) => {
            if (!err || socketRef.current !== socket || !socket.connected) {
              probing = false;
              return;
            }
            if (left > 0) return ping(left - 1);
            probing = false;
            console.warn(`[ws] socket unresponsive (${why}) — forcing a reconnect`);
            // disconnect().connect(), NOT engine.close(): on the polling transport
            // (the mobile fallback) engine.close() waits for the hung request to drain
            // and meanwhile drops every packet — a black hole until the heartbeat.
            forceRejoinRef.current("socket-unresponsive", 0);
          });
        };
        ping(2);
      };
      probeSocketRef.current = probeSocket;
      const onOnline = () => probeSocket("online");
      // Android fires navigator.connection "change" every time its downlink/RTT ESTIMATE
      // moves — constantly on a weak cell signal. Probing on each one, a slow-but-alive
      // link failed the pings and got force-reconnected every ~minute (Edu's Samsung;
      // Franco's iPhone has no navigator.connection, so it never dropped). Only a real
      // network switch (type change: wifi <-> cellular) counts now.
      let lastNetType = (navigator as Navigator & { connection?: { type?: string } }).connection
        ?.type;
      const onNetChange = () => {
        const t = (navigator as Navigator & { connection?: { type?: string } }).connection?.type;
        if (t === lastNetType) return;
        lastNetType = t;
        probeSocket("network-change");
      };
      const onVisible = () => {
        if (document.visibilityState === "visible") probeSocket("visible");
      };
      const conn = (navigator as Navigator & { connection?: EventTarget }).connection;
      window.addEventListener("online", onOnline);
      conn?.addEventListener?.("change", onNetChange);
      document.addEventListener("visibilitychange", onVisible);
      netListenersCleanupRef.current = () => {
        window.removeEventListener("online", onOnline);
        conn?.removeEventListener?.("change", onNetChange);
        document.removeEventListener("visibilitychange", onVisible);
        probeSocketRef.current = () => {};
      };

      // (Re)join the room and (re)build all media from the server's response.
      // Runs on the initial join AND on every reconnect; it never registers
      // socket handlers (those are attached once, below, and persist across
      // reconnects).
      const joinAndSetup = async () => {
        type JoinResponse = {
          ok: boolean;
          rtpCapabilities: Record<string, unknown>;
          peers: Array<{
            peerId: string;
            displayName: string;
            muted?: boolean;
            streaming?: boolean;
            producers: Array<{ producerId: string; source: string }>;
          }>;
          mode: RoomMode;
          recording: { recordingId: string } | null;
          audioBitrate?: number;
          spatialPositions?: Record<string, SpatialSeat>;
          spatialEnabled?: boolean;
          spatialAutoAll?: boolean;
          ambience?: string;
          forceSfu?: boolean;
          jamMode?: boolean;
          metronome?: { bpm: number; running: boolean; anchorServerMs: number };
          token?: string;
          closed?: boolean;
          ghosted?: boolean;
          messages: ChatMessage[];
        };
        // Per-room membership token (see closed-room ghost routing). Persisted so
        // a reconnect is recognised as a member and not ghosted out of a closed
        // room. sessionStorage: per-tab, cleared when the tab closes.
        const roomTokenKey = `jdh-speak:roomToken:${roomName}`;
        let storedToken: string | undefined;
        try {
          storedToken = sessionStorage.getItem(roomTokenKey) ?? undefined;
        } catch {
          /* storage blocked — token is best-effort */
        }
        // A rename mid-call must survive a reconnect (the closure holds the ORIGINAL name).
        const name = (hasJoined && store.getState().displayName) || displayName;
        const joinPayload = {
          roomName,
          displayName: name,
          disableP2p: opts?.disableP2p,
          token: storedToken,
        };

        const joinRes = await emit<JoinResponse>("join", joinPayload);

        store.getState().setRoom(roomName, name, socket.id!);
        store.getState().setMode(joinRes.mode);
        modeRef.current = joinRes.mode;

        // Match the room's current voice bitrate (late joiner / reconnect).
        roomBitrateRef.current = joinRes.audioBitrate ?? 128;
        adaptiveCapRef.current = roomBitrateRef.current;
        // Seats are room-wide, so adopt whatever the room already has.
        store.getState().setSpatialPositions(joinRes.spatialPositions ?? {});
        // Spatial on/off is room state too — adopt the room's current mode.
        store.getState().setSpatialAudio(joinRes.spatialEnabled ?? false);
        store.getState().setSpatialAutoAll(joinRes.spatialAutoAll ?? false);
        // Adopt the room's current ambience (reverb space) and load it.
        store.getState().setAmbience(joinRes.ambience ?? "seco");
        applyAmbience();
        // Adopt the room's manual force-SFU state (so the toggle is correct).
        store.getState().setForceSfu(joinRes.forceSfu ?? false);
        // Adopt the room's jam (ensayo) state — it's room-wide, so a late joiner
        // matches whatever the room is currently running.
        store.getState().setJamMode(joinRes.jamMode ?? false);
        // Adopt the shared metronome (bpm/running). The socket "metronome" handler
        // (registered above, on the same socket) drives the actual click once clock-sync
        // has an offset; here we just seed the state + anchor for a late joiner.
        if (joinRes.metronome) {
          metronomeAnchorRef.current = joinRes.metronome.anchorServerMs;
          store.getState().setMetronomeState({
            bpm: joinRes.metronome.bpm,
            running: joinRes.metronome.running,
          });
        }
        // Persist our membership token and adopt the room's closed state.
        if (joinRes.token) {
          try {
            sessionStorage.setItem(roomTokenKey, joinRes.token);
          } catch {
            /* storage blocked — reconnect into a closed room may be ghosted */
          }
        }
        store.getState().setRoomClosed(joinRes.closed ?? false);
        // Were we ghosted into a separate room because the real one is closed?
        // Ctrl+Alt+B reads this to decide: admit-to-real (ghosted) vs toggle.
        store.getState().setGhosted(joinRes.ghosted ?? false);
        // The out graph exists by now — wire the (possibly spatial) monitor.
        applyMicMonitor();

        // Seed chat history (de-duped in the store, silent — no chime/announce).
        for (const m of joinRes.messages ?? []) store.getState().addMessage(m);

        // Sync recording state — it may have started/stopped while we were away.
        store
          .getState()
          .setRecording(
            !!joinRes.recording,
            joinRes.recording ? joinRes.recording.recordingId : null,
          );

        // Reconcile the peer list: drop anyone who left while we were
        // disconnected, add newcomers. addPeer resets per-peer state, so only
        // add peers we don't already track (keeps volume/mute across a rejoin).
        const present = new Set(joinRes.peers.map((p) => p.peerId));
        for (const id of [...store.getState().peers.keys()]) {
          if (!present.has(id)) store.getState().removePeer(id);
        }
        for (const peer of joinRes.peers) {
          if (!store.getState().peers.has(peer.peerId)) {
            store.getState().addPeer(peer.peerId, peer.displayName);
          }
          // Server truth for mute state — a late joiner (or a reconnect that
          // missed the peer-muted events) renders existing mutes correctly.
          store.getState().setPeerMuted(peer.peerId, !!peer.muted);
          store.getState().setPeerStreaming(peer.peerId, !!peer.streaming);
        }

        // Producers queued before this ack (stale modeRef during a rejoin) are
        // all covered by the join snapshot below — draining them too would
        // consume them twice and double that peer's audio.
        pendingProducersRef.current = [];

        if (joinRes.mode === "p2p") {
          // P2P mesh: ONE consistent rule everywhere — the LOWER socket id offers. So on
          // join we offer only to existing peers whose id is greater than ours; the ones
          // with a lower id offer to US (from their peer-joined handler). This makes each
          // leg have exactly one deterministic offerer, matching switch-to-p2p and the
          // recovery/watchdog rule — which removes the structural GLARE (both sides offering
          // the same leg) that used to cross-wire ICE and leave a leg stuck+silent. The
          // mesh-completeness watchdog re-drives any leg a lost offer would otherwise miss.
          const myId = socket.id!;
          for (const peer of joinRes.peers) {
            if (myId < peer.peerId) await createP2pConnection(peer.peerId, true);
          }
        } else {
          // SFU mode: set up transports, then consume existing producers. Each
          // consume is INDEPENDENTLY guarded: a single producer that can't be
          // consumed right now (it closed, or raced the P2P→SFU switch that this
          // very join triggered — the classic "Cannot consume") must NOT abort the
          // whole entry (that showed the joiner a "Cannot consume" error screen).
          // Skip it and keep going; if it's real it re-arrives as a `new-producer`
          // event (also caught), so that peer just isn't silent for a moment.
          await setupSfu(joinRes.rtpCapabilities);
          for (const peer of joinRes.peers) {
            for (const prod of peer.producers) {
              await consumeProducer(peer.peerId, prod.producerId, prod.source).catch((err) => {
                console.error("[sfu] join consume failed (skipped, non-fatal):", err);
              });
            }
          }
        }

        // Mic-less session: we still produced/added outDest's silent track, so
        // present as muted — pause the (SFU) voice producer and tell the server,
        // which marks us muted and broadcasts peer-muted so everyone sees it.
        // Re-runs on every reconnect, keeping us muted after a rejoin.
        if (noMicRef.current) {
          store.getState().setMuted(true);
          if (modeRef.current === "sfu") producerRef.current?.pause();
          await emit("producer-pause", {}).catch(() => {});
        } else {
          // A reconnect gives us a NEW server peer (unmuted, camera off): carry our state.
          await reassertMuteState();
        }
        // Camera on across a reconnect: the new server peer must know, or the room could
        // fall back to P2P and drop our video (the camera is what pins the SFU).
        // Sent on AND off: a change made while the socket was down never arrived, and
        // the server may have carried the old value over (the server only announces a
        // real change).
        socket.emit("set-camera", { on: store.getState().cameraOn });
        // Same for "streaming audio" (keeps our music centred for the others).
        const st = store.getState();
        socket.emit("set-streaming", {
          streaming: st.fileStreamName != null || st.isSharingAudio,
        });
      };

      // socket.io fires "connect" on the first connection AND on every
      // reconnection — each reconnect gets a NEW socket id, so the server has
      // already dropped our old peer and we must rejoin from scratch. Without
      // this, a transient drop silently left us in a room the server no longer
      // knew about: the call appeared to "drop", and a forced-SFU room (e.g.
      // ?p2p=off) could fall back to P2P for the peers that stayed.
      let hasJoined = false;
      let resolveReady!: () => void;
      let rejectReady!: (err: unknown) => void;
      const ready = new Promise<void>((res, rej) => {
        resolveReady = res;
        rejectReady = rej;
      });

      // Bound the FIRST connection. socket.io retries connect_error forever on its
      // own (good for a real drop), but on the very first join a network that never
      // lets us through would just spin. After CONNECT_TIMEOUT_MS with no successful
      // join, reject `ready` so the UI shows a recoverable "no se pudo conectar"
      // error (reload retries) instead of an endless spinner. Cleared once we join.
      let connectTimer: number | null = window.setTimeout(() => {
        connectTimer = null;
        if (!hasJoined) {
          console.error("[ws] no se pudo conectar tras", CONNECT_TIMEOUT_MS, "ms");
          rejectReady(new Error("connect-timeout"));
        }
      }, CONNECT_TIMEOUT_MS);
      const clearConnectTimer = () => {
        if (connectTimer != null) {
          window.clearTimeout(connectTimer);
          connectTimer = null;
        }
      };

      // Log connection errors (transport rejected, upgrade blocked). Not fatal on its
      // own — socket.io keeps retrying and may fall back to polling — so we DON'T
      // reject here; the timeout above is the single give-up point.
      socket.on("connect_error", (err: Error) => {
        console.warn("[ws] connect_error:", err?.message ?? err);
      });

      let connGen = 0;
      socket.on("connect", async () => {
        const myGen = ++connGen;
        clearConnectTimer();
        // Reconnected → stop probing for a server-down.
        if (maintTimerRef.current != null) {
          window.clearInterval(maintTimerRef.current);
          maintTimerRef.current = null;
        }
        store.getState().setConnected(true);
        try {
          // Serialized with the mode-switch handlers so a rejoin never
          // interleaves with an in-flight P2P↔SFU transition.
          await runTransition(async () => {
            if (hasJoined) {
              console.log("[ws] reconnected — rejoining room");
              // The old transports / peer connections are dead; rebuild them.
              teardownP2p();
              teardownSfu();
            }
            await joinAndSetup();
          });
          // Resync consumers after a (re)join so a producer advertised during the outage
          // isn't missed. No-op in P2P. Idempotent.
          resyncProducersRef.current();
          window.setTimeout(() => {
            if (connGen === myGen && socket.connected) forcedRejoinsRef.current = 0;
          }, 60_000);
          if (!hasJoined) {
            hasJoined = true;
            resolveReady();
            // Start the media watchdog once we're actually in the room (idempotent).
            startMediaWatchdog();
          }
        } catch (err) {
          if (hasJoined) {
            // Reconnect's rejoin failed (server hiccup mid-rejoin). The socket is
            // still CONNECTED, so no new "connect" will fire to retry — we'd be left
            // silently in no room (connected but muted-to-the-world). Force a fresh
            // reconnect cycle so the whole connect→join runs again. Only when the
            // socket is actually up; a real drop already triggers its own reconnect.
            console.error("[ws] rejoin failed — forcing reconnect:", err);
            if (socket.connected && connGen === myGen) {
              forceRejoinRef.current("rejoin-failed");
            }
          } else {
            rejectReady(err);
          }
        }
      });

      socket.on("disconnect", (reason: string) => {
        store.getState().setConnected(false);
        // Maintenance hard cut — but ONLY when the server is genuinely down. While
        // disconnected we probe the server; a 502 (Caddy up, app stopped → maintenance
        // page) means the platform was paused → reload onto it, cutting EVERYONE incl.
        // ongoing P2P calls. A 200 (server up → flaky network) or a fetch failure (our
        // own connectivity) does NOT reload, so unstable links no longer get reload-
        // bounced. Never probe on a deliberate close (leave / kick / bitrate reconnect).
        const deliberate = reason === "io client disconnect" || reason === "io server disconnect";
        if (hasJoined && !deliberate && maintTimerRef.current == null) {
          // Require TWO consecutive 502/503 before reloading. A single 502 can be a
          // transient blip (Caddy momentarily can't reach the upstream during a normal
          // service restart, or one bad response) — reloading on that would bounce
          // people out of a call that was about to recover. Two in a row means the app
          // is really stopped (maintenance), so the cut is intentional.
          let downStreak = 0;
          maintTimerRef.current = window.setInterval(async () => {
            try {
              const res = await fetch(`/?_probe=${Date.now()}`, { cache: "no-store" });
              // Caddy serves the maintenance page as 502/503 while the app is stopped.
              if (res.status === 502 || res.status === 503) {
                downStreak += 1;
                if (downStreak >= 2) window.location.reload();
              } else {
                // 200 → server is up (flaky-network blip); socket reconnects on its
                // own. Reset the streak so an isolated 502 never accumulates.
                downStreak = 0;
              }
            } catch {
              // Fetch failed → OUR connectivity is down; reloading won't help. Wait,
              // and reset the streak (an unreachable server isn't a confirmed cut).
              downStreak = 0;
            }
          }, MAINT_PROBE_MS);
        }
      });

      // --- Socket event handlers (attached once; persist across reconnects) ---
      socket.on(
        "peer-joined",
        ({
          peerId,
          displayName: name,
          muted,
          streaming,
        }: {
          peerId: string;
          displayName: string;
          muted?: boolean;
          streaming?: boolean;
        }) => {
          // Guard against a duplicate peer-joined stomping a listener's chosen per-peer
          // volume/mute (addPeer resets them). Only add if new; otherwise just refresh name.
          if (!store.getState().peers.has(peerId)) {
            store.getState().addPeer(peerId, name);
          } else {
            store.getState().setPeerName?.(peerId, name);
          }
          // A reconnecting user keeps their state (a muted one must not show as live).
          if (muted) store.getState().setPeerMuted(peerId, true);
          if (streaming) store.getState().setPeerStreaming(peerId, true);
          const joinTs = Date.now();
          store.getState().addMessage({
            id: `sys-join-${peerId}-${joinTs}`,
            sender: name,
            text: "",
            ts: joinTs,
            kind: "join",
          });
          playCue(sharedAudioContext, "join");
          // If a leg to this peer already connected BEFORE they were in the store,
          // effectiveGain returned 0 (unknown peer) and the pipeline is silent — re-apply
          // now that they're known, so a race between ontrack and peer-joined can't mute them.
          const existingPa = peerAudiosRef.current.get(peerId);
          if (existingPa) existingPa.gainNode.gain.value = effectiveGain(peerId);
          // P2P mesh: the LOWER id offers. If WE are the lower id, establish the leg to the
          // newcomer NOW (don't just wait for their offer) — the newcomer only offers to
          // peers with a higher id than itself, so for a lower-id existing peer nobody else
          // will. This makes the mesh form bidirectionally with exactly one offerer per leg.
          const myId = socketRef.current?.id;
          if (modeRef.current === "p2p" && myId && myId < peerId) {
            void runTransition(async () => {
              if (modeRef.current !== "p2p") return;
              await createP2pConnection(peerId, true);
            }).catch((err) => console.error("[p2p] peer-joined offer failed:", err));
          }
        },
      );

      // Spatial audio was switched on/off for the room — apply and say who did it.
      socket.on("spatial-enabled", ({ enabled, by }: { enabled: boolean; by: string }) => {
        store.getState().setSpatialAudio(enabled);
        refreshSpatial();
        applyMicMonitor();
        store
          .getState()
          .announceEvent(enabled ? m.spatial_on_by({ name: by }) : m.spatial_off_by({ name: by }));
      });

      // Someone toggled force-SFU for the room. Adopt the state silently (no
      // announcement — only the presser hears a local confirmation). The actual
      // transport switch arrives separately via switch-to-sfu / switch-to-p2p.
      socket.on("force-sfu", ({ force }: { force: boolean }) => {
        store.getState().setForceSfu(force);
      });

      // Someone toggled room-wide jam (ensayo) mode. Adopt it — this drives the
      // jam send path + receive tuning for everyone — and announce who did it.
      socket.on("jam-mode", ({ enabled, by }: { enabled: boolean; by?: string }) => {
        store.getState().setJamMode(enabled);
        store
          .getState()
          .announce(
            enabled
              ? announce_jam_room_on({ by: by ?? "" })
              : announce_jam_room_off({ by: by ?? "" }),
          );
      });

      // Wire the DeviceSettings jam checkbox to broadcast room-wide: emit to the
      // server (which tells everyone else) and apply locally for the presser.
      useRoomStore.setState({
        onJamToggle: (enabled: boolean) => {
          void emit("set-jam-mode", { enabled })
            .then(() => store.getState().setJamMode(enabled))
            .catch((err) => console.error("[jam] set-jam-mode failed:", err));
        },
      });

      // Shared jam metronome — the "elemento que llega a todos igual". Audio stays P2P
      // (min latency); this locally-generated click is phase-locked to the SERVER clock
      // so it lands at the same server-instant for everyone. Musicians play to the click
      // and compensate the P2P audio delay against this common timeline.
      if (!clockSyncRef.current) {
        clockSyncRef.current = new ClockSync(
          (ev, data) => emit(ev, data),
          (rttMs) => {
            useRoomStore.setState({ metronomeSyncMs: rttMs });
            // Diagnostic: report our belief of server-time + RTT so the server can compute
            // this client's clock error and broadcast the room-wide spread (the objective
            // cross-machine metronome flam). Fires ~every 2s with the heartbeat.
            const clk = clockSyncRef.current;
            if (clk && clk.ready) {
              let otsOk = false;
              let outLatMs = 0;
              try {
                const o = sharedAudioContext.getOutputTimestamp?.();
                otsOk = !!o && o.performanceTime != null && o.performanceTime > 0;
                outLatMs = Math.round((sharedAudioContext.outputLatency || 0) * 1000);
              } catch {
                /* ignore */
              }
              const w = window as unknown as {
                __rxLatencyMs?: number | null;
                __txRttMs?: number | null;
                __selfReturnMs?: number | null;
                __txKbps?: number | null;
              };
              void emit("sync-report", {
                serverNow: clk.serverNow(),
                rtt: clk.rttMs,
                otsOk,
                outLatMs,
                // Real mouth-to-ear pieces (getStats): our receive jitter-buffer delay and
                // the DIRECT P2P RTT to our peers. mouth-to-ear ≈ their capture + txRtt/2
                // (network one-way) + our rxLat + our output. Lets the server print the true
                // per-link latency (and its fraction of a beat) — the actual "off-beat".
                rxLatMs: w.__rxLatencyMs ?? undefined,
                txRttMs: w.__txRttMs ?? undefined,
                // Jamulus-model check: self-return buffer must equal rxLatMs (peer buffer).
                selfMs: w.__selfReturnMs ?? undefined,
                // Outgoing audio bitrate (kbps) — diagnostic for "joins at low quality".
                txKbps: w.__txKbps ?? undefined,
                // Voice is negotiated as stereo 128k for everyone, so a peer stuck at
                // ~48k is either a physically MONO mic (mono content → ~48k, correct) or
                // a real stuck-low bug. micCh = the mic's actual channel count, which tells
                // the two apart WITHOUT asking (1 = mono mic → 48k expected; 2 = should be 128).
                micCh:
                  localStreamRef.current?.getAudioTracks()[0]?.getSettings().channelCount ??
                  undefined,
              }).catch(() => {});
            }
          },
        );
        void clockSyncRef.current.start();
        // Debug aid: read the synced server clock + quality from the console.
        (window as unknown as { __jamClock?: unknown }).__jamClock = clockSyncRef.current;
      }
      if (!metronomeRef.current) {
        // Route to masterVolume → ctx.destination (NOT masterBus): getOutputTimestamp
        // measures exactly the context-destination path, so the per-machine output-latency
        // compensation stays accurate — a GainNode adds no latency, it only applies the
        // call volume. masterBus → MediaStreamDestination → <audio> would add latency it
        // can't see.
        metronomeRef.current = new Metronome(sharedAudioContext, masterVolume);
      }
      // The click itself is driven by a store-watching effect (below), so both this
      // broadcast and the join response converge through the same path.
      socket.on("metronome", (mm: { bpm: number; running: boolean; anchorServerMs: number }) => {
        metronomeAnchorRef.current = mm.anchorServerMs;
        store.getState().setMetronomeState({
          bpm: mm.bpm,
          running: mm.running,
          syncMs: clockSyncRef.current?.rttMs,
        });
      });
      useRoomStore.setState({
        onSetMetronome: (change: { bpm?: number; running?: boolean }) => {
          void emit("set-metronome", change).catch((err) =>
            console.error("[metro] set-metronome failed:", err),
          );
        },
      });

      // Someone closed/opened the room. Adopt the state silently (no
      // announcement — only the presser hears a local confirmation).
      socket.on("room-closed", ({ closed }: { closed: boolean }) => {
        store.getState().setRoomClosed(closed);
      });

      // "Auto-position everyone" was toggled for the room — re-seat all and
      // re-wire your own monitor, then say who did it.
      socket.on("spatial-auto", ({ enabled, by }: { enabled: boolean; by: string }) => {
        store.getState().setSpatialAutoAll(enabled);
        refreshSpatial();
        applyMicMonitor();
        store
          .getState()
          .announceEvent(
            enabled ? m.spatial_auto_on_by({ name: by }) : m.spatial_auto_off_by({ name: by }),
          );
      });

      // The room's acoustic ambience changed — load the new space and say who.
      socket.on("ambience", ({ id, by }: { id: string; by: string }) => {
        store.getState().setAmbience(id);
        applyAmbience();
        store.getState().announceEvent(
          m.ambience_set_by({
            name: by,
            ambience: ambienceName(id, store.getState().serverAmbiences),
          }),
        );
      });

      // Someone moved a seat in the 3D field (room-wide) — re-apply for everyone.
      socket.on("spatial-positions", (positions: Record<string, SpatialSeat>) => {
        store.getState().setSpatialPositions(positions ?? {});
        refreshSpatial();
        // If YOUR seat moved, the self-monitor has to follow it — that's what
        // makes dragging your own sliders audible while monitoring.
        applyMicMonitor();
      });

      // Someone else pressed a key in chat — one tick, matching their rhythm.
      socket.on("peer-typing-tick", () => playTypingTick(sharedAudioContext));

      // Someone nudged the room. Announce who as well as playing it — the sound
      // alone doesn't say who sent it, and this app is screen-reader-first.
      // Every nudge of a burst plays; the announcement (and its chat line) only once per
      // burst per sender, so a burst doesn't flood the screen reader or the chat.
      const lastNudgeAnnounce = new Map<string, number>();
      socket.on("peer-nudge", ({ from }: { from: string }) => {
        playCue(sharedAudioContext, "zumbido");
        const now = Date.now();
        const prev = lastNudgeAnnounce.get(from) ?? 0;
        lastNudgeAnnounce.set(from, now);
        if (now - prev > 3000) store.getState().announceEvent(m.nudge_received({ name: from }));
      });

      socket.on("peer-left", ({ peerId }: { peerId: string }) => {
        // Invalidate anything queued for this peer (an offer job, a recover/renegotiate)
        // so it can't build a ghost connection after this cleanup.
        leftPeersRef.current.add(peerId);
        offerSeqRef.current.set(peerId, (offerSeqRef.current.get(peerId) ?? 0) + 1);
        p2pLastRecoverAtRef.current.delete(peerId);
        const name = store.getState().peers.get(peerId)?.displayName ?? announce_a_participant();
        const wasMusic = !!store.getState().peers.get(peerId)?.isMusic;
        // Clean up P2P connection if any
        const pc = p2pConnectionsRef.current.get(peerId);
        if (pc) {
          pc.close();
          p2pConnectionsRef.current.delete(peerId);
        }
        pendingCandidatesRef.current.delete(peerId);
        // Clear all recovery bookkeeping for this peer (a leftover grace timer would fire
        // against a gone peer; a stale attempt/createdAt would mis-drive the watchdog).
        const graceTimer = p2pGraceTimersRef.current.get(peerId);
        if (graceTimer != null) window.clearTimeout(graceTimer);
        p2pGraceTimersRef.current.delete(peerId);
        p2pRecoverAttemptsRef.current.delete(peerId);
        p2pCreatedAtRef.current.delete(peerId);
        // Clean up audio
        const peerAudio = peerAudiosRef.current.get(peerId);
        if (peerAudio) {
          destroyAudioPipeline(peerAudio);
          peerAudiosRef.current.delete(peerId);
          refreshSpatial(); // re-spread the remaining seats
        }
        dropPeerVideo(peerId); // remove their camera video if any
        store.getState().removePeer(peerId);
        if (!wasMusic) {
          const leaveTs = Date.now();
          store.getState().addMessage({
            id: `sys-leave-${peerId}-${leaveTs}`,
            sender: name,
            text: "",
            ts: leaveTs,
            kind: "leave",
          });
        }
        playCue(sharedAudioContext, "leave");
      });

      // --- Recording (private to whoever started it; silent to others) ---
      // The finished recording was cleaned up server-side (TTL) — drop the link.
      // Only matters to the initiator (the only client holding a recordingId).
      socket.on("recording-expired", () => {
        if (!store.getState().recordingId) return;
        store.getState().setRecording(false, null);
        store.getState().announce(announce_recording_unavailable());
      });

      // A peer changed their display name live — update their card.
      socket.on(
        "peer-renamed",
        ({ peerId, displayName }: { peerId: string; displayName: string }) => {
          store.getState().setPeerName(peerId, displayName);
        },
      );

      // Room voice quality changed (by anyone, via the keyboard shortcut). Opus
      // bitrate can't change without renegotiation, so reconnect: the connect
      // handler rejoins and rebuilds ALL media (P2P mesh or SFU) using the room
      // bitrate carried in the join response. Reliable for any size/topology —
      // brief reconnect gap, which is fine for a deliberate quality change.
      socket.on("bitrate-changed", ({ kbps, by }: { kbps: number; by?: string }) => {
        roomBitrateRef.current = kbps;
        adaptiveCapRef.current = kbps;
        const name = by ?? announce_a_participant();
        store
          .getState()
          .announce(
            kbps >= 128 ? announce_bitrate_original({ name }) : announce_bitrate({ name, kbps }),
          );
        if (modeRef.current === "sfu") {
          // SFU bitrate is set by mediasoup at produce time → reconnect to
          // re-produce at the new bitrate (verified to actually lower it).
          socket.disconnect();
          socket.connect();
        } else {
          // P2P: cap each sender's encoder directly (SDP caps are ignored by
          // Chrome for P2P audio; setParameters talks to the encoder).
          for (const pc of p2pConnectionsRef.current.values()) {
            const sender = pc.getSenders().find((s) => s.track?.kind === "audio");
            void setSenderMaxBitrate(sender, kbps);
          }
        }
      });

      // P2P signaling relay
      socket.on(
        "p2p-signal",
        async ({
          fromPeerId,
          type,
          payload,
        }: {
          fromPeerId: string;
          type: "offer" | "answer" | "ice-candidate" | "renegotiate";
          payload: RTCSessionDescriptionInit | RTCIceCandidateInit;
        }) => {
          if (type === "renegotiate") {
            // The peer's leg to us failed and it asked us to re-offer. Only act if WE own
            // the offer (lower id) and we're still in P2P — otherwise ignore (the higher-id
            // side must not offer). Rebuild as offerer via the tested path.
            const myId = socketRef.current?.id;
            if (modeRef.current === "p2p" && myId && myId < fromPeerId) {
              // A connection we built moments ago already has a fresh offer in flight:
              // rebuilding again would only race it (both sides detected the same outage).
              const cur = p2pConnectionsRef.current.get(fromPeerId);
              const age = Date.now() - (p2pCreatedAtRef.current.get(fromPeerId) ?? 0);
              if (cur && !isFailingState(cur.connectionState) && age < P2P_STUCK_MS) return;
              void runTransition(async () => {
                if (modeRef.current !== "p2p") return;
                await createP2pConnection(fromPeerId, true);
              }).catch((err) => console.error("[p2p] renegotiate rebuild failed:", err));
            }
            return;
          }
          if (type === "offer") {
            // Perfect-negotiation guard (impolite side). Under the "lower id offers" rule,
            // a peer with a HIGHER id than us must never offer us a leg — WE own it. If one
            // does anyway (a stray/legacy offer, or a race), don't let it blow away our own
            // in-flight offer: while we already hold a non-failed connection to them, ignore
            // theirs. We accept only when we have nothing usable, so a leg still bootstraps.
            const myId = socketRef.current?.id;
            if (myId && myId < fromPeerId) {
              const existing = p2pConnectionsRef.current.get(fromPeerId);
              if (existing && !isFailingState(existing.connectionState)) return;
            }
            const offerGen = (payload as { gen?: number }).gen;
            // Candidates queued for this peer from an OLDER negotiation are stale: drop
            // them. (Legacy peer without gen: a session's candidates always follow its
            // offer, so everything queued so far is stale.)
            const queued = pendingCandidatesRef.current.get(fromPeerId) ?? [];
            const fresh =
              offerGen === undefined
                ? []
                : queued.filter((c) => ((c as { gen?: number }).gen ?? -1) >= offerGen);
            if (fresh.length) pendingCandidatesRef.current.set(fromPeerId, fresh);
            else pendingCandidatesRef.current.delete(fromPeerId);
            const seq = (offerSeqRef.current.get(fromPeerId) ?? 0) + 1;
            offerSeqRef.current.set(fromPeerId, seq);
            // Serialized behind any in-flight transition: answering immediately
            // could build a pipeline that a queued teardown then destroys.
            void runTransition(async () => {
              // Re-checked at run time — ignore offers from a stale P2P epoch
              // (relayed just before a switch-to-sfu), and offers superseded by
              // a newer one from the same peer while this waited in the chain.
              if (modeRef.current !== "p2p") return;
              if (offerSeqRef.current.get(fromPeerId) !== seq) return;
              // We received an offer — create connection as answerer
              const pc = await createP2pConnection(fromPeerId, false, offerGen);
              if (!pc) return;
              const superseded = () =>
                offerSeqRef.current.get(fromPeerId) !== seq ||
                p2pConnectionsRef.current.get(fromPeerId) !== pc;
              const { type: sdpType, sdp } = payload as RTCSessionDescriptionInit;
              await pc.setRemoteDescription(new RTCSessionDescription({ type: sdpType, sdp }));
              if (superseded()) return; // a newer offer (or a peer-left) arrived meanwhile
              await flushPendingCandidates(fromPeerId, pc);
              const answer = await pc.createAnswer();
              answer.sdp = forceOpusParams(answer.sdp!, 128, useRoomStore.getState().jamMode);
              await pc.setLocalDescription(answer);
              if (superseded()) return; // never answer an offer that's already obsolete
              socket.emit("p2p-signal", {
                targetPeerId: fromPeerId,
                type: "answer",
                payload: { type: answer.type, sdp: answer.sdp, gen: offerGen },
              });
            }).catch((err) => console.error("[p2p] offer handling failed:", err));
          } else if (type === "answer") {
            const pc = p2pConnectionsRef.current.get(fromPeerId);
            if (!pc) return;
            // Only the answer to THIS connection's offer, and only while it's waiting
            // for one — a stale answer used to be accepted with the old connection's
            // ICE/DTLS credentials and leave the leg stuck.
            const answerGen = (payload as { gen?: number }).gen;
            const pcGen = pcGenRef.current.get(pc);
            if (answerGen !== undefined && pcGen !== undefined && answerGen !== pcGen) return;
            if (pc.signalingState !== "have-local-offer") return;
            try {
              const { type: sdpType, sdp } = payload as RTCSessionDescriptionInit;
              await pc.setRemoteDescription(new RTCSessionDescription({ type: sdpType, sdp }));
              await flushPendingCandidates(fromPeerId, pc);
            } catch (err) {
              console.warn("[p2p] answer rejected (the stuck-leg watchdog will rebuild):", err);
            }
          } else if (type === "ice-candidate") {
            const pc = p2pConnectionsRef.current.get(fromPeerId);
            const candGen = (payload as { gen?: number }).gen;
            const pcGen = pc ? pcGenRef.current.get(pc) : undefined;
            // From an older negotiation than the current connection → stale, drop it.
            if (candGen !== undefined && pcGen !== undefined && candGen < pcGen) return;
            const matches = candGen === undefined || pcGen === undefined || candGen === pcGen;
            if (pc?.remoteDescription && matches) {
              const { gen: _g, ...cand } = payload as RTCIceCandidateInit & { gen?: number };
              void _g;
              await pc
                .addIceCandidate(new RTCIceCandidate(cand))
                .catch((err) => console.warn("[p2p] addIceCandidate failed:", err));
            } else {
              // No remote description yet (its offer/answer is still being
              // processed) — addIceCandidate would throw and lose the
              // candidate. Queue it; flushed right after setRemoteDescription.
              const pending = pendingCandidatesRef.current.get(fromPeerId) ?? [];
              pending.push(payload as RTCIceCandidateInit);
              pendingCandidatesRef.current.set(fromPeerId, pending);
            }
          }
        },
      );

      // Switch to SFU (3+ peers)
      socket.on(
        "switch-to-sfu",
        ({ rtpCapabilities }: { rtpCapabilities: Record<string, unknown> }) => {
          console.log("[mode] switching to SFU");
          // Mode flips synchronously (event arrival order = server truth) so
          // other handlers route correctly even while the rebuild is queued.
          modeRef.current = "sfu";
          store.getState().setMode("sfu");
          void runTransition(async () => {
            // Re-assert: with the polling transport several events arrive in one packet and
            // the join continuation could overwrite the mode with a stale one meanwhile.
            modeRef.current = "sfu";
            store.getState().setMode("sfu");
            // Already on a live SFU (e.g. our own join response said "sfu" and
            // this broadcast raced it) — rebuilding would duplicate transports
            // and producers, so peers would hear us twice.
            if (sendTransportRef.current && !sendTransportRef.current.closed) return;
            teardownP2p();
            await setupSfu(rtpCapabilities);
            // The server will send new-producer events for all existing producers after they also set up
          }).catch((err) => {
            console.error("[mode] switch to SFU failed — forcing a rejoin:", err);
            // setupSfu tore everything down on failure: no transports, no P2P, and
            // nothing else re-arms the SFU → deaf and mute until a refresh. A full
            // reconnect re-runs the tested join path.
            if (modeRef.current === "sfu" && socket.connected) {
              forceRejoinRef.current("switch-to-sfu-failed");
            }
          });
        },
      );

      // Switch to P2P (back to 2 peers)
      socket.on("switch-to-p2p", ({ peerIds }: { peerIds: string[] }) => {
        console.log("[mode] switching to P2P");
        // Mode flips synchronously so an offer arriving right behind this
        // event isn't dropped by the p2p-signal handler's mode guard.
        modeRef.current = "p2p";
        store.getState().setMode("p2p");
        void runTransition(async () => {
          modeRef.current = "p2p"; // re-assert (see switch-to-sfu)
          store.getState().setMode("p2p");
          teardownSfu();

          // Re-establish the mesh. Only the lower-id peer initiates; the higher-id
          // peer waits for the offer and builds its side in the p2p-signal handler
          // (same convention as the initial join). Previously BOTH sides called
          // createP2pConnection here, which raced with the incoming offer also
          // creating one — the peer map could end up pointing at the orphaned PC,
          // so ICE candidates went to a dead connection and the call silently
          // dropped on every SFU→P2P switch (stopping a recording, or a caster
          // leaving).
          const myId = socket.id!;
          for (const peerId of peerIds) {
            if (peerId !== myId && myId < peerId) {
              await createP2pConnection(peerId, true);
            }
          }
        }).catch((err) => console.error("[mode] switch to P2P failed:", err));
      });

      // SFU: new producer available
      socket.on(
        "new-producer",
        async ({
          peerId,
          producerId,
          source,
        }: {
          peerId: string;
          producerId: string;
          source?: string;
        }) => {
          if (modeRef.current !== "sfu") return;
          try {
            await consumeProducer(peerId, producerId, source ?? "voice");
          } catch (err) {
            console.error("[sfu] consume failed:", err);
          }
        },
      );

      // A remote peer toggled their mic: reflect it, play a soft cue, and speak
      // it on the polite ARIA region. Unlike other room events this is NOT
      // logged to chat (announce, not announceEvent) — it'd be too noisy.
      socket.on("peer-muted", ({ peerId }: { peerId: string }) => {
        store.getState().setPeerMuted(peerId, true);
        // Coalesced per peer so a peer mashing their mic only blips us once or
        // twice, not on every flip (see surfaceToggle).
        surfaceToggle(`peer:${peerId}`, true, () => {
          playCue(sharedAudioContext, "peer-mute");
        });
      });

      socket.on("peer-unmuted", ({ peerId }: { peerId: string }) => {
        store.getState().setPeerMuted(peerId, false);
        surfaceToggle(`peer:${peerId}`, false, () => {
          playCue(sharedAudioContext, "peer-unmute");
        });
      });

      // A peer started/stopped streaming audio — re-seat so their track is
      // centred (never spatialised) while streaming, then back to their seat.
      socket.on(
        "peer-streaming",
        ({ peerId, streaming }: { peerId: string; streaming: boolean }) => {
          store.getState().setPeerStreaming(peerId, streaming);
          refreshSpatial();
        },
      );

      // A peer turned their camera on/off. ON: their video producer arrives as a
      // separate new-producer(video) event which we consume and render — here we
      // just announce it. OFF: drop their video now (their producer was closed
      // server-side). Announced to the screen reader (Cristian can't see the tile).
      socket.on(
        "peer-camera",
        ({ peerId, on, by }: { peerId: string; on: boolean; by?: string }) => {
          const name = by || store.getState().peers.get(peerId)?.displayName || "";
          if (on) {
            store.getState().announceEvent(m.event_camera_on({ name }));
          } else {
            dropPeerVideo(peerId);
            store.getState().announceEvent(m.event_camera_off({ name }));
          }
        },
      );

      // Incoming chat (including the echo of our own messages): render it, chime
      // a distinct cue, and announce it via the user's chosen channel — a polite
      // or assertive ARIA live region, or the browser's spoken TTS (announceChat
      // reads chatAnnounceMode). Both sent and received messages flow through
      // here (own messages come back as an echo), so both get announced.
      socket.on("chat-message", (msg: ChatMessage) => {
        store.getState().addMessage(msg);
        let announcement = formatMessage(msg, Date.now());
        // First message of the session: tell SR users once that Alt+1..0 reads
        // the recent messages aloud even while the chat panel is closed.
        if (!chatHintGivenRef.current) {
          chatHintGivenRef.current = true;
          announcement += `${META_SEP}${announce_chat_hint()}`;
        }
        store.getState().announceChat(announcement);
        playCue(sharedAudioContext, "message");
      });

      // Resolve once the first connect → join → media setup has completed (or
      // reject if that initial join fails), so callers can flip to "joined".
      try {
        await ready;
      } catch (err) {
        // The initial join failed (connect timeout / join rejected). Close THIS socket: it
        // kept retrying on its own and, once it got through, its connect handler joined
        // the room in the background — a ghost participant the others saw (and sent audio
        // to) while this user was looking at the error screen.
        netListenersCleanupRef.current?.();
        netListenersCleanupRef.current = null;
        socket.removeAllListeners();
        socket.disconnect();
        if (socketRef.current === socket) socketRef.current = null;
        throw err;
      }

      // No-mic mode: UI reflects listen/chat-only state via store flag.
    },
    [
      emit,
      consumeProducer,
      setupSfu,
      createP2pConnection,
      connectMicToGraph,
      ensureOutGraph,
      teardownP2p,
      teardownSfu,
      surfaceToggle,
      runTransition,
      flushPendingCandidates,
      applyMicMonitor,
      refreshSpatial,
      applyAmbience,
      dropPeerVideo,
      startMediaWatchdog,
      getSelectedMicStream,
      effectiveGain,
      reassertMuteState,
      store,
    ],
  );

  const mute = useCallback(async () => {
    // Silence the mic track in the outgoing graph.
    const track = localStreamRef.current?.getAudioTracks()[0];
    if (track) track.enabled = false;

    // When extra audio (secondary device, audio share, or file stream) is mixed
    // into the same voice producer as the mic, pausing that producer would silence
    // it too.  Instead we signal muted state via set-mute-state (which broadcasts
    // peer-muted without touching the producer) and leave the producer running.
    const outDestHasExtraAudio = () =>
      (store.getState().secondaryEnabled && !!outGraphRef.current?.secondarySource) ||
      store.getState().isSharingAudio ||
      store.getState().fileStreamName != null;
    if (outDestHasExtraAudio()) {
      await emit("set-mute-state", { muted: true }).catch(() => {});
    } else {
      if (modeRef.current === "sfu" && producerRef.current) producerRef.current.pause();
      await emit("producer-pause", {}).catch(() => {});
    }
    store.getState().setMuted(true);
    // Coalesced so mashing mute doesn't spam the cue (see surfaceToggle).
    surfaceToggle("mic", true, () => {
      playCue(sharedAudioContext, "mute");
    });
  }, [emit, store, surfaceToggle]);

  const unmute = useCallback(async () => {
    const track = localStreamRef.current?.getAudioTracks()[0];
    if (track) track.enabled = true;

    const outDestHasExtraAudio = () =>
      (store.getState().secondaryEnabled && !!outGraphRef.current?.secondarySource) ||
      store.getState().isSharingAudio ||
      store.getState().fileStreamName != null;
    if (outDestHasExtraAudio()) {
      // Muted BEFORE the share/file started → the producer is still paused; resume it or
      // nobody hears the voice nor the music.
      if (modeRef.current === "sfu" && producerRef.current?.paused) {
        producerRef.current.resume();
        await emit("producer-resume", {}).catch(() => {});
      }
      await emit("set-mute-state", { muted: false }).catch(() => {});
    } else {
      if (modeRef.current === "sfu" && producerRef.current) producerRef.current.resume();
      await emit("producer-resume", {}).catch(() => {});
    }
    store.getState().setMuted(false);
    surfaceToggle("mic", false, () => {
      playCue(sharedAudioContext, "unmute");
    });
  }, [emit, store, surfaceToggle]);

  const toggleMute = useCallback(async () => {
    if (store.getState().isMuted) await unmute();
    else await mute();
  }, [mute, unmute, store]);

  const toggleDeafen = useCallback(() => {
    store.getState().setDeafened(!store.getState().isDeafened);
    // Recompute every peer's gain so un-deafen restores per-peer volume
    // instead of resetting everyone to 1.
    const now = sharedAudioContext.currentTime;
    for (const [peerId, peerAudio] of peerAudiosRef.current) {
      peerAudio.gainNode.gain.setTargetAtTime(effectiveGain(peerId), now, GAIN_RAMP);
    }
  }, [store, effectiveGain]);

  // "Silenciar altavoces": just flip the flag — the effect above drives the graph.
  // Local-only (others don't need to know), so a bare transient announce, not an
  // announceEvent logged to the room's chat.
  const toggleSpeakers = useCallback(() => {
    const next = !store.getState().speakersMuted;
    store.getState().setSpeakersMuted(next);
    store.getState().announce(next ? m.announce_speakers_muted() : m.announce_speakers_unmuted());
  }, [store]);

  const setPeerVolume = useCallback(
    (peerId: string, volume: number) => {
      store.getState().setPeerVolume(peerId, volume);
      const peerAudio = peerAudiosRef.current.get(peerId);
      if (peerAudio) {
        peerAudio.gainNode.gain.setTargetAtTime(
          effectiveGain(peerId),
          sharedAudioContext.currentTime,
          GAIN_RAMP,
        );
      }
    },
    [store, effectiveGain],
  );

  // --- Audio share: cast system/tab audio mixed into outDest (voice track) ---
  // The shared audio connects directly into outDest so it travels on the
  // existing voice track — no separate producer, no SFU pin.
  const detachSharedAudio = useCallback(() => {
    const g = outGraphRef.current;
    g?.displaySource?.disconnect();
    if (g) {
      g.displaySource = null;
    }
    displayStreamRef.current?.getTracks().forEach((t) => t.stop());
    displayStreamRef.current = null;
  }, []);

  const stopAudioShare = useCallback(async () => {
    if (!store.getState().isSharingAudio) return;
    // Detach the shared-audio nodes (disconnects displaySource, stops display tracks).
    detachSharedAudio();
    store.getState().setSharingAudio(false);
    // Local feedback.
    playCue(sharedAudioContext, "share-stop");
  }, [store, detachSharedAudio]);

  const startAudioShare = useCallback(async () => {
    if (store.getState().isSharingAudio) return;
    if (!localStreamRef.current) return;

    // Chrome requires `video: true` to expose system/tab audio. We discard
    // the video track immediately — we only want the audio.
    let displayStream: MediaStream;
    try {
      displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          // Exclude this page's own playback (the other participants) from
          // system-audio capture, so they don't get looped back and doubled.
          // Chrome 140+ on Windows/macOS; ignored elsewhere.
          restrictOwnAudio: true,
        } as MediaTrackConstraints,
      });
    } catch {
      // User cancelled the picker, or the browser refused
      return;
    }

    const audioTracks = displayStream.getAudioTracks();
    if (audioTracks.length === 0) {
      displayStream.getTracks().forEach((t) => t.stop());
      alert(
        'No audio was shared. When choosing what to share, tick "Share system audio" (entire screen) or "Share tab audio" (Chrome tab). On Firefox/Safari this is not supported.',
      );
      return;
    }

    // Discard the video track — we don't need to send any video
    displayStream.getVideoTracks().forEach((t) => t.stop());

    // Mix the shared audio directly into outDest (the voice track) so it
    // travels on the existing P2P/SFU track — no separate producer, no SFU pin,
    // no duck gain (manual volume / caster handle ducking elsewhere).
    const g = ensureOutGraph();
    const displaySource = sharedAudioContext.createMediaStreamSource(new MediaStream(audioTracks));
    displaySource.connect(g.outDest);
    // Optionally also play it out your selected playback device so you hear it
    // where you listen (the live effect keeps this in sync when toggled).
    if (store.getState().shareMonitor) displaySource.connect(masterMute);
    g.displaySource = displaySource;
    displayStreamRef.current = displayStream;

    // Fire when the user hits the browser's "Stop sharing" UI
    audioTracks[0].addEventListener("ended", () => {
      stopAudioShare();
    });

    store.getState().setSharingAudio(true);

    // Local feedback.
    playCue(sharedAudioContext, "share-start");
  }, [store, ensureOutGraph, stopAudioShare]);

  const toggleAudioShare = useCallback(async () => {
    if (store.getState().isSharingAudio) await stopAudioShare();
    else await startAudioShare();
  }, [store, startAudioShare, stopAudioShare]);

  // --- Camera (opt-in video) ---
  // Turning the camera ON: acquire it (inside this click, so Safari/iOS prompts),
  // tell the server (which forces the room onto the SFU), and produce the track —
  // right away if we're already on the SFU, otherwise the switch-to-SFU rebuild
  // produces it (ensureVideoProducer in setupSfu). Turning OFF: close the producer,
  // stop the camera, and tell the server (which closes it for the others too and
  // may drop the room back to P2P). Default off; only this button turns it on.
  // Acquire the camera on the given facing ("user" = front, "environment" = rear).
  // facingMode is `ideal` so a device with only one camera never fails — it just keeps
  // the one it has. Reflects an OS/browser stop as "camera off".
  const acquireCameraStream = useCallback(
    async (facing: "user" | "environment"): Promise<MediaStream> => {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 24 },
          facingMode: facing,
        },
        audio: false,
      });
      stream.getVideoTracks()[0]?.addEventListener("ended", () => {
        if (store.getState().cameraOn) void toggleCameraRef.current?.();
      });
      return stream;
    },
    [store],
  );

  const toggleCamera = useCallback(async () => {
    if (store.getState().cameraOn) {
      videoProducerRef.current?.close();
      videoProducerRef.current = null;
      cameraStreamRef.current?.getTracks().forEach((t) => t.stop());
      cameraStreamRef.current = null;
      store.getState().setLocalVideo(null);
      socketRef.current?.emit("set-camera", { on: false });
      store.getState().announceEvent(m.event_camera_off_self());
      playCue(sharedAudioContext, "share-stop");
      return;
    }
    let stream: MediaStream;
    try {
      stream = await acquireCameraStream(store.getState().cameraFacing);
    } catch (err) {
      console.warn("[camera] getUserMedia failed:", err);
      store.getState().announce(m.camera_error());
      return;
    }
    cameraStreamRef.current = stream;
    store.getState().setLocalVideo(stream); // self-view + cameraOn=true
    socketRef.current?.emit("set-camera", { on: true }); // forces the room to SFU
    await ensureVideoProducer(); // produces now if already SFU; else setupSfu will
    store.getState().announceEvent(m.event_camera_on_self());
    playCue(sharedAudioContext, "share-start");
  }, [store, ensureVideoProducer, acquireCameraStream]);
  // Stable ref so the track-"ended" listener can call the latest toggleCamera.
  toggleCameraRef.current = toggleCamera;

  // Flip between the front and rear phone cameras WITHOUT dropping the call: re-acquire on
  // the other facing and swap the track into the live producer (replaceTrack — no
  // renegotiation, since video is SFU). No-op unless the camera is already on. If the flip
  // fails (device has only one camera, or it's busy), we keep the current camera.
  const flipCamera = useCallback(async () => {
    if (!store.getState().cameraOn) return;
    const next = store.getState().cameraFacing === "user" ? "environment" : "user";
    let stream: MediaStream;
    try {
      stream = await acquireCameraStream(next);
    } catch (err) {
      console.warn("[camera] flip failed:", err);
      store.getState().announce(m.camera_error());
      return;
    }
    const newTrack = stream.getVideoTracks()[0] ?? null;
    const prod = videoProducerRef.current;
    if (prod && !prod.closed && newTrack) {
      try {
        await prod.replaceTrack({ track: newTrack });
      } catch (err) {
        console.warn("[camera] replaceTrack on flip failed:", err);
      }
    }
    const old = cameraStreamRef.current;
    cameraStreamRef.current = stream;
    store.getState().setCameraFacing(next);
    store.getState().setLocalVideo(stream); // update the self-view to the new camera
    old?.getTracks().forEach((t) => t.stop());
    store.getState().announce(next === "user" ? m.camera_front() : m.camera_rear());
  }, [store, acquireCameraStream]);

  // --- File streaming: stream a local audio file into the call as a SEPARATE
  // stereo "file" producer. Independent of the audio share; the file is decoded
  // by one of two persistent <audio> slots whose Web Audio source feeds its own
  // destination (produced) and the local speakers (monitored). Like a share it
  // forces SFU and is auto-tapped by recording/streaming server-side. ---

  // Build the two persistent file slots lazily (called once per session, on
  // first file start). Each slot: createMediaElementSource once, xfadeGain once,
  // connected source → xfadeGain → fileVolumeGain → outDest. Active slot
  // xfadeGain = 1, idle = 0. The file mixes into the voice track directly;
  // no separate producer or duck gain on the sent path.
  // The single "streamer volume" node: files, URL streams and TV all feed it, and
  // it feeds outDest (room) + the local monitor. Created lazily, once.
  const ensureFileVolumeGain = useCallback(
    (g: NonNullable<typeof outGraphRef.current>) => {
      if (!g.fileVolumeGain) {
        g.fileVolumeGain = sharedAudioContext.createGain();
        g.fileVolumeGain.gain.value = store.getState().fileVolume;
        g.fileVolumeGain.connect(g.outDest);
        // Local monitor: the streamer hears the file through the SAME volume node
        // that feeds the room, so lowering "volume for all" lowers it for the
        // streamer too (and the crossfade is audible locally). One shared
        // connection on the volume node — no per-slot source → destination wires.
        g.fileVolumeGain.connect(masterMute);
        // Also feed the ambience reverb, so the music you play is heard "in" the
        // room's space too (wet return handled by reverbWet; dry until picked).
        g.fileVolumeGain.connect(g.reverbInput);
      }
      return g.fileVolumeGain;
    },
    [store],
  );

  const ensureFileSlots = useCallback(
    (g: NonNullable<typeof outGraphRef.current>) => {
      if (g.fileSlots) return g.fileSlots;

      // Ensure the shared volume node is ready before wiring slots into it.
      ensureFileVolumeGain(g);

      const makeSlot = (active: boolean): FileSlot => {
        const audioEl = new Audio();
        (audioEl as unknown as Record<string, boolean>).playsInline = true;
        const source = sharedAudioContext.createMediaElementSource(audioEl);
        const xfadeGain = sharedAudioContext.createGain();
        xfadeGain.gain.value = active ? 1 : 0;
        source.connect(xfadeGain);
        xfadeGain.connect(g.fileVolumeGain!);
        return { audioEl, source, xfadeGain, abortCtrl: null, objectUrl: null };
      };

      g.fileSlots = [makeSlot(true), makeSlot(false)];
      return g.fileSlots;
    },
    [ensureFileVolumeGain],
  );

  // Load a new track into a slot: revoke its previous object URL, swap .src,
  // re-bind ended/error with a fresh AbortController. The source node and
  // xfadeGain are untouched (they are permanent). Returns the slot. Tracks
  // always start from the beginning (no resume).
  const loadIntoSlot = useCallback(
    (
      slot: FileSlot,
      src: string,
      objectUrl: string | undefined,
      onEnded: () => void,
      onError: () => void,
    ): FileSlot => {
      // Revoke previous AbortController so stale ended/error don't fire.
      slot.abortCtrl?.abort();
      // Revoke the previous object URL for this slot.
      if (slot.objectUrl) {
        URL.revokeObjectURL(slot.objectUrl);
      }
      slot.objectUrl = objectUrl ?? null;
      slot.audioEl.pause();
      slot.audioEl.src = src;

      const ac = new AbortController();
      slot.abortCtrl = ac;
      slot.audioEl.addEventListener("ended", onEnded, { signal: ac.signal });
      slot.audioEl.addEventListener("error", onError, { signal: ac.signal });
      return slot;
    },
    [],
  );

  const stopFileStream = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (store.getState().fileStreamName == null) return;
      const g = outGraphRef.current;
      // Abort ended/error listeners on both slots before teardown so they
      // cannot re-trigger stopFileStream recursively.
      if (g?.fileSlots) {
        // Use indexed access + local destructuring so the linter doesn't trace
        // mutations back to outGraphRef through a for-of loop variable.
        for (let i = 0; i < 2; i++) {
          const { abortCtrl, audioEl, source, xfadeGain, objectUrl } = g.fileSlots[i]!;
          abortCtrl?.abort();
          audioEl.pause();
          audioEl.src = "";
          if (objectUrl) URL.revokeObjectURL(objectUrl);
          source.disconnect();
          xfadeGain.disconnect();
        }
        g.fileSlots = null;
        g.activeSlot = 0;
      }
      // Tear down a TV channel if one is playing. Keep the element + source node
      // (reused next time); just unload Shaka, pause, and disconnect the source.
      // Awaited (not fire-and-forget) so a fast channel re-switch — which reuses
      // the same tvPlayerRef.current for configure()/load() right after this
      // returns — can't race an in-flight unload().
      if (tvPlayerRef.current) {
        await tvPlayerRef.current.unload().catch(() => {});
      }
      tvAudioRef.current?.pause();
      try {
        tvSourceRef.current?.disconnect();
      } catch {
        /* not connected */
      }
      tvActiveRef.current = false;
      // Tear down series playback (keep the element + source node, reused next time).
      serieAudioRef.current?.pause();
      if (serieAudioRef.current) serieAudioRef.current.src = "";
      try {
        serieSourceRef.current?.disconnect();
      } catch {
        /* not connected */
      }
      if (serieProgressTimerRef.current) {
        clearTimeout(serieProgressTimerRef.current);
        serieProgressTimerRef.current = null;
      }
      serieActiveRef.current = false;
      serieEpisodesRef.current = [];
      serieNameRef.current = null;
      store.getState().clearSerie();
      if (g) {
        g.fileVolumeGain?.disconnect();
        g.fileVolumeGain = null;
      }
      store.getState().setFileStream(null);
      store.getState().setFileStreamPlaying(false);
      store.getState().setPlayerIsUrl(false);
      // Revoke all playlist object URLs to avoid memory leaks. The slot
      // teardown above already revoked the two per-slot objectUrls; here we
      // handle any remaining entries in the playlist that were not yet played.
      const { playlist } = store.getState();
      for (const track of playlist) {
        try {
          URL.revokeObjectURL(track.objectUrl);
        } catch {
          /* best-effort */
        }
      }
      store.getState().setPlaylist([]);
      store.getState().setPlaylistIndex(0);
      shuffleOrderRef.current = [];
      // Cancel any pending stale fade-pause timers so they don't fire after
      // teardown and try to pause a future track.
      for (let i = 0; i < 2; i++) {
        if (fadeTimerRef.current[i as 0 | 1] !== null) {
          clearTimeout(fadeTimerRef.current[i as 0 | 1]!);
          fadeTimerRef.current[i as 0 | 1] = null;
        }
      }
      // File now mixes into the voice track — no server-side pin or producer to
      // close. Play the cue, unless the caller wants a silent teardown (e.g.
      // startTvChannel switching channels).
      if (!opts?.silent) playCue(sharedAudioContext, "share-stop");
    },
    [store],
  );

  // Cross-fade the active file slot OUT and a new track (loaded into the idle
  // slot) IN. Plays the idle slot, ramps idle 0→1 and active 1→0, flips
  // activeSlot, then pauses the old element after the fade. The new track
  // becomes the active stream (`name`); its saved position is restored by name
  // on metadata load. Only gain values change — the fileVolumeGain → outDest /
  // monitor chain is untouched, so there is no producer/SFU flicker. Shared by
  // playTrack (playlist navigation) and startFileSource (a fresh pick while
  // something is already playing) so both fade instead of cutting.
  const crossfadeTo = useCallback(
    async (
      g: NonNullable<typeof outGraphRef.current>,
      src: string,
      name: string,
      objectUrl: string | undefined,
      onEnded: () => void,
    ) => {
      const slots = ensureFileSlots(g);
      const activeIdx = g.activeSlot;
      const idleIdx: 0 | 1 = activeIdx === 0 ? 1 : 0;
      const idleSlot = slots[idleIdx]!;
      const activeSlotNode = slots[activeIdx]!;

      // Invalidate any pending fade-pause timer for the IDLE slot before we load
      // and play a new track in it. On a rapid skip the previous crossfade may
      // have scheduled a 5τ "pause the old element" timer targeting this very
      // slot; without bumping its generation that stale timer would fire and
      // pause the NEW track a few seconds in (the "plays then goes silent" bug).
      fadeGenRef.current[idleIdx] = (fadeGenRef.current[idleIdx]! + 1) & 0xffff;
      if (fadeTimerRef.current[idleIdx] !== null) {
        clearTimeout(fadeTimerRef.current[idleIdx]!);
        fadeTimerRef.current[idleIdx] = null;
      }

      // Load the idle slot (abort old ended/error, swap .src). Source node and
      // xfadeGain are permanent. objectUrl is undefined for playlist-owned URLs
      // (bulk-revoked on stop) so revisiting an earlier track still has a live URL.
      // The track starts from the beginning (no resume).
      loadIntoSlot(idleSlot, src, objectUrl, onEnded, () => void stopFileStream());

      // Start the idle slot at gain 0; the ramp brings it up.
      idleSlot.xfadeGain.gain.setValueAtTime(0, sharedAudioContext.currentTime);
      try {
        await idleSlot.audioEl.play();
      } catch {
        /* autoplay refused; the user can press play */
      }

      // Ramp: idle slot 0→1, active slot 1→0 over ~3 s (XFADE_TAU time-constant).
      const now = sharedAudioContext.currentTime;
      idleSlot.xfadeGain.gain.setTargetAtTime(1, now, XFADE_TAU);
      activeSlotNode.xfadeGain.gain.setTargetAtTime(0, now, XFADE_TAU);

      // Flip activeSlot immediately so new ended events bind to the right slot.
      g.activeSlot = idleIdx;

      // Pause the old-active element after the fade completes (5×τ ≈ 99.3%). A
      // generation counter makes a rapid re-fade on the same slot cancel this
      // stale pause (otherwise it would pause the NEW track loaded into the slot
      // while this timer was pending).
      const oldActive = activeSlotNode;
      const oldActiveIdx = activeIdx;
      fadeGenRef.current[oldActiveIdx] = (fadeGenRef.current[oldActiveIdx]! + 1) & 0xffff;
      const capturedGen = fadeGenRef.current[oldActiveIdx]!;
      if (fadeTimerRef.current[oldActiveIdx] !== null) {
        clearTimeout(fadeTimerRef.current[oldActiveIdx]!);
        fadeTimerRef.current[oldActiveIdx] = null;
      }
      fadeTimerRef.current[oldActiveIdx] = window.setTimeout(
        () => {
          fadeTimerRef.current[oldActiveIdx] = null;
          if (fadeGenRef.current[oldActiveIdx] !== capturedGen) return;
          oldActive.audioEl.pause();
        },
        XFADE_TAU * 5 * 1000,
      );

      store.getState().setFileStream(name);
      store.getState().setFileStreamPlaying(true);
    },
    [store, ensureFileSlots, loadIntoSlot, stopFileStream],
  );

  const startFileSource = useCallback(
    async (src: string, name: string, objectUrl?: string) => {
      const g = ensureOutGraph();
      resumeSharedContext();

      // If a TV channel is the current source, tear it down first (its audio
      // can't cross-fade — it's a live Shaka stream), so this starts fresh, not
      // alongside.
      if (tvActiveRef.current) await stopFileStream({ silent: true });
      if (serieActiveRef.current) await stopFileStream({ silent: true });

      const firstStart = store.getState().fileStreamName == null;

      // Build (or reuse) the two persistent slots and the shared chain
      // (slots → xfadeGain → fileVolumeGain → outDest + local monitor).
      const slots = ensureFileSlots(g);

      // Something is already playing → cross-fade the new track in (fade the
      // current one out) instead of cutting it. Single track, so it ends → stop.
      if (!firstStart) {
        await crossfadeTo(g, src, name, objectUrl, () => void stopFileStream());
        return;
      }

      // First start: nothing is playing — load straight into the active slot.
      const slotIdx = g.activeSlot;
      const slot = slots[slotIdx];

      loadIntoSlot(
        slot,
        src,
        objectUrl,
        () => void stopFileStream(),
        () => void stopFileStream(),
      );

      // Active slot xfadeGain = 1; idle slot remains at 0.
      slot.xfadeGain.gain.value = 1;
      slots[slotIdx === 0 ? 1 : 0].xfadeGain.gain.value = 0;

      store.getState().setFileStream(name);
      try {
        await slot.audioEl.play();
        store.getState().setFileStreamPlaying(true);
      } catch {
        // Autoplay refused (rare — we're in a user gesture); land paused so the
        // window's play button can start it.
        store.getState().setFileStreamPlaying(false);
      }

      // File mixes into the voice track (outDest) — no SFU pin, no separate
      // producer. Play the cue.
      playCue(sharedAudioContext, "share-start");
    },
    [store, ensureOutGraph, ensureFileSlots, loadIntoSlot, stopFileStream, crossfadeTo],
  );

  const startUrlStream = useCallback(
    async (rawUrl: string) => {
      const url = new URL(rawUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Invalid URL");
      const name = decodeURIComponent(
        url.pathname.split("/").filter(Boolean).pop() ?? url.hostname,
      );
      // Mark URL-stream mode so the player shows only the volume control.
      store.getState().setPlayerIsUrl(true);
      await startFileSource(`/api/audio-proxy?url=${encodeURIComponent(url.href)}`, name);
    },
    [store, startFileSource],
  );

  // Play a live-TV channel (DASH + ClearKey) through Shaka into a dedicated
  // <audio> element, whose output is routed into fileVolumeGain — same shared
  // node as files/URL streams, so TV never gets its own producer or SFU pin.
  const startTvChannel = useCallback(
    async (channel: Channel) => {
      const g = ensureOutGraph();
      resumeSharedContext();

      // One streamer source at a time — stop whatever's playing (silent: switching
      // channels shouldn't chime).
      await stopFileStream({ silent: true });

      const fvg = ensureFileVolumeGain(g);

      try {
        // Lazy-load Shaka the first time TV is used (keeps it out of the main bundle).
        const shaka = (await import("shaka-player")).default;
        shaka.polyfill.installAll();
        if (!shaka.Player.isBrowserSupported()) {
          store.getState().announce(m.tv_unsupported());
          throw new Error("unsupported");
        }

        // Dedicated <audio> + Web Audio source, made once and reused.
        if (!tvAudioRef.current) {
          const el = new Audio();
          (el as unknown as Record<string, boolean>).playsInline = true;
          el.crossOrigin = "anonymous";
          tvAudioRef.current = el;
          tvSourceRef.current = sharedAudioContext.createMediaElementSource(el);
        }
        tvSourceRef.current!.connect(fvg);

        if (!tvPlayerRef.current) {
          tvPlayerRef.current = new shaka.Player(tvAudioRef.current);
        }
        const player = tvPlayerRef.current;
        const clearKeys = parseClearKey(channel.key);
        // Audio only: restrict video (maxHeight 0) so Shaka picks the audio-only
        // variant and never downloads the video track — we play into an <audio>
        // element and re-broadcast to the room, so the video would be pure waste.
        player.configure({
          drm: clearKeys ? { clearKeys } : {},
          restrictions: { maxHeight: 0 },
        });
        await player.load(channel.url);
        await tvAudioRef.current.play().catch(() => {});

        // TV is now the active streamer source — startFileSource/startPlaylist
        // check this to force a clean teardown before starting (TV can't cross-fade).
        tvActiveRef.current = true;

        store.getState().setFileStream(channel.nombre);
        store.getState().setPlayerIsUrl(true);
        store.getState().setFileStreamPlaying(true);
      } catch (err) {
        // Clean up the half-established TV path so a later stopFileStream doesn't skip it.
        try {
          tvSourceRef.current?.disconnect();
        } catch {
          /* not connected */
        }
        try {
          await tvPlayerRef.current?.unload();
        } catch {
          /* nothing loaded */
        }
        tvAudioRef.current?.pause();
        tvActiveRef.current = false;
        // If this was the unsupported case we already announced; otherwise announce a generic error.
        if (!(err instanceof Error && err.message === "unsupported")) {
          store.getState().announce(m.tv_play_error());
        }
        throw err; // let the dialog react too
      }
    },
    [ensureOutGraph, ensureFileVolumeGain, stopFileStream, store],
  );

  // Save the current position, debounced (called from timeupdate + pause).
  const saveSerieProgress = useCallback(() => {
    const name = serieNameRef.current;
    const el = serieAudioRef.current;
    if (!name || !el) return;
    if (serieProgressTimerRef.current) clearTimeout(serieProgressTimerRef.current);
    serieProgressTimerRef.current = setTimeout(() => {
      saveProgress(name, { episode: serieIndexRef.current, time: el.currentTime });
    }, 1000);
  }, []);

  // timeupdate: detect which episode currentTime is in; on change, update the
  // store (selectors + season) and announce the new episode title.
  const onSerieTimeUpdate = useCallback(() => {
    const el = serieAudioRef.current;
    const episodes = serieEpisodesRef.current;
    if (!el || !episodes.length) return;
    const idx = episodeIndexAt(episodes, el.currentTime);
    if (idx !== serieIndexRef.current) {
      serieIndexRef.current = idx;
      const ep = episodes[idx]!;
      store.getState().setSerieEpisode(idx, ep.tn);
      store.getState().announce(ep.titulo);
    }
    saveSerieProgress();
  }, [store, saveSerieProgress]);

  const startSerie = useCallback(
    async (serie: Serie) => {
      const g = ensureOutGraph();
      resumeSharedContext();
      await stopFileStream({ silent: true });
      const fvg = ensureFileVolumeGain(g);

      const episodes = flattenEpisodes(serie);
      if (!episodes.length) {
        store.getState().announce(m.serie_empty());
        return;
      }

      // Resume from saved progress if the entry is well-formed and the episode
      // still exists (loadProgress isn't shape-validated — a malformed time/
      // episode must not flow into el.currentTime, which would throw).
      const prog = loadProgress()[serie.nombre];
      const resumable =
        !!prog &&
        Number.isInteger(prog.episode) &&
        Number.isFinite(prog.time) &&
        !!episodes[prog.episode];
      const idx = resumable ? prog.episode : 0;
      const startTime = resumable ? prog.time : episodes[idx]!.inicio / 1000;

      try {
        if (!serieAudioRef.current) {
          const el = new Audio();
          (el as unknown as Record<string, boolean>).playsInline = true;
          el.crossOrigin = "anonymous";
          el.addEventListener("timeupdate", () => onSerieTimeUpdate());
          // `play`/`pause` are the single source of truth for fileStreamPlaying
          // while a series is active — every path that starts/stops playback
          // (toggle, episode seek, next/prev/restart) routes through el.play()/
          // el.pause(), so listening here keeps the footer button + Alt+K state
          // correct without every call site having to set it explicitly.
          el.addEventListener("play", () => store.getState().setFileStreamPlaying(true));
          el.addEventListener("pause", () => {
            saveSerieProgress();
            store.getState().setFileStreamPlaying(false);
          });
          el.addEventListener("ended", () => store.getState().setFileStreamPlaying(false));
          serieAudioRef.current = el;
          serieSourceRef.current = sharedAudioContext.createMediaElementSource(el);
        }
        serieSourceRef.current!.connect(fvg);

        serieEpisodesRef.current = episodes;
        serieIndexRef.current = idx;
        serieNameRef.current = serie.nombre;

        const el = serieAudioRef.current;
        el.src = serieAudioSrc(serie.enlace);
        const seek = () => {
          el.currentTime = startTime;
          el.play().catch(() => {});
        };
        el.addEventListener("canplay", seek, { once: true });
        el.load();

        serieActiveRef.current = true;
        store.getState().setSerie({
          name: serie.nombre,
          episodes,
          seasons: seasonsOf(serie),
          index: idx,
          season: episodes[idx]!.tn,
        });
        store.getState().setFileStream(serie.nombre);
        store.getState().setPlayerIsUrl(false);
        store.getState().setFileStreamPlaying(true);
      } catch (err) {
        try {
          serieSourceRef.current?.disconnect();
        } catch {
          /* not connected */
        }
        serieAudioRef.current?.pause();
        serieActiveRef.current = false;
        store.getState().announce(m.serie_play_error());
        throw err;
      }
    },
    [
      ensureOutGraph,
      ensureFileVolumeGain,
      stopFileStream,
      store,
      onSerieTimeUpdate,
      saveSerieProgress,
    ],
  );

  const serieSeekEpisode = useCallback(
    (index: number) => {
      const el = serieAudioRef.current;
      const episodes = serieEpisodesRef.current;
      const ep = episodes[index];
      if (!el || !ep) return;
      serieIndexRef.current = index;
      store.getState().setSerieEpisode(index, ep.tn);
      el.currentTime = ep.inicio / 1000;
      el.play().catch(() => {});
      store.getState().announce(ep.titulo);
    },
    [store],
  );

  const serieNextEpisode = useCallback(() => {
    const i = serieIndexRef.current;
    if (i < serieEpisodesRef.current.length - 1) serieSeekEpisode(i + 1);
  }, [serieSeekEpisode]);

  const seriePrevEpisode = useCallback(() => {
    const i = serieIndexRef.current;
    if (i > 0) serieSeekEpisode(i - 1);
  }, [serieSeekEpisode]);

  const serieRestartEpisode = useCallback(() => {
    serieSeekEpisode(serieIndexRef.current);
  }, [serieSeekEpisode]);

  const serieSelectSeason = useCallback(
    (numero: number) => {
      const i = serieEpisodesRef.current.findIndex((e) => e.tn === numero);
      if (i >= 0) serieSeekEpisode(i);
    },
    [serieSeekEpisode],
  );

  // --- Folder playlist: crossfade-based track navigation ---

  // Fisher-Yates shuffle returning a new array of indices [0..len-1].
  const shuffleIndices = (len: number): number[] => {
    const arr = Array.from({ length: len }, (_, i) => i);
    for (let i = len - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j]!, arr[i]!];
    }
    return arr;
  };

  // Cross-fade to a track by playlist index. Delegates the slot/ramp mechanics
  // to crossfadeTo; here we just resolve the index, set it, and build the
  // playlist-aware auto-advance ended handler.
  const playTrack = useCallback(
    async (index: number) => {
      const state = store.getState();
      const { playlist } = state;
      if (playlist.length === 0 || index < 0 || index >= playlist.length) return;
      const track = playlist[index]!;

      state.setPlaylistIndex(index);

      const g = ensureOutGraph();
      resumeSharedContext();

      // The ended handler for this track. Uses playTrackRef so the closure
      // always calls the latest version of playTrack without a forward-reference
      // lint error (playTrack hasn't been returned yet when this function runs).
      const onEnded = () => {
        const s = store.getState();
        const repeat: PlayerRepeat = s.playerRepeat;
        const pt = playTrackRef.current;
        if (!pt) return;
        if (repeat === "one") {
          void pt(s.playlistIndex);
        } else {
          // Determine the next track index (respecting shuffle).
          const pl = s.playlist;
          if (pl.length === 0) return;
          let nextIdx: number;
          if (s.playerShuffle) {
            const order = shuffleOrderRef.current;
            const pos = order.indexOf(s.playlistIndex);
            if (pos < 0 || pos >= order.length - 1) {
              // At the end of shuffled order.
              if (repeat === "all") {
                // Rebuild shuffle order and start again.
                const newOrder = shuffleIndices(pl.length);
                shuffleOrderRef.current = newOrder;
                nextIdx = newOrder[0]!;
              } else {
                void stopFileStream();
                return;
              }
            } else {
              nextIdx = order[pos + 1]!;
            }
          } else {
            const cur = s.playlistIndex;
            if (cur >= pl.length - 1) {
              if (repeat === "all") {
                nextIdx = 0;
              } else {
                void stopFileStream();
                return;
              }
            } else {
              nextIdx = cur + 1;
            }
          }
          void pt(nextIdx);
        }
      };

      // Playlist-owned URLs are bulk-revoked in stopFileStream, so pass undefined
      // for objectUrl — letting the slot revoke them here would break playerPrev
      // (the URL would already be gone when revisiting an earlier track).
      await crossfadeTo(g, track.objectUrl, track.name, undefined, onEnded);
    },
    [store, ensureOutGraph, crossfadeTo, stopFileStream],
  );
  // Keep the ref in sync so ended handlers always call the latest playTrack.
  playTrackRef.current = playTrack;

  // playerNext: advance to the next track respecting shuffle and repeat.
  const playerNext = useCallback(() => {
    const state = store.getState();
    const { playlist, playlistIndex, playerShuffle, playerRepeat: repeat } = state;
    if (playlist.length === 0) return;
    let nextIdx: number;
    if (playerShuffle) {
      const order = shuffleOrderRef.current;
      const pos = order.indexOf(playlistIndex);
      if (pos < 0 || pos >= order.length - 1) {
        if (repeat === "all" || repeat === "one") {
          const newOrder = shuffleIndices(playlist.length);
          shuffleOrderRef.current = newOrder;
          nextIdx = newOrder[0]!;
        } else {
          return; // at end, no wrap
        }
      } else {
        nextIdx = order[pos + 1]!;
      }
    } else {
      if (playlistIndex >= playlist.length - 1) {
        if (repeat === "all" || repeat === "one") {
          nextIdx = 0;
        } else {
          return; // at end, no wrap
        }
      } else {
        nextIdx = playlistIndex + 1;
      }
    }
    void playTrack(nextIdx);
  }, [store, playTrack]);

  // playerPrev: go back to the previous track (or restart if near the beginning).
  const playerPrev = useCallback(() => {
    const state = store.getState();
    const { playlist, playlistIndex, playerShuffle } = state;
    if (playlist.length === 0) return;
    let prevIdx: number;
    if (playerShuffle) {
      const order = shuffleOrderRef.current;
      const pos = order.indexOf(playlistIndex);
      prevIdx = pos > 0 ? order[pos - 1]! : order[order.length - 1]!;
    } else {
      prevIdx = playlistIndex > 0 ? playlistIndex - 1 : playlist.length - 1;
    }
    void playTrack(prevIdx);
  }, [store, playTrack]);

  // Toggle shuffle AND rebuild the play order so the change takes effect now.
  // (Before, the order was only built at playlist load, so flipping shuffle
  // mid-playback left a stale sequential order — "next" kept going in sequence.)
  // Turning on: a random order with the current track first, so playback
  // continues and "next" jumps to a random track. Turning off: sequential.
  const togglePlayerShuffle = useCallback(() => {
    const s = store.getState();
    const on = !s.playerShuffle;
    s.setPlayerShuffle(on);
    const len = s.playlist.length;
    if (len === 0) {
      shuffleOrderRef.current = [];
      return;
    }
    if (on) {
      const rest = shuffleIndices(len).filter((i) => i !== s.playlistIndex);
      shuffleOrderRef.current = [s.playlistIndex, ...rest];
    } else {
      shuffleOrderRef.current = Array.from({ length: len }, (_, i) => i);
    }
  }, [store]);

  // Start a playlist from an array of Files. Filters to audio files, builds
  // object URLs, persists the playlist in the store, and starts track 0.
  // A single-file array produces a 1-item playlist.
  // Start (or switch to) a playlist from an ALREADY-ORDERED list of audio files.
  // Builds object URLs, sets the playlist, picks the play order (shuffle/
  // sequential), and starts the first track via playTrack — which cross-fades in
  // if something is already playing, so switching folders/files mid-playback
  // never cuts the current track.
  const startPlaylist = useCallback(
    async (orderedFiles: File[]) => {
      const audioFiles = orderedFiles.filter(
        (f) =>
          f.type.startsWith("audio/") ||
          AUDIO_EXTENSIONS.has(f.name.split(".").pop()?.toLowerCase() ?? ""),
      );
      if (audioFiles.length === 0) return;

      // Local files/folder → not a URL stream (the player shows full controls).
      store.getState().setPlayerIsUrl(false);

      // If a TV channel is the current source, tear it down first (its audio
      // can't cross-fade — it's a live Shaka stream), so this starts fresh, not
      // alongside.
      if (tvActiveRef.current) await stopFileStream({ silent: true });
      if (serieActiveRef.current) await stopFileStream({ silent: true });

      const firstStart = store.getState().fileStreamName == null;
      const oldPlaylist = store.getState().playlist;

      const playlist = audioFiles.map((f) => ({
        name: f.name,
        objectUrl: URL.createObjectURL(f),
        // Folder-relative path (e.g. "Álbum/Disco 1/01 tema.mp3") so the player
        // can render a folder tree; a plain file pick has no webkitRelativePath.
        path: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
      }));
      store.getState().setPlaylist(playlist);

      // Build the navigation order (shuffled or sequential), then start the
      // first track via playTrack — it cross-fades in and binds the
      // playlist-aware auto-advance/ended handler.
      shuffleOrderRef.current = store.getState().playerShuffle
        ? shuffleIndices(playlist.length)
        : Array.from({ length: playlist.length }, (_, i) => i);
      const firstIdx = shuffleOrderRef.current[0]!;

      await playTrack(firstIdx);

      // File mixes into the voice track (outDest) — no SFU pin. Cue on first start.
      if (firstStart) playCue(sharedAudioContext, "share-start");

      // Switched playlists while playing: revoke the OLD playlist's object URLs,
      // but only after the crossfade tail so the still-fading outgoing track is
      // not cut. (The new playlist's URLs are bulk-revoked by stopFileStream.)
      if (!firstStart && oldPlaylist.length > 0) {
        const stale = oldPlaylist.map((t) => t.objectUrl);
        window.setTimeout(
          () => {
            for (const u of stale) {
              try {
                URL.revokeObjectURL(u);
              } catch {
                /* already revoked */
              }
            }
          },
          XFADE_TAU * 5 * 1000 + 500,
        );
      }
    },
    [store, playTrack, stopFileStream],
  );

  // Folder picker fallback (<input webkitdirectory>): order the files by relative
  // path (folder order, subfolders included) then start the playlist.
  const startFolderStream = useCallback(
    async (files: File[]) => {
      const ordered = [...files].sort((a, b) => {
        const pa = (a as File & { webkitRelativePath?: string }).webkitRelativePath ?? a.name;
        const pb = (b as File & { webkitRelativePath?: string }).webkitRelativePath ?? b.name;
        return pa.localeCompare(pb);
      });
      await startPlaylist(ordered);
    },
    [startPlaylist],
  );

  // Play/pause the active streamer. A playing series routes to serieAudioRef
  // (its own <audio> element, separate from the file-slot chain) — otherwise
  // this acts on the active file slot, as before. fileStreamPlaying is kept in
  // sync via the `play`/`pause` listeners wired on each element.
  const toggleFilePlayback = useCallback(() => {
    if (serieActiveRef.current) {
      const el = serieAudioRef.current;
      if (!el) return;
      if (el.paused) void el.play().catch(() => {});
      else el.pause();
      return;
    }
    const g = outGraphRef.current;
    const el = g?.fileSlots?.[g.activeSlot]?.audioEl;
    if (!el) return;
    if (el.paused) {
      void el.play().catch(() => {});
      store.getState().setFileStreamPlaying(true);
    } else {
      el.pause();
      store.getState().setFileStreamPlaying(false);
    }
  }, [store]);

  // Set the source-side file volume for ALL listeners. Persists the value and
  // ramps the fileVolumeGain node live. A short 5 ms time-constant makes it feel
  // immediate — like a radio-console fader — while still being click-safe (a raw
  // setValueAtTime jump would pop, especially on a big Ctrl+arrow step).
  const setPlayerVolume = useCallback(
    (v: number) => {
      store.getState().setFileVolume(v);
      const gain = outGraphRef.current?.fileVolumeGain;
      if (gain) gain.gain.setTargetAtTime(v, sharedAudioContext.currentTime, 0.005);
    },
    [store],
  );

  // Seek the active streamer by `sec` seconds (clamped to [0, duration]). Routes
  // to the series element while a series is active — see toggleFilePlayback.
  const playerSeekBy = useCallback((sec: number) => {
    if (serieActiveRef.current) {
      const el = serieAudioRef.current;
      if (!el) return;
      el.currentTime = Math.min(el.duration || Infinity, Math.max(0, el.currentTime + sec));
      return;
    }
    const g = outGraphRef.current;
    const el = g?.fileSlots?.[g.activeSlot]?.audioEl;
    if (!el) return;
    el.currentTime = Math.min(el.duration || 0, Math.max(0, el.currentTime + sec));
  }, []);

  // Seek the active streamer to an absolute position (clamped to [0, duration]).
  const playerSeekTo = useCallback((sec: number) => {
    if (serieActiveRef.current) {
      const el = serieAudioRef.current;
      if (!el) return;
      el.currentTime = Math.min(el.duration || Infinity, Math.max(0, sec));
      return;
    }
    const g = outGraphRef.current;
    const el = g?.fileSlots?.[g.activeSlot]?.audioEl;
    if (!el) return;
    el.currentTime = Math.min(el.duration || 0, Math.max(0, sec));
  }, []);

  // Toggle play/pause — alias exposed under the brief's name.
  const playerTogglePlay = toggleFilePlayback;

  // Subscribe timeupdate / durationchange / loadedmetadata on the active slot's
  // element so the store stays current. Throttle writes to ~250 ms so React
  // doesn't re-render at 60 fps while seeking. Re-runs whenever the active slot
  // element changes (track swap writes a new audioEl into the slot).
  //
  // We poll via a ref rather than subscribing to audioEl directly, because the
  // slot element is stable for the session — only .src changes. The listeners
  // are lightweight (no allocation; store.setPlayerTime is a zustand setter).
  useEffect(() => {
    let lastWrite = 0;
    let rafId: number | null = null;

    const tick = () => {
      const g = outGraphRef.current;
      const el = serieActiveRef.current
        ? serieAudioRef.current
        : g?.fileSlots?.[g.activeSlot]?.audioEl;
      if (!el) return;
      const now = performance.now();
      if (now - lastWrite >= 250) {
        lastWrite = now;
        store.getState().setPlayerTime(isFinite(el.currentTime) ? el.currentTime : 0);
        store.getState().setPlayerDuration(isFinite(el.duration) ? el.duration : 0);
      }
      rafId = requestAnimationFrame(tick);
    };

    // Only run the loop while we have an active file stream.
    const unsubscribe = useRoomStore.subscribe((s) => {
      if (s.fileStreamName != null && rafId == null) {
        rafId = requestAnimationFrame(tick);
      } else if (s.fileStreamName == null && rafId != null) {
        cancelAnimationFrame(rafId);
        rafId = null;
        store.getState().setPlayerTime(0);
        store.getState().setPlayerDuration(0);
      }
    });

    return () => {
      unsubscribe();
      if (rafId != null) cancelAnimationFrame(rafId);
    };
  }, [store]);

  // --- Recording ---
  // Recording is server-side: the server taps every participant's stream off
  // the SFU. Starting it forces the room out of P2P (the server can't see P2P
  // media). Download happens via /api/recordings/:id/download at any time.
  const startRecording = useCallback(async () => {
    if (store.getState().isRecording) return;
    try {
      const res = await emit<{ recordingId: string }>("start-recording");
      store.getState().setRecording(true, res.recordingId);
      // Local-only confirmation — recording is NOT announced to the room.
      store.getState().announce(announce_recording_on());
    } catch (err) {
      console.error("[recording] failed to start:", err);
      store.getState().announceEvent(announce_recording_failed());
    }
  }, [emit, store]);

  const stopRecording = useCallback(async () => {
    if (!store.getState().isRecording) return;
    try {
      await emit("stop-recording");
    } catch (err) {
      console.error("[recording] failed to stop:", err);
    }
    // Mark stopped locally but keep recordingId so the download link remains
    // until the file expires. Local-only confirmation (not announced to the room).
    store.getState().setRecording(false);
    store.getState().announce(announce_recording_off());
  }, [emit, store]);

  const toggleRecording = useCallback(async () => {
    if (store.getState().isRecording) await stopRecording();
    else await startRecording();
  }, [startRecording, stopRecording, store]);

  // --- Force SFU (Ctrl+Alt+S) ---
  // Pin the room to the SFU (or release it back to automatic P2P/SFU-by-size).
  // Room-wide; the server flips its flag and re-evaluates the transport (so
  // everyone switches). Silent to the room, like recording: only the presser
  // gets a local confirmation; others just adopt the state (see the "force-sfu"
  // handler) so any of them can toggle it too.
  const toggleForceSfu = useCallback(async () => {
    const next = !store.getState().forceSfu;
    try {
      await emit("set-force-sfu", { force: next });
      store.getState().setForceSfu(next);
      store.getState().announce(next ? announce_force_sfu_on() : announce_force_sfu_off());
    } catch (err) {
      console.error("[force-sfu] failed:", err);
    }
  }, [emit, store]);

  // --- Close/open the room (Ctrl+Alt+B) ---
  // Close it so newcomers are ghosted (see the server's join routing): they land
  // in an empty ghost room, never see the real group, and get no message. Silent
  // to the room — only the presser hears a local confirmation. Toggle to reopen.
  const toggleRoomClosed = useCallback(async () => {
    const next = !store.getState().roomClosed;
    try {
      await emit("set-room-closed", { closed: next });
      store.getState().setRoomClosed(next);
      store.getState().announce(next ? announce_room_closed() : announce_room_open());
    } catch (err) {
      console.error("[room-closed] failed:", err);
    }
  }, [emit, store]);

  // Self-admit from a ghost room into the real (closed) room. Ctrl+Alt+B does
  // THIS when we were ghosted (instead of toggling the ghost room): whoever knows
  // the shortcut lets themselves through. The server mints a real-room membership
  // token; we persist it and reconnect, so the rejoin is recognised as a member
  // and routed to the real room. The real room STAYS CLOSED for everyone else.
  const admitToRealRoom = useCallback(async () => {
    const roomName = store.getState().roomName;
    if (!roomName) return;
    try {
      const res = await emit<{ token: string }>("admit-to-room", { roomName });
      try {
        sessionStorage.setItem(`jdh-speak:roomToken:${roomName}`, res.token);
      } catch {
        /* storage blocked — the rejoin below still carries the token in memory
           only if reconnect re-reads it; without storage this can't proceed. */
      }
      store.getState().announce(announce_room_entering());
      // Reconnect: the connect handler rejoins reading the token we just stored,
      // so the server routes us into the real room this time.
      socketRef.current?.disconnect();
      socketRef.current?.connect();
    } catch (err) {
      console.error("[admit] failed:", err);
      store.getState().announce(announce_room_no_admit());
    }
  }, [emit, store]);

  // Change your display name live: persist it, tell the server (which broadcasts
  // peer-renamed to other peers), and reflect it locally.
  const rename = useCallback(
    async (newName: string) => {
      const name = newName
        .trim()
        .replace(/[<>"'&]/g, "")
        .slice(0, 256);
      if (!name) return;
      store.getState().setDisplayName(name);
      await emit("rename", { displayName: name }).catch((err) => {
        console.error("[rename] failed:", err);
      });
    },
    [emit, store],
  );

  // Cycle the room voice bitrate: 128 (original) → 96 → 64 → 32 → 16 → 8 → wrap.
  // Room-wide and shortcut-only — the server broadcasts bitrate-changed back to
  // everyone (us included), which is what actually applies it.
  const cycleRoomBitrate = useCallback(() => {
    const order = [128, 96, 64, 32, 16, 8];
    const idx = order.indexOf(roomBitrateRef.current);
    const next = order[(idx + 1) % order.length] ?? 96;
    void emit("set-bitrate", { kbps: next }).catch(() => {});
  }, [emit]);

  // Diagnostic latency read-out (Ctrl+Alt+L). Measures the REAL numbers from
  // WebRTC stats per participant and announces them on the SR live region, so a
  // blind user gets the figures without the console. Read-only — changes nothing.
  //   red    = network round-trip (candidate-pair currentRoundTripTime)
  //   buffer = our receive jitter buffer (jitterBufferDelay / emittedCount) —
  //            the tunable we set with JITTER_BUFFER_HINT
  //   jitter = inbound-rtp jitter
  //   pérdida = packetsLost / (lost + received)
  // Not shown: the fixed codec + audio-device pipeline (~40–60 ms) that stats
  // can't see; it's the browser floor we can't reduce.
  const announceLatency = useCallback(async () => {
    const peers = store.getState().peers;
    const ms = (s: number | undefined) => (typeof s === "number" ? Math.round(s * 1000) : null);
    const parts: string[] = [];

    const gather = async (peerId: string, getStats: () => Promise<RTCStatsReport>) => {
      const name = peers.get(peerId)?.displayName ?? "?";
      let rtt: number | undefined;
      let jbDelay = 0;
      let jbCount = 0;
      let jitter: number | undefined;
      let lost = 0;
      let recv = 0;
      // Candidate types, to tell a DIRECT path from one relayed through TURN:
      // a relayed pair (either end "relay") roughly doubles the RTT, so it's the
      // first thing to check when the network figure looks too high for direct.
      const candType = new Map<string, string>();
      let pairLocalId: string | undefined;
      let pairRemoteId: string | undefined;
      try {
        const stats = await getStats();
        stats.forEach((r: Record<string, unknown>) => {
          if (r.type === "local-candidate" || r.type === "remote-candidate") {
            candType.set(r.id as string, r.candidateType as string);
          }
          if (
            r.type === "candidate-pair" &&
            r.nominated &&
            typeof r.currentRoundTripTime === "number"
          ) {
            rtt = r.currentRoundTripTime;
            pairLocalId = r.localCandidateId as string;
            pairRemoteId = r.remoteCandidateId as string;
          }
          if (r.type === "remote-inbound-rtp" && typeof r.roundTripTime === "number") {
            rtt = rtt ?? r.roundTripTime;
          }
          if (r.type === "inbound-rtp" && r.kind === "audio") {
            jbDelay = (r.jitterBufferDelay as number) ?? 0;
            jbCount = (r.jitterBufferEmittedCount as number) ?? 0;
            jitter = r.jitter as number;
            lost = (r.packetsLost as number) ?? 0;
            recv = (r.packetsReceived as number) ?? 0;
          }
        });
      } catch {
        return;
      }
      const buffer = jbCount > 0 ? jbDelay / jbCount : undefined;
      const lossPct = lost + recv > 0 ? (lost / (lost + recv)) * 100 : 0;
      const localT = pairLocalId ? candType.get(pairLocalId) : undefined;
      const remoteT = pairRemoteId ? candType.get(pairRemoteId) : undefined;
      // IMPORTANT: in SFU every consumer shares ONE recv transport to the server,
      // so this candidate-pair RTT is OUR leg to the Pi — NOT the path to this
      // peer. With the Pi on the operator's own LAN that reads ~1 ms and looks
      // like near-zero latency, which is a lie: the real mouth-to-ear is this leg
      // PLUS the peer's own leg to the Pi (not visible from here). So in SFU label
      // it honestly as "al servidor". In P2P the pair really is peer-to-peer, so
      // direct/relay is meaningful.
      let path = "";
      if (modeRef.current === "sfu") {
        path = " al servidor";
      } else if (localT || remoteT) {
        path = localT === "relay" || remoteT === "relay" ? " (relay)" : " (directo)";
      }
      parts.push(
        `${name}: red ${ms(rtt) ?? "?"} ms${path}, buffer ${ms(buffer) ?? "?"} ms, ` +
          `jitter ${ms(jitter) ?? "?"} ms, pérdida ${lossPct.toFixed(1)}%`,
      );
    };

    if (modeRef.current === "sfu") {
      for (const [peerId, pa] of peerAudiosRef.current) {
        if (pa.consumer) await gather(peerId, () => pa.consumer!.getStats());
      }
    } else {
      for (const [peerId, pc] of p2pConnectionsRef.current) {
        await gather(peerId, () => pc.getStats());
      }
    }

    store
      .getState()
      .announce(parts.length ? `Latencia. ${parts.join(". ")}` : "No hay conexiones que medir");
  }, [store]);

  // Live mic-gain control: persists the value and ramps the outgoing gain node.
  const setMicGain = useCallback(
    (gain: number) => {
      store.getState().setMicGain(gain);
      const g = outGraphRef.current;
      if (g) {
        g.micGain.gain.setTargetAtTime(gain, sharedAudioContext.currentTime, GAIN_RAMP);
        // The secondary placa rides the same "your volume" level, so its monitor
        // tracks the mic slider just like the primary — and listeners hear it at
        // that level too (monitor == what people receive).
        g.secondaryGain?.gain.setTargetAtTime(gain, sharedAudioContext.currentTime, GAIN_RAMP);
      }
    },
    [store],
  );

  // Send a chat message. Returns why it didn't go out so the caller can keep
  // the text in the box ("empty"/"rate_limited" — never cleared on failure).
  // A blocked send plays the "thunk" cue; the delivered message comes back via
  // the `chat-message` echo, which is what renders/announces/chimes it.
  const sendChatMessage = useCallback(
    async (text: string): Promise<{ ok: boolean; reason?: "empty" | "rate_limited" }> => {
      const trimmed = text.trim();
      if (!trimmed) return { ok: false, reason: "empty" };
      if (!chatLimiterRef.current.tryConsume()) {
        playCue(sharedAudioContext, "thunk");
        return { ok: false, reason: "rate_limited" };
      }
      try {
        await emit("chat-message", { text: trimmed });
        return { ok: true };
      } catch {
        // Server rejected (its budget was also spent via the API, or transient).
        playCue(sharedAudioContext, "thunk");
        return { ok: false, reason: "rate_limited" };
      }
    },
    [emit],
  );

  const leave = useCallback(() => {
    netListenersCleanupRef.current?.();
    netListenersCleanupRef.current = null;
    if (forceRejoinTimerRef.current != null) {
      window.clearTimeout(forceRejoinTimerRef.current);
      forceRejoinTimerRef.current = null;
    }
    forcedRejoinsRef.current = 0;
    // Android: park the context's output for the next call (re-created in its mode).
    resetCallOutputForNextCall();
    stopMediaWatchdog();
    detachSharedAudio();
    teardownP2p();
    teardownSfu();
    // Tear down a live series the same way stopFileStream's series block does,
    // so the .m4b stops buffering, timeupdate stops firing onSerieTimeUpdate
    // (phantom announce / progress writes against the reset store), and the RAF
    // ticker no longer sees serieActiveRef true. Element + source node are kept.
    serieAudioRef.current?.pause();
    if (serieAudioRef.current) serieAudioRef.current.src = "";
    try {
      serieSourceRef.current?.disconnect();
    } catch {
      /* not connected */
    }
    if (serieProgressTimerRef.current) {
      clearTimeout(serieProgressTimerRef.current);
      serieProgressTimerRef.current = null;
    }
    serieActiveRef.current = false;
    serieEpisodesRef.current = [];
    serieNameRef.current = null;
    // Same for a live TV channel (stopFileStream's TV block). Fire-and-forget
    // the Shaka unload — nothing re-uses the player after leave().
    void tvPlayerRef.current?.unload().catch(() => {});
    tvAudioRef.current?.pause();
    try {
      tvSourceRef.current?.disconnect();
    } catch {
      /* not connected */
    }
    tvActiveRef.current = false;
    // Tear down the outgoing graph (nodes live in the shared context, so just
    // disconnect them — the context itself is reused for the next room).
    const g = outGraphRef.current;
    if (g) {
      g.micSource?.disconnect();
      g.micGain.disconnect();
      g.limiter.disconnect();
      g.monitorAir.disconnect();
      g.monitorPanner.disconnect();
      g.displaySource?.disconnect();
      // Tear down both file slots: abort listeners, stop elements, revoke URLs,
      // disconnect source nodes. xfadeGain is disconnected per-slot below;
      // fileVolumeGain is disconnected after the slot loop.
      if (g.fileSlots) {
        // Use indexed access + local destructuring so the linter doesn't trace
        // mutations back to outGraphRef through a for-of loop variable.
        for (let i = 0; i < 2; i++) {
          const { abortCtrl, audioEl, source, xfadeGain, objectUrl } = g.fileSlots[i]!;
          abortCtrl?.abort();
          audioEl.pause();
          audioEl.src = "";
          if (objectUrl) URL.revokeObjectURL(objectUrl);
          source.disconnect();
          xfadeGain.disconnect();
        }
        g.fileSlots = null;
      }
      // Cancel any pending stale fade-pause timers.
      for (let i = 0; i < 2; i++) {
        if (fadeTimerRef.current[i as 0 | 1] !== null) {
          clearTimeout(fadeTimerRef.current[i as 0 | 1]!);
          fadeTimerRef.current[i as 0 | 1] = null;
        }
      }
      g.fileVolumeGain?.disconnect();
      // Secondary device: disconnect nodes and stop the MediaStream tracks.
      g.secondarySource?.disconnect();
      g.secondaryGain?.disconnect();
      g.secondaryStream?.getTracks().forEach((t) => t.stop());
      outGraphRef.current = null;
    }
    // Cancel any pending coalesced mute/duck announcements.
    for (const s of surfaceRef.current.values()) {
      if (s.timer !== null) clearTimeout(s.timer);
    }
    surfaceRef.current.clear();
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    localStreamRef.current = null;
    // Stop the server-down probe — this is a deliberate teardown/leave.
    if (maintTimerRef.current != null) {
      window.clearInterval(maintTimerRef.current);
      maintTimerRef.current = null;
    }
    socketRef.current?.disconnect();
    socketRef.current = null;
    deviceRef.current = null;
    // Revoke any remaining playlist object URLs before reset() clears the array.
    for (const track of store.getState().playlist) {
      try {
        URL.revokeObjectURL(track.objectUrl);
      } catch {
        /* best-effort */
      }
    }
    store.getState().reset();
  }, [teardownP2p, teardownSfu, detachSharedAudio, stopMediaWatchdog, store]);

  useEffect(() => {
    return () => {
      leave();
    };
  }, [leave]);

  return {
    join,
    leave,
    mute,
    unmute,
    toggleMute,
    toggleDeafen,
    toggleSpeakers,
    toggleAudioShare,
    toggleCamera,
    flipCamera,
    startPlaylist,
    startFolderStream,
    startUrlStream,
    startTvChannel,
    startSerie,
    serieSeekEpisode,
    serieNextEpisode,
    seriePrevEpisode,
    serieRestartEpisode,
    serieSelectSeason,
    stopFileStream,
    playTrack,
    playerNext,
    playerPrev,
    togglePlayerShuffle,
    toggleFilePlayback,
    playerTogglePlay,
    playerSeekBy,
    playerSeekTo,
    setPlayerVolume,
    toggleRecording,
    startRecording,
    stopRecording,
    rename,
    cycleRoomBitrate,
    announceLatency,
    setPeerVolume,
    setMicGain,
    sendChatMessage,
    typingTick,
    sendNudge,
    toggleSpatialAudio,
    setSpatialPosition,
    setSpatialAutoAll,
    setAmbience,
    toggleForceSfu,
    toggleRoomClosed,
    admitToRealRoom,
    peerAudiosRef,
  };
}
