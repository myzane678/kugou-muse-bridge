import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CloudCompanionHandler } from './companion-handler.mjs';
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

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 18789);
const BASE_PATH = (process.env.BASE_PATH || '/kugou').replace(/\/+$/, '');
const MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || '';
const BRIDGE_AUTH_TOKEN = process.env.BRIDGE_AUTH_TOKEN || '';
const COMPANION_TOKEN = process.env.COMPANION_TOKEN || BRIDGE_AUTH_TOKEN;
const RPC_TIMEOUT_MS = Number(process.env.RPC_TIMEOUT_MS || 20000);

if (!MCP_AUTH_TOKEN || !BRIDGE_AUTH_TOKEN) {
  console.error('Missing required MCP_AUTH_TOKEN or BRIDGE_AUTH_TOKEN environment variable.');
  process.exit(1);
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractBearerToken(req, url) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const queryToken = url.searchParams.get('token');
  return queryToken ? queryToken.trim() : '';
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Manages the active Windows Kugou bridge WebSocket session and RPC calls.
 */
class BridgeRelay {
  constructor() {
    this.socket = null;
    this.connectedAt = null;
    this.lastHeartbeatAt = null;
    this.bridgeInfo = null;
    this.lastSnapshot = null;
    this.pending = new Map();
  }

  attach(ws, info) {
    if (this.socket && this.socket !== ws) {
      try {
        this.socket.close(4000, 'Replaced by new bridge connection');
      } catch {}
      this.rejectAllPending('Bridge connection replaced');
    }
    this.socket = ws;
    this.connectedAt = new Date().toISOString();
    this.lastHeartbeatAt = this.connectedAt;
    this.bridgeInfo = info || {};

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      this.lastHeartbeatAt = new Date().toISOString();
      if (msg.type === 'hello') {
        this.bridgeInfo = msg.info || this.bridgeInfo;
        if (msg.snapshot) this.lastSnapshot = msg.snapshot;
      } else if (msg.type === 'snapshot') {
        this.lastSnapshot = msg.snapshot || null;
      } else if (msg.type === 'ping') {
        this.send({ type: 'pong', ts: Date.now() });
      } else if (msg.type === 'rpc_response' && msg.id) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          if (msg.ok) {
            entry.resolve(msg.data);
          } else {
            entry.reject(new Error(msg.error || 'Bridge RPC failed'));
          }
        }
      }
    });

    ws.on('close', () => {
      if (this.socket === ws) {
        this.socket = null;
        this.rejectAllPending('Windows Kugou bridge disconnected');
      }
    });

    ws.on('error', () => {
      if (this.socket === ws) {
        this.socket = null;
        this.rejectAllPending('Windows Kugou bridge socket error');
      }
    });
  }

  rejectAllPending(reason) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  isConnected() {
    return Boolean(this.socket && this.socket.readyState === WebSocket.OPEN);
  }

  send(payload) {
    if (!this.isConnected()) return false;
    this.socket.send(JSON.stringify(payload));
    return true;
  }

  call(action, params = {}, timeoutMs = RPC_TIMEOUT_MS) {
    if (!this.isConnected()) {
      return Promise.reject(
        new Error('Neither mobile companion nor Windows Kugou bridge is connected.')
      );
    }
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Bridge RPC "${action}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ type: 'rpc_request', id, action, params });
    });
  }

  getStatus() {
    return {
      bridgeConnected: this.isConnected(),
      connectedAt: this.connectedAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      bridgeInfo: this.bridgeInfo,
      lastSnapshot: this.lastSnapshot,
    };
  }
}

const lyricsResolver = new KugouLyricsResolver();
const mobileCompanion = new CloudCompanionHandler({
  token: COMPANION_TOKEN,
  lyricsResolver,
});
const relay = new BridgeRelay();

async function resolveNowPlaying(contextLines = 3) {
  const snap = mobileCompanion.getLiveSnapshot();
  if (snap) {
    if (!snap.title && !snap.hasSession) {
      return {
        source: 'mobile-companion',
        playing: false,
        state: snap.state || 'inactive',
        listenerConnected: Boolean(snap.listenerConnected),
        message: snap.listenerConnected
          ? 'Phone Kugou Concept Edition does not have an active MediaSession right now.'
          : 'Phone KugouCompanion app is connected, please enable Notification Access (通知使用权) on the phone.',
      };
    }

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
      source: 'mobile-companion',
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

  return relay.call('now_playing', { contextLines });
}

async function resolveGetLyrics({ query = '', includeTimestamps = false, includeTranslation = true }) {
  const snap = mobileCompanion.getLiveSnapshot();
  if (snap || (query && !relay.isConnected())) {
    const res = await lyricsResolver.getFullLyrics({
      query,
      currentTrack: snap,
      includeTimestamps,
      includeTranslation,
    });
    if (res.found || snap) return res;
  }
  return relay.call('get_lyrics', { query, includeTimestamps, includeTranslation });
}

async function resolveRecentLyrics(limit = 15) {
  const cloudRecent = lyricsResolver.listRecent(limit);
  if (mobileCompanion.isConnected() || (!relay.isConnected() && cloudRecent.count > 0)) {
    return cloudRecent;
  }
  if (relay.isConnected()) {
    return relay.call('recent_lyrics', { limit });
  }
  return cloudRecent;
}

async function resolveControl(command) {
  if (mobileCompanion.isConnected()) {
    return mobileCompanion.sendCommand(command);
  }
  return relay.call('control', { command });
}

function formatToolResult(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

function formatToolError(err) {
  return {
    isError: true,
    content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
  };
}

function buildMcpServer() {
  const server = new McpServer({
    name: 'kugou-muse-bridge',
    version: '1.1.0',
  });

  server.registerTool(
    'kugou_now_playing',
    {
      title: 'Get Current Song & Synced Lyrics',
      description:
        'Get what the user is currently listening to on Kugou Concept Edition (酷狗概念版), including track title, artist, album, playback state, exact position, and the synced lyric lines around the current timestamp.',
      inputSchema: {
        lyric_context_lines: z
          .number()
          .int()
          .min(0)
          .max(15)
          .optional()
          .describe('Number of previous/upcoming lyric lines to include around the active line (default 3).'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ lyric_context_lines = 3 }) => {
      try {
        const data = await resolveNowPlaying(lyric_context_lines);
        return formatToolResult(data);
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    'kugou_get_lyrics',
    {
      title: 'Get Full Song Lyrics',
      description:
        'Fetch full decoded lyrics (and Chinese translation if available) for the currently playing track or a song matching query.',
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe('Optional song title/artist keyword to search lyrics; defaults to the currently playing song.'),
        include_timestamps: z
          .boolean()
          .optional()
          .describe('Include millisecond timestamps for each line (default false).'),
        include_translation: z
          .boolean()
          .optional()
          .describe('Include Chinese translation lines when available in KRC metadata (default true).'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, include_timestamps = false, include_translation = true }) => {
      try {
        const data = await resolveGetLyrics({
          query: query || '',
          includeTimestamps: include_timestamps,
          includeTranslation: include_translation,
        });
        return formatToolResult(data);
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    'kugou_control',
    {
      title: 'Control Kugou Playback',
      description:
        'Control Kugou Concept Edition playback on the connected phone or PC (play, pause, toggle, next, previous, volume_up, volume_down, launch).',
      inputSchema: {
        command: z.enum([
          'play',
          'pause',
          'toggle',
          'next',
          'previous',
          'volume_up',
          'volume_down',
          'launch',
        ]),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ command }) => {
      try {
        const data = await resolveControl(command);
        return formatToolResult(data);
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    'kugou_recent_lyrics',
    {
      title: 'List Recent Tracks',
      description:
        'List recently played tracks synced through Kugou Concept Edition.',
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe('Maximum tracks to return (default 15).'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit = 15 }) => {
      try {
        const data = await resolveRecentLyrics(limit);
        return formatToolResult(data);
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    'kugou_bridge_status',
    {
      title: 'Check Bridge & Companion Status',
      description:
        'Inspect whether the phone KugouCompanion app or Windows bridge is connected and healthy.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const mobileStatus = mobileCompanion.getStatus();
      const cloudStatus = relay.getStatus();
      let winBridgeDetails = null;
      if (relay.isConnected()) {
        winBridgeDetails = await relay.call('status', {}).catch((err) => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
      return formatToolResult({
        mobileCompanion: mobileStatus,
        windowsBridge: { ...cloudStatus, details: winBridgeDetails },
      });
    }
  );

  return server;
}

function stripBasePath(pathname) {
  const clean = pathname.replace(/\/+$/, '') || '/';
  if (BASE_PATH && clean.startsWith(`${BASE_PATH}/`)) {
    return clean.slice(BASE_PATH.length);
  }
  if (BASE_PATH && clean === BASE_PATH) {
    return '/';
  }
  return clean;
}

const wss = new WebSocketServer({ noServer: true });

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const suffix = stripBasePath(url.pathname);

  if (suffix === '/health') {
    const status = relay.getStatus();
    return sendJson(res, 200, {
      ok: true,
      service: 'kugou-muse-cloud-mcp',
      mobileConnected: mobileCompanion.isConnected(),
      bridgeConnected: status.bridgeConnected,
      lastHeartbeatAt: status.lastHeartbeatAt,
    });
  }

  if (suffix.startsWith('/companion/')) {
    return mobileCompanion.handleRequest(req, res, suffix);
  }

  if (suffix === '/mcp') {
    const token = extractBearerToken(req, url);
    if (!timingSafeEqualStr(token, MCP_AUTH_TOKEN)) {
      return sendJson(res, 401, { error: 'Unauthorized: invalid MCP bearer token' });
    }

    if (req.method === 'POST') {
      const accept = String(req.headers.accept || '');
      if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
        req.headers.accept = 'application/json, text/event-stream';
      }
    }

    const mcpServer = buildMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on('close', () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      console.error('MCP request error:', err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal MCP error' });
      }
    }
    return;
  }

  return sendJson(res, 404, { error: 'Not Found' });
});

httpServer.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (stripBasePath(url.pathname) !== '/bridge/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  const token = extractBearerToken(req, url);
  if (!timingSafeEqualStr(token, BRIDGE_AUTH_TOKEN)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    relay.attach(ws, { remoteAddress: req.socket.remoteAddress });
  });
});

httpServer.listen(PORT, HOST, () => {
  console.log(`kugou-muse-cloud-mcp listening on http://${HOST}:${PORT} (basePath=${BASE_PATH})`);
});
