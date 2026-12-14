import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { AndrowsKugouClient } from './adb.mjs';
import { LoopbackAudioBridge } from './audio-bridge.mjs';
import { CompanionBridgeServer } from './companion-server.mjs';
import { formatMs } from './krc.mjs';
import { KugouLyricsResolver } from './lyrics-api.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.join(PROJECT_ROOT, '.env'));

const BRIDGE_WS_URL = process.env.BRIDGE_WS_URL || 'wss://mcp.example.com/kugou/bridge/ws';
const BRIDGE_AUTH_TOKEN = process.env.BRIDGE_AUTH_TOKEN || '';
const COMPANION_PORT = Number(process.env.COMPANION_PORT || 18790);
const COMPANION_TOKEN = process.env.COMPANION_TOKEN || '';
const ADB_PATH = process.env.ADB_PATH || undefined;
const AUDIO_PYTHON_PATH = process.env.AUDIO_PYTHON_PATH || undefined;

if (!BRIDGE_AUTH_TOKEN) {
  console.error('Missing required BRIDGE_AUTH_TOKEN environment variable.');
  process.exit(1);
}

const lyricsResolver = new KugouLyricsResolver();
const audioBridge = new LoopbackAudioBridge({ pythonPath: AUDIO_PYTHON_PATH, lyricsResolver });
const companion = new CompanionBridgeServer({
  port: COMPANION_PORT,
  host: '0.0.0.0',
  token: COMPANION_TOKEN,
  lyricsResolver,
});
companion.start();

const adbClient = new AndrowsKugouClient({ adbPath: ADB_PATH });

async function handleNowPlaying(contextLines = 3) {
  const snap = companion.getLiveSnapshot();
  if (snap && snap.listenerConnected && (snap.title || snap.hasSession)) {
    let durationMs = snap.durationMs || null;
    let lyricsWindow = null;
    if (snap.title) {
      const synced = await lyricsResolver.buildSyncedWindow(
        snap.title,
        snap.artist || '',
        snap.positionMs || 0,
        durationMs || 0,
        contextLines
      );
      if (synced) {
        lyricsWindow = synced.window;
        if (!durationMs && synced.decoded.lines.length > 0) {
          durationMs = synced.decoded.lines[synced.decoded.lines.length - 1].endMs;
        }
      }
    }

    return {
      source: 'companion-apk',
      playing: Boolean(snap.playing),
      state: snap.state,
      title: snap.title || null,
      artist: snap.artist || null,
      album: snap.album || null,
      positionMs: snap.positionMs || 0,
      positionText: formatMs(snap.positionMs || 0),
      durationMs,
      durationText: durationMs ? formatMs(durationMs) : null,
      lyrics: lyricsWindow,
    };
  }

  // Fallback 1: Windows WASAPI loopback audio recognition + KRC lyrics sync
  if (audioBridge.isAvailable()) {
    return audioBridge.getNowPlaying(contextLines);
  }

  // Fallback 2: ADB
  return adbClient.getNowPlaying(contextLines);
}

async function handleGetLyrics(params = {}) {
  const snap = companion.getLiveSnapshot();
  const currentTrack =
    snap && snap.title ? snap : audioBridge.getCurrentTrackHint();
  if (currentTrack || params.query) {
    const res = await lyricsResolver.getFullLyrics({
      query: params.query || '',
      currentTrack,
      includeTimestamps: Boolean(params.includeTimestamps),
      includeTranslation: params.includeTranslation !== false,
    });
    if (res.found || currentTrack) return res;
  }
  return adbClient.getLyrics(params);
}

async function handleRecentLyrics(limit = 15) {
  const localRecent = lyricsResolver.listRecent(limit);
  if (localRecent.count > 0 || companion.isConnected() || audioBridge.isAvailable()) {
    return localRecent;
  }
  return adbClient.listRecentLyrics(limit);
}

async function handleControl(command) {
  if (['next', 'previous', 'pause', 'toggle'].includes(command)) {
    audioBridge.invalidate();
  }
  if (companion.isConnected()) {
    return companion.sendCommand(command);
  }
  return adbClient.control(command);
}

async function handleStatus() {
  const compStatus = companion.getStatus();
  return {
    ...compStatus,
    audioRecognitionAvailable: audioBridge.isAvailable(),
    lastRecognizedTrack: audioBridge.getCurrentTrackHint(),
    companionListenPort: COMPANION_PORT,
  };
}

async function handleRpc(action, params = {}) {
  switch (action) {
    case 'status':
      return handleStatus();
    case 'now_playing':
      return handleNowPlaying(params.contextLines ?? 3);
    case 'get_lyrics':
      return handleGetLyrics(params);
    case 'recent_lyrics':
      return handleRecentLyrics(params.limit ?? 15);
    case 'control':
      return handleControl(params.command);
    default:
      throw new Error(`Unknown RPC action: ${action}`);
  }
}

let backoffMs = 1000;

function connect() {
  console.log(`Connecting to cloud relay: ${BRIDGE_WS_URL}`);
  const ws = new WebSocket(BRIDGE_WS_URL, {
    headers: {
      Authorization: `Bearer ${BRIDGE_AUTH_TOKEN}`,
    },
  });

  let heartbeatTimer = null;

  ws.on('open', async () => {
    console.log('Connected to cloud relay.');
    backoffMs = 1000;

    const status = await handleStatus().catch(() => null);
    ws.send(
      JSON.stringify({
        type: 'hello',
        info: {
          hostname: os.hostname(),
          platform: process.platform,
          pid: process.pid,
        },
        snapshot: status,
      })
    );

    heartbeatTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      }
    }, 20000);
  });

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }

    if (msg.type === 'rpc_request' && msg.id && msg.action) {
      try {
        const data = await handleRpc(msg.action, msg.params || {});
        ws.send(JSON.stringify({ type: 'rpc_response', id: msg.id, ok: true, data }));
      } catch (err) {
        ws.send(
          JSON.stringify({
            type: 'rpc_response',
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
    }
  });

  const scheduleReconnect = (reason) => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    console.warn(`Disconnected (${reason}). Reconnecting in ${backoffMs}ms...`);
    setTimeout(connect, backoffMs);
    backoffMs = Math.min(backoffMs * 2, 30000);
  };

  ws.on('close', (code, reason) => scheduleReconnect(`code=${code} ${reason.toString()}`));
  ws.on('error', (err) => {
    console.error('WebSocket error:', err.message);
  });
}

connect();
