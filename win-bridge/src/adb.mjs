import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { decodeKrcBuffer, formatMs, getLyricWindow } from './krc.mjs';

const execFileAsync = promisify(execFile);

const DEFAULT_ADB_PATH = 'D:\\Program Files\\Tencent\\Androws\\Application\\5.10.8100.6910\\adb.exe';
const DEFAULT_LAUNCHER_PATH = 'D:\\Program Files\\Tencent\\Androws\\Application\\AndrowsLauncher.exe';
const KUGOU_PKG = 'com.kugou.android.lite';
const KUGOU_LYRICS_DIR = `/sdcard/Android/data/${KUGOU_PKG}/files/kugou/lyrics`;

const KEYEVENTS = {
  play: 'KEYCODE_MEDIA_PLAY',
  pause: 'KEYCODE_MEDIA_PAUSE',
  toggle: 'KEYCODE_MEDIA_PLAY_PAUSE',
  next: 'KEYCODE_MEDIA_NEXT',
  previous: 'KEYCODE_MEDIA_PREVIOUS',
  volume_up: 'KEYCODE_VOLUME_UP',
  volume_down: 'KEYCODE_VOLUME_DOWN',
};

const STATE_NAMES = {
  0: 'none',
  1: 'stopped',
  2: 'paused',
  3: 'playing',
  4: 'fast_forwarding',
  5: 'rewinding',
  6: 'buffering',
  7: 'error',
  8: 'connecting',
  9: 'skipping_to_previous',
  10: 'skipping_to_next',
  11: 'skipping_to_queue_item',
};

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\s\-_()[\]{}（）【】'".,!?·:：/\\]+/g, '');
}

/**
 * Interfaces with Androws VM via ADB to inspect and control Kugou Concept Edition.
 */
export class AndrowsKugouClient {
  constructor(options = {}) {
    this.adbPath = options.adbPath || DEFAULT_ADB_PATH;
    this.launcherPath = options.launcherPath || DEFAULT_LAUNCHER_PATH;
    this.adbTargets = options.adbTargets || ['127.0.0.1:5555', '127.0.0.1:15118'];
    this.cacheDir = path.join(os.tmpdir(), 'kugou-muse-krc-cache');
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.parsedCache = new Map();
    this.serial = null;
  }

  async runAdb(args, timeoutMs = 8000) {
    const { stdout, stderr } = await execFileAsync(this.adbPath, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return { stdout: String(stdout || ''), stderr: String(stderr || '') };
  }

  async runDeviceAdb(args, timeoutMs = 8000) {
    const serial = await this.ensureDevice();
    return this.runAdb(['-s', serial, ...args], timeoutMs);
  }

  async ensureDevice() {
    const listDevices = async () => {
      const { stdout } = await this.runAdb(['devices']);
      return stdout
        .split(/\r?\n/)
        .slice(1)
        .map((line) => line.trim().split(/\s+/))
        .filter((parts) => parts.length >= 2 && parts[1] === 'device')
        .map((parts) => parts[0]);
    };

    let devices = await listDevices();
    if (devices.length > 0) {
      if (this.serial && devices.includes(this.serial)) return this.serial;
      this.serial = devices[0];
      return this.serial;
    }

    for (const target of this.adbTargets) {
      try {
        await this.runAdb(['connect', target], 3000);
      } catch {
        // Continue trying remaining endpoints
      }
    }

    devices = await listDevices();
    if (devices.length === 0) {
      this.serial = null;
      throw new Error(
        'No active Androws ADB device found. Please open 酷狗概念版 (Androws) on Windows first.'
      );
    }

    this.serial = devices[0];
    return this.serial;
  }

  async getStatus() {
    try {
      const serial = await this.ensureDevice();
      const { stdout: pkgOut } = await this.runDeviceAdb([
        'shell',
        `pidof ${KUGOU_PKG} || true`,
      ]);
      const pid = pkgOut.trim();
      const session = await this.readMediaSession().catch(() => null);
      return {
        ok: true,
        serial,
        kugouRunning: Boolean(pid),
        kugouPid: pid || null,
        hasActiveMediaSession: Boolean(session),
        playbackState: session?.state || 'unknown',
        title: session?.title || null,
        artist: session?.artist || null,
      };
    } catch (err) {
      return {
        ok: false,
        serial: null,
        kugouRunning: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getSystemUptimeMs() {
    try {
      const { stdout } = await this.runDeviceAdb(['shell', 'cat /proc/uptime']);
      const secs = parseFloat(stdout.trim().split(/\s+/)[0]);
      return Number.isFinite(secs) ? Math.round(secs * 1000) : null;
    } catch {
      return null;
    }
  }

  async readMediaSession() {
    const [{ stdout: dump }, uptimeMs] = await Promise.all([
      this.runDeviceAdb(['shell', 'dumpsys media_session']),
      this.getSystemUptimeMs(),
    ]);

    const lines = dump.split(/\r?\n/);
    const blocks = [];
    let current = [];
    for (const line of lines) {
      if (/^\s{2,4}\S+/.test(line) && line.includes(`(${KUGOU_PKG})`)) {
        if (current.length) blocks.push(current);
        current = [line];
      } else if (current.length) {
        if (/^\s{2,4}\S+/.test(line) && /\([^)]+\)/.test(line) && !line.includes(KUGOU_PKG)) {
          blocks.push(current);
          current = [];
        } else {
          current.push(line);
        }
      }
    }
    if (current.length) blocks.push(current);

    if (blocks.length === 0) {
      return null;
    }

    // Prefer a block that has PlaybackState or active=true
    const chosen =
      blocks.find((b) => b.some((l) => l.includes('state=PlaybackState') && l.includes('state=3'))) ||
      blocks.find((b) => b.some((l) => l.includes('active=true'))) ||
      blocks[0];

    const text = chosen.join('\n');
    const activeMatch = /active=(true|false)/.exec(text);
    const stateCodeMatch = /PlaybackState\s*\{[^}]*state=(\d+)/.exec(text);
    const posMatch = /PlaybackState\s*\{[^}]*position=(-?\d+)/.exec(text);
    const speedMatch = /PlaybackState\s*\{[^}]*speed=([\d.]+)/.exec(text);
    const updatedMatch = /PlaybackState\s*\{[^}]*updated=(\d+)/.exec(text);
    const descMatch = /metadata:[^\n]*description=([^\n]+)/.exec(text);

    let title = null;
    let artist = null;
    let album = null;
    if (descMatch) {
      const parts = descMatch[1].split(',').map((s) => s.trim());
      title = parts[0] && parts[0] !== 'null' ? parts[0] : null;
      artist = parts[1] && parts[1] !== 'null' ? parts[1] : null;
      album = parts[2] && parts[2] !== 'null' ? parts[2] : null;
    }

    // Fallback: parse notification if metadata description was incomplete
    if (!title) {
      const notif = await this.readNotificationMetadata().catch(() => null);
      if (notif) {
        title = notif.title || title;
        artist = notif.artist || artist;
      }
    }

    const stateCode = stateCodeMatch ? Number(stateCodeMatch[1]) : 0;
    const state = STATE_NAMES[stateCode] || String(stateCode);
    const basePosMs = posMatch ? Math.max(0, Number(posMatch[1])) : 0;
    const speed = speedMatch ? Number(speedMatch[1]) : 1;
    const updatedAtMs = updatedMatch ? Number(updatedMatch[1]) : null;

    let positionMs = basePosMs;
    if (state === 'playing' && uptimeMs && updatedAtMs && uptimeMs >= updatedAtMs) {
      const delta = uptimeMs - updatedAtMs;
      if (delta >= 0 && delta < 3600000) {
        positionMs = Math.round(basePosMs + delta * (speed > 0 ? speed : 1));
      }
    }

    return {
      packageName: KUGOU_PKG,
      active: activeMatch ? activeMatch[1] === 'true' : false,
      state,
      stateCode,
      title,
      artist,
      album,
      positionMs,
      positionText: formatMs(positionMs),
      rawDescription: descMatch ? descMatch[1].trim() : null,
    };
  }

  async readNotificationMetadata() {
    const { stdout } = await this.runDeviceAdb(['shell', 'dumpsys notification --noredact']);
    const idx = stdout.indexOf(`pkg=${KUGOU_PKG}`);
    if (idx < 0) return null;
    const chunk = stdout.slice(idx, idx + 4000);
    const titleMatch = /android\.title=String\s*\(([^)]+)\)/.exec(chunk);
    const textMatch = /android\.text=String\s*\(([^)]+)\)/.exec(chunk);
    return {
      title: titleMatch ? titleMatch[1].trim() : null,
      artist: textMatch ? textMatch[1].trim() : null,
    };
  }

  async listRemoteKrcFiles(limit = 30) {
    const { stdout } = await this.runDeviceAdb([
      'shell',
      `ls -1t "${KUGOU_LYRICS_DIR}" 2>/dev/null | head -n ${Math.max(1, limit)}`,
    ]);
    return stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((name) => name.toLowerCase().endsWith('.krc'));
  }

  parseKrcFilename(filename) {
    const base = filename.replace(/\.krc$/i, '');
    const noHash = base.replace(/-[0-9a-f]{32}$/i, '');
    const sep = noHash.indexOf(' - ');
    if (sep >= 0) {
      return {
        filename,
        artist: noHash.slice(0, sep).trim(),
        title: noHash.slice(sep + 3).trim(),
      };
    }
    return { filename, artist: '', title: noHash.trim() };
  }

  async loadDecodedKrc(filename) {
    if (this.parsedCache.has(filename)) {
      return this.parsedCache.get(filename);
    }

    const remotePath = `${KUGOU_LYRICS_DIR}/${filename}`;
    const safeLocalName = Buffer.from(filename, 'utf8').toString('hex') + '.krc';
    const localPath = path.join(this.cacheDir, safeLocalName);

    if (!fs.existsSync(localPath)) {
      await this.runDeviceAdb(['pull', remotePath, localPath], 10000);
    }

    const buf = fs.readFileSync(localPath);
    const decoded = decodeKrcBuffer(buf);
    this.parsedCache.set(filename, decoded);
    return decoded;
  }

  findBestKrcMatch(files, title, artist) {
    const normTitle = normalizeText(title);
    const normArtist = normalizeText(artist);
    if (!normTitle && !normArtist) return null;

    let best = null;
    let bestScore = 0;

    for (let i = 0; i < files.length; i += 1) {
      const f = files[i];
      const meta = this.parseKrcFilename(f);
      const fnTitle = normalizeText(meta.title);
      const fnArtist = normalizeText(meta.artist);
      const fnAll = normalizeText(f);

      let score = 0;
      if (normTitle && fnTitle === normTitle) score += 100;
      else if (normTitle && (fnTitle.includes(normTitle) || normTitle.includes(fnTitle))) score += 60;
      else if (normTitle && fnAll.includes(normTitle)) score += 45;

      if (normArtist && fnArtist && (fnArtist.includes(normArtist) || normArtist.includes(fnArtist))) {
        score += 35;
      } else if (normArtist && fnAll.includes(normArtist)) {
        score += 20;
      }

      // Slight recency boost (files are sorted newest-first)
      score += Math.max(0, 10 - i * 0.2);

      if (score > bestScore && score >= 45) {
        bestScore = score;
        best = f;
      }
    }

    return best;
  }

  async getNowPlaying(contextLines = 3) {
    const session = await this.readMediaSession();
    if (!session) {
      return {
        playing: false,
        state: 'inactive',
        message: 'Kugou Concept Edition does not have an active MediaSession right now.',
      };
    }

    let lyricFile = null;
    let lyricWindow = null;
    let durationMs = null;

    if (session.title) {
      const files = await this.listRemoteKrcFiles(40).catch(() => []);
      lyricFile = this.findBestKrcMatch(files, session.title, session.artist);
      if (lyricFile) {
        try {
          const decoded = await this.loadDecodedKrc(lyricFile);
          lyricWindow = getLyricWindow(decoded, session.positionMs, contextLines);
          const totalTag = Number(decoded.tags?.total || 0);
          if (totalTag > 0) durationMs = totalTag;
          else if (decoded.lines.length > 0) {
            durationMs = decoded.lines[decoded.lines.length - 1].endMs;
          }
        } catch {
          // Ignore lyric decode failures; return track metadata anyway
        }
      }
    }

    return {
      playing: session.state === 'playing',
      state: session.state,
      title: session.title,
      artist: session.artist,
      album: session.album,
      positionMs: session.positionMs,
      positionText: session.positionText,
      durationMs,
      durationText: durationMs ? formatMs(durationMs) : null,
      lyricFile,
      lyrics: lyricWindow,
    };
  }

  async getLyrics({ query = '', includeTimestamps = false, includeTranslation = true } = {}) {
    const files = await this.listRemoteKrcFiles(60);
    let targetFile = null;
    let title = null;
    let artist = null;

    if (query.trim()) {
      targetFile = this.findBestKrcMatch(files, query, '');
    } else {
      const session = await this.readMediaSession();
      if (session?.title) {
        title = session.title;
        artist = session.artist;
        targetFile = this.findBestKrcMatch(files, session.title, session.artist);
      }
    }

    if (!targetFile) {
      return {
        found: false,
        message: query
          ? `No cached .krc lyric file found matching "${query}".`
          : 'No matching cached .krc lyric file found for the current song.',
      };
    }

    const parsedMeta = this.parseKrcFilename(targetFile);
    const decoded = await this.loadDecodedKrc(targetFile);
    const formattedLines = decoded.lines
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
      title: title || parsedMeta.title,
      artist: artist || parsedMeta.artist,
      lyricFile: targetFile,
      lineCount: formattedLines.length,
      lines: formattedLines,
    };
  }

  async listRecentLyrics(limit = 15) {
    const files = await this.listRemoteKrcFiles(limit);
    return {
      count: files.length,
      tracks: files.map((f) => this.parseKrcFilename(f)),
    };
  }

  async control(command) {
    if (command === 'launch') {
      if (!fs.existsSync(this.launcherPath)) {
        throw new Error(`AndrowsLauncher.exe not found at ${this.launcherPath}`);
      }
      const child = spawn(
        this.launcherPath,
        ['--from', '2', '--launch-pkg-name', KUGOU_PKG, '--launch-proc-name', 'Androws.exe'],
        { detached: true, stdio: 'ignore', windowsHide: true }
      );
      child.unref();
      return { ok: true, command, message: 'Launched Kugou Concept Edition via AndrowsLauncher.' };
    }

    const keycode = KEYEVENTS[command];
    if (!keycode) {
      throw new Error(`Unsupported control command: ${command}`);
    }

    await this.runDeviceAdb(['shell', `input keyevent ${keycode}`]);
    await new Promise((r) => setTimeout(r, 350));
    const snapshot = await this.readMediaSession().catch(() => null);
    return {
      ok: true,
      command,
      keycode,
      stateAfter: snapshot?.state || null,
      title: snapshot?.title || null,
      artist: snapshot?.artist || null,
    };
  }
}
