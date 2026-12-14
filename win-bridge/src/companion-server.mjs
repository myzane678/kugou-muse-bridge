import crypto from 'node:crypto';
import http from 'node:http';
import { formatMs } from './krc.mjs';

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

/**
 * Local HTTP server receiving state updates and long-polling commands for KugouCompanion.apk.
 */
export class CompanionBridgeServer {
  constructor({ port = 18790, host = '0.0.0.0', token, lyricsResolver }) {
    this.port = port;
    this.host = host;
    this.token = token;
    this.lyricsResolver = lyricsResolver;

    this.lastState = null;
    this.lastSeenAtMs = 0;
    this.lastRecordedKey = '';

    this.commandQueue = [];
    this.waitingPollers = [];
    this.pendingCommands = new Map();
    this.server = null;
  }

  isConnected() {
    return this.lastSeenAtMs > 0 && Date.now() - this.lastSeenAtMs < 15000;
  }

  getLiveSnapshot() {
    if (!this.isConnected() || !this.lastState) return null;
    const s = { ...this.lastState };
    if (s.playing && typeof s.positionMs === 'number') {
      const elapsed = Math.max(0, Date.now() - this.lastSeenAtMs);
      if (elapsed < 30000) {
        s.positionMs = s.positionMs + elapsed;
      }
    }
    s.positionText = formatMs(s.positionMs || 0);
    s.durationText = s.durationMs ? formatMs(s.durationMs) : null;
    return s;
  }

  getStatus() {
    const snap = this.getLiveSnapshot();
    return {
      ok: this.isConnected(),
      mode: 'companion-apk',
      companionConnected: this.isConnected(),
      listenerConnected: Boolean(this.lastState?.listenerConnected),
      lastSeenAt: this.lastSeenAtMs ? new Date(this.lastSeenAtMs).toISOString() : null,
      hasActiveMediaSession: Boolean(snap?.hasSession),
      playbackState: snap?.state || 'unknown',
      title: snap?.title || null,
      artist: snap?.artist || null,
    };
  }

  sendCommand(command, timeoutMs = 8000) {
    if (!this.isConnected()) {
      return Promise.reject(new Error('KugouCompanion APK is not connected.'));
    }
    const id = crypto.randomUUID();
    const cmdPayload = { id, command };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(id);
        reject(new Error(`Companion command "${command}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingCommands.set(id, { resolve, reject, timer });

      if (this.waitingPollers.length > 0) {
        const waiter = this.waitingPollers.shift();
        clearTimeout(waiter.timer);
        sendJson(waiter.res, 200, { hasCommand: true, ...cmdPayload });
      } else {
        this.commandQueue.push(cmdPayload);
      }
    });
  }

  start() {
    this.server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const token = String(req.headers['x-companion-token'] || '');
      if (this.token && !timingSafeEqualStr(token, this.token)) {
        return sendJson(res, 401, { error: 'Unauthorized companion token' });
      }

      if (req.method === 'GET' && url.pathname === '/companion/health') {
        return sendJson(res, 200, { ok: true, companionConnected: this.isConnected() });
      }

      if (req.method === 'POST' && url.pathname === '/companion/state') {
        try {
          const body = await readJsonBody(req);
          this.lastState = body;
          this.lastSeenAtMs = Date.now();
          if (body.title) {
            const trackKey = `${body.title}|${body.artist || ''}`;
            if (trackKey !== this.lastRecordedKey) {
              this.lastRecordedKey = trackKey;
              this.lyricsResolver?.recordTrack({
                title: body.title,
                artist: body.artist,
                album: body.album,
                durationMs: body.durationMs,
              });
            }
          }
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (req.method === 'GET' && url.pathname === '/companion/next-command') {
        this.lastSeenAtMs = Date.now();
        if (this.commandQueue.length > 0) {
          const next = this.commandQueue.shift();
          return sendJson(res, 200, { hasCommand: true, ...next });
        }

        const timer = setTimeout(() => {
          this.waitingPollers = this.waitingPollers.filter((w) => w.res !== res);
          if (!res.writableEnded) {
            sendJson(res, 200, { hasCommand: false });
          }
        }, 20000);

        const waiter = { res, timer };
        this.waitingPollers.push(waiter);
        req.on('close', () => {
          clearTimeout(timer);
          this.waitingPollers = this.waitingPollers.filter((w) => w !== waiter);
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/companion/cmd-result') {
        try {
          const body = await readJsonBody(req);
          this.lastSeenAtMs = Date.now();
          const entry = this.pendingCommands.get(body.id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pendingCommands.delete(body.id);
            if (body.ok) entry.resolve(body);
            else entry.reject(new Error(body.error || 'Companion command failed'));
          }
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      return sendJson(res, 404, { error: 'Not Found' });
    });

    this.server.listen(this.port, this.host, () => {
      console.log(`Companion bridge server listening on http://${this.host}:${this.port}`);
    });
  }
}
