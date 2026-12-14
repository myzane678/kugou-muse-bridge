import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { formatMs } from './krc.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

const DEFAULT_PYTHON = path.join(PROJECT_ROOT, '.venv-audio', 'Scripts', 'python.exe');
const RECOGNIZER_SCRIPT = path.join(__dirname, 'audio_recognizer.py');

/**
 * Recognizes playing audio from Windows WASAPI loopback and pairs it with Kugou KRC lyrics.
 */
export class LoopbackAudioBridge {
  constructor({ pythonPath, lyricsResolver }) {
    this.pythonPath = pythonPath || DEFAULT_PYTHON;
    this.lyricsResolver = lyricsResolver;
    this.cachedTrack = null;
    this.inFlight = null;
  }

  isAvailable() {
    return fs.existsSync(this.pythonPath) && fs.existsSync(RECOGNIZER_SCRIPT);
  }

  invalidate() {
    this.cachedTrack = null;
  }

  async runPython(args, timeoutMs = 15000) {
    const { stdout } = await execFileAsync(this.pythonPath, [RECOGNIZER_SCRIPT, ...args], {
      timeout: timeoutMs,
      windowsHide: true,
    });
    const lines = String(stdout || '')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    return JSON.parse(lines[lines.length - 1]);
  }

  getEstimatedPositionMs() {
    if (!this.cachedTrack || typeof this.cachedTrack.basePositionMs !== 'number') return null;
    return this.cachedTrack.basePositionMs + Math.max(0, Date.now() - this.cachedTrack.recognizedAtMs);
  }

  getCurrentTrackHint() {
    if (!this.cachedTrack) return null;
    return {
      title: this.cachedTrack.title,
      artist: this.cachedTrack.artist,
      durationMs: this.cachedTrack.durationMs || 0,
    };
  }

  async getNowPlaying(contextLines = 3, { forceRefresh = false } = {}) {
    if (!this.isAvailable()) {
      throw new Error(`Audio recognizer python environment missing at ${this.pythonPath}`);
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    this.inFlight = this._getNowPlayingInner(contextLines, forceRefresh).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  async _getNowPlayingInner(contextLines, forceRefresh) {
    if (!forceRefresh && this.cachedTrack && Date.now() - this.cachedTrack.recognizedAtMs < 75000) {
      const check = await this.runPython(['check', '0.4'], 5000);
      if (!check.hasAudio) {
        return {
          source: 'wasapi-loopback',
          playing: false,
          state: 'paused_or_silent',
          rms: check.rms,
          title: this.cachedTrack.title,
          artist: this.cachedTrack.artist,
          positionMs: this.getEstimatedPositionMs(),
          positionText: formatMs(this.getEstimatedPositionMs() || 0),
          message: 'No active audio detected on Windows output right now.',
        };
      }

      const estPos = this.getEstimatedPositionMs() || 0;
      const maxDur = this.cachedTrack.durationMs || 360000;
      if (estPos < maxDur) {
        return this._buildPayload(this.cachedTrack.title, this.cachedTrack.artist, estPos, check.rms, contextLines);
      }
    }

    const rec = await this.runPython(['recognize', '4.5'], 20000);
    if (!rec.hasAudio) {
      return {
        source: 'wasapi-loopback',
        playing: false,
        state: 'silent',
        rms: rec.rms,
        device: rec.device,
        message: 'No audio playing on Windows speakers right now. Start playing a song in Kugou.',
      };
    }

    if (!rec.matched || !rec.title) {
      return {
        source: 'wasapi-loopback',
        playing: true,
        state: 'playing_unrecognized',
        rms: rec.rms,
        device: rec.device,
        message: 'Audio is playing, but audio fingerprint did not match a track in this 4.5s window.',
      };
    }

    const basePositionMs = typeof rec.positionMs === 'number' ? rec.positionMs : 0;
    const synced = await this.lyricsResolver.buildSyncedWindow(
      rec.title,
      rec.artist || '',
      basePositionMs,
      0,
      contextLines
    );
    let durationMs = null;
    if (synced?.decoded?.lines?.length) {
      durationMs = synced.decoded.lines[synced.decoded.lines.length - 1].endMs;
    }

    this.cachedTrack = {
      title: rec.title,
      artist: rec.artist || '',
      basePositionMs,
      recognizedAtMs: rec.recognizedAtMs,
      durationMs,
    };

    this.lyricsResolver.recordTrack({
      title: rec.title,
      artist: rec.artist || '',
      durationMs,
    });

    const elapsed = Math.max(0, Date.now() - rec.recognizedAtMs);
    const posNow = basePositionMs + elapsed;
    return this._buildPayload(rec.title, rec.artist || '', posNow, rec.rms, contextLines, synced);
  }

  async _buildPayload(title, artist, positionMs, rms, contextLines, preloadedSynced = null) {
    const synced =
      preloadedSynced ||
      (await this.lyricsResolver.buildSyncedWindow(title, artist, positionMs, 0, contextLines));
    let durationMs = this.cachedTrack?.durationMs || null;
    if (!durationMs && synced?.decoded?.lines?.length) {
      durationMs = synced.decoded.lines[synced.decoded.lines.length - 1].endMs;
    }
    return {
      source: 'wasapi-loopback',
      playing: true,
      state: 'playing',
      rms,
      title,
      artist: artist || null,
      positionMs,
      positionText: formatMs(positionMs),
      durationMs,
      durationText: durationMs ? formatMs(durationMs) : null,
      lyrics: synced ? synced.window : null,
    };
  }
}
