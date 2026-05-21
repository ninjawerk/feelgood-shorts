/**
 * Manages a child CosyVoice 2 TTS server (bin/cosyvoice_start.sh) so the
 * user doesn't have to remember to launch it manually before rendering.
 *
 * When TTS_PROVIDER=cosyvoice the feelgood-shorts server spawns this on
 * startup. The child stays alive across renders. If it crashes we restart
 * with exponential backoff. Status is exposed via getStatus() for the
 * /api/tts/status endpoint + the UI badge.
 *
 * Skip launching when TTS_PROVIDER is set to anything else — Edge/Kokoro
 * don't need a server.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';

const SERVER_URL = process.env.COSYVOICE_SERVER_URL || 'http://127.0.0.1:8333';
const HEALTH_PATH = '/health';
const HEALTH_POLL_MS = 5000;
const RESTART_BACKOFF_MS = [2000, 5000, 15000, 30000, 60000];

const state = {
  enabled: false,
  proc: null,
  startedAt: null,
  // 'starting' | 'healthy' | 'unhealthy' | 'stopped' | 'crashed' | 'disabled'
  status: 'disabled',
  modelLoaded: false,
  refLoaded: false,
  lastError: null,
  restartCount: 0,
  // Most recent stderr/stdout snippet, capped — shown in UI when starting fails.
  lastLog: '',
};

function appendLog(chunk) {
  state.lastLog = (state.lastLog + chunk).slice(-2000);
}

async function pingHealth() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2500);
    const res = await fetch(`${SERVER_URL}${HEALTH_PATH}`, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) {
      state.status = 'unhealthy';
      state.modelLoaded = false;
      state.refLoaded = false;
      return false;
    }
    const json = await res.json();
    state.status = 'healthy';
    state.modelLoaded = !!json.model_loaded;
    state.refLoaded = !!json.default_ref_loaded;
    state.lastError = null;
    return true;
  } catch (err) {
    // Server not listening yet, or process gone — only flip to unhealthy
    // if we're past the warm-up window. Status='starting' stays sticky for
    // the first ~60s after spawn.
    if (state.status === 'starting' && Date.now() - state.startedAt < 60_000) {
      return false;
    }
    state.status = 'unhealthy';
    state.modelLoaded = false;
    state.refLoaded = false;
    return false;
  }
}

function spawnChild() {
  // Resolve the wrapper script relative to repo root. cwd is the project
  // root because the main server is launched from there.
  const wrapper = path.resolve('bin/cosyvoice_start.sh');
  const proc = spawn(wrapper, [], { stdio: ['ignore', 'pipe', 'pipe'] });

  state.proc = proc;
  state.startedAt = Date.now();
  state.status = 'starting';
  state.lastLog = '';

  proc.stdout.on('data', (d) => {
    const s = d.toString();
    appendLog(s);
    if (process.env.COSYVOICE_VERBOSE) process.stdout.write(`[cosyvoice] ${s}`);
  });
  proc.stderr.on('data', (d) => {
    const s = d.toString();
    appendLog(s);
    if (process.env.COSYVOICE_VERBOSE) process.stderr.write(`[cosyvoice] ${s}`);
  });

  proc.on('exit', (code, signal) => {
    state.proc = null;
    state.modelLoaded = false;
    state.refLoaded = false;
    if (state.status !== 'stopped') {
      state.status = 'crashed';
      state.lastError = `child exited ${code ?? signal}`;
      console.error(
        `[cosyvoice] child exited ${code ?? signal} — restarting (attempt ${state.restartCount + 1})`
      );
      const delay =
        RESTART_BACKOFF_MS[
          Math.min(state.restartCount, RESTART_BACKOFF_MS.length - 1)
        ];
      state.restartCount++;
      setTimeout(() => {
        if (state.enabled) spawnChild();
      }, delay);
    }
  });

  proc.on('error', (err) => {
    state.lastError = err.message;
    appendLog(`spawn error: ${err.message}\n`);
  });

  console.log(`[cosyvoice] spawned PID ${proc.pid}, wrapper=${wrapper}`);
}

/**
 * Start the manager. Idempotent — calling it twice is a no-op. Should be
 * called once from server.js. Returns immediately; readiness is exposed
 * via getStatus().
 */
export function startCosyVoiceManager() {
  const provider = String(process.env.TTS_PROVIDER || '').toLowerCase();
  if (provider !== 'cosyvoice' && provider !== 'cosy') {
    state.status = 'disabled';
    return;
  }
  if (state.enabled) return;
  state.enabled = true;
  state.restartCount = 0;
  spawnChild();

  // Poll health forever. First few polls land while the model is loading
  // and return false — that's fine, status stays 'starting' until either
  // (a) /health responds OK, or (b) the 60s warmup window expires.
  setInterval(pingHealth, HEALTH_POLL_MS);
}

/**
 * Stop the child. Used for graceful shutdown.
 */
export function stopCosyVoiceManager() {
  state.enabled = false;
  if (state.proc) {
    state.status = 'stopped';
    try {
      state.proc.kill('SIGTERM');
    } catch {}
  }
}

/**
 * Status snapshot for the API + UI. Cheap — just reads in-memory state.
 */
export function getStatus() {
  return {
    enabled: state.enabled,
    status: state.status,
    modelLoaded: state.modelLoaded,
    refLoaded: state.refLoaded,
    refWav: process.env.COSYVOICE_REF_WAV || null,
    serverUrl: SERVER_URL,
    startedAt: state.startedAt,
    lastError: state.lastError,
    lastLog: state.lastLog,
    pid: state.proc?.pid || null,
    restartCount: state.restartCount,
  };
}
