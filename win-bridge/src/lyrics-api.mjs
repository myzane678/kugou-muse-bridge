import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeKrcBuffer, formatMs, getLyricWindow } from './krc.mjs';

const CACHE_DIR = path.join(os.tmpdir(), 'kugou-muse-krc-cache');
const RECENT_FILE = path.join(CACHE_DIR, 'recent.json');

fs.mkdirSync(CACHE_DIR, { recursive: true });

function cacheKey(title, artist) {
  return crypto
    .createHash('sha1')
    .update(`${String(title || '').trim().toLowerCase()}|${String(artist || '').trim().toLowerCase()}`)
    .digest('hex');
}

function readRecentList() {
  try {
    if (!fs.existsSync(RECENT_FILE)) return [];
    const data = JSON.parse(fs.readFileSync(RECENT_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function writeRecentList(items) {
  try {
    fs.writeFileSync(RECENT_FILE, JSON.stringify(items.slice(0, 60), null, 2), 'utf8');
  } catch {
    // Ignore non-fatal cache write error
  }
}

/**
 * Fetches, caches, and decodes Kugou KRC lyrics via Kugou's public lyric endpoint.
 */
export class KugouLyricsResolver {
  constructor() {
    this.memoryCache = new Map();
    this.inFlight = new Map();
  }

  recordTrack({ title, artist, album, durationMs }) {
    if (!title) return;
    const list = readRecentList().filter(
      (item) => !(item.title === title && (item.artist || '') === (artist || ''))
    );
    list.unshift({
      title,
      artist: artist || '',
      album: album || '',
      durationMs: durationMs || null,
      playedAt: new Date().toISOString(),
    });
    writeRecentList(list);
  }

  listRecent(limit = 15) {
    const items = readRecentList().slice(0, Math.max(1, limit));
    return { count: items.length, tracks: items };
  }

  async resolve(title, artist = '', durationMs = 0) {
    if (!title) return null;
    const key = cacheKey(title, artist);
    if (this.memoryCache.has(key)) {
      return this.memoryCache.get(key);
    }

    const diskPath = path.join(CACHE_DIR, `${key}.krc`);
    if (fs.existsSync(diskPath)) {
      try {
        const decoded = decodeKrcBuffer(fs.readFileSync(diskPath));
        this.memoryCache.set(key, decoded);
        return decoded;
      } catch {
        // Re-fetch if cached file is corrupt
      }
    }

    if (this.inFlight.has(key)) {
      return this.inFlight.get(key);
    }

    const task = this._fetchFromKugou(title, artist, durationMs, diskPath, key)
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, task);
    return task;
  }

  async _fetchFromKugou(title, artist, durationMs, diskPath, key) {
    const keyword = artist ? `${artist} - ${title}` : title;
    const durParam = durationMs > 0 ? `&duration=${Math.round(durationMs)}` : '';
    const searchUrl =
      `http://lyrics.kugou.com/search?ver=1&man=yes&client=pc&keyword=${encodeURIComponent(keyword)}${durParam}&hash=`;

    const searchResp = await fetch(searchUrl, { signal: AbortSignal.timeout(6000) });
    if (!searchResp.ok) return null;
    const searchJson = await searchResp.json();
    const candidates = Array.isArray(searchJson?.candidates) ? searchJson.candidates : [];
    if (candidates.length === 0) return null;

    // Try up to top 3 candidates until one downloads & decodes cleanly
    for (const candidate of candidates.slice(0, 3)) {
      if (!candidate?.id || !candidate?.accesskey) continue;
      try {
        const dlUrl =
          `http://lyrics.kugou.com/download?ver=1&client=pc&id=${encodeURIComponent(candidate.id)}&accesskey=${encodeURIComponent(candidate.accesskey)}&fmt=krc&charset=utf8`;
        const dlResp = await fetch(dlUrl, { signal: AbortSignal.timeout(6000) });
        if (!dlResp.ok) continue;
        const dlJson = await dlResp.json();
        if (!dlJson?.content) continue;
        const rawBuf = Buffer.from(dlJson.content, 'base64');
        const decoded = decodeKrcBuffer(rawBuf);
        fs.writeFileSync(diskPath, rawBuf);
        this.memoryCache.set(key, decoded);
        return decoded;
      } catch {
        // Try next candidate
      }
    }
    return null;
  }

  async buildSyncedWindow(title, artist, positionMs, durationMs, contextLines = 3) {
    const decoded = await this.resolve(title, artist, durationMs).catch(() => null);
    if (!decoded) return null;
    return {
      window: getLyricWindow(decoded, positionMs, contextLines),
      decoded,
    };
  }

  async getFullLyrics({ query = '', currentTrack = null, includeTimestamps = false, includeTranslation = true }) {
    const title = query.trim() || currentTrack?.title || '';
    const artist = query.trim() ? '' : currentTrack?.artist || '';
    const durationMs = query.trim() ? 0 : currentTrack?.durationMs || 0;
    if (!title) {
      return { found: false, message: 'No song query provided and no active song detected.' };
    }

    const decoded = await this.resolve(title, artist, durationMs).catch(() => null);
    if (!decoded) {
      return { found: false, message: `No KRC lyrics found for "${title}".` };
    }

    const lines = decoded.lines
      .filter((l) => l.text.length > 0)
      .map((l) => {
        const entry = { text: l.text };
        if (includeTranslation && l.translation) entry.translation = l.translation;
        if (includeTimestamps) {
          entry.time = formatMs(l.startMs);
          entry.startMs = l.startMs;
        }
        return entry;
      });

    return {
      found: true,
      title,
      artist: artist || null,
      lineCount: lines.length,
      lines,
    };
  }
}
