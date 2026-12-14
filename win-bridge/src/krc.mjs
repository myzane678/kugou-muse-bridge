import zlib from 'node:zlib';

const KRC_KEY = Buffer.from([64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105]);
const LINE_RE = /^\[(\d+),(\d+)\](.*)$/;
const WORD_TAG_RE = /<[^>]*>/g;

/**
 * Decode a raw Kugou .krc binary buffer into structured lines and metadata.
 */
export function decodeKrcBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 5 || buf.subarray(0, 4).toString('ascii') !== 'krc1') {
    throw new Error('Invalid KRC data: missing krc1 header');
  }

  const encrypted = buf.subarray(4);
  const decrypted = Buffer.allocUnsafe(encrypted.length);
  for (let i = 0; i < encrypted.length; i += 1) {
    decrypted[i] = encrypted[i] ^ KRC_KEY[i % 16];
  }

  const text = zlib.inflateSync(decrypted).toString('utf8').replace(/^\uFEFF/, '');
  const rawLines = text.split(/\r?\n/);

  const tags = {};
  let translations = [];
  const parsedLines = [];

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('[language:')) {
      const b64 = line.slice('[language:'.length, -1);
      try {
        const langObj = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
        const cnBlock = Array.isArray(langObj.content)
          ? langObj.content.find((item) => item && item.type === 1 && Array.isArray(item.lyricContent))
          : null;
        if (cnBlock) {
          translations = cnBlock.lyricContent.map((parts) =>
            Array.isArray(parts) ? parts.join('').trim() : ''
          );
        }
      } catch {
        // Ignore malformed optional translation block
      }
      continue;
    }

    const m = LINE_RE.exec(line);
    if (m) {
      const startMs = Number(m[1]);
      const durationMs = Number(m[2]);
      const cleanText = m[3].replace(WORD_TAG_RE, '').trim();
      parsedLines.push({
        startMs,
        durationMs,
        endMs: startMs + durationMs,
        text: cleanText,
        translation: '',
      });
      continue;
    }

    const tagMatch = /^\[([a-zA-Z0-9_]+):(.*)\]$/.exec(line);
    if (tagMatch) {
      tags[tagMatch[1]] = tagMatch[2];
    }
  }

  for (let i = 0; i < parsedLines.length; i += 1) {
    if (i < translations.length && translations[i]) {
      parsedLines[i].translation = translations[i];
    }
  }

  return { tags, lines: parsedLines };
}

/**
 * Format milliseconds as mm:ss.
 */
export function formatMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '00:00';
  const totalSec = Math.floor(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Return the active lyric line and surrounding context window at positionMs.
 */
export function getLyricWindow(parsed, positionMs, contextLines = 3) {
  if (!parsed || !Array.isArray(parsed.lines) || parsed.lines.length === 0) {
    return null;
  }
  const lines = parsed.lines;
  let activeIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].startMs <= positionMs) {
      activeIdx = i;
    } else {
      break;
    }
  }

  const formatEntry = (entry) => ({
    time: formatMs(entry.startMs),
    startMs: entry.startMs,
    text: entry.text,
    ...(entry.translation ? { translation: entry.translation } : {}),
  });

  if (activeIdx < 0) {
    return {
      currentLine: null,
      previousLines: [],
      upcomingLines: lines.slice(0, contextLines).map(formatEntry),
    };
  }

  const startPrev = Math.max(0, activeIdx - contextLines);
  const endNext = Math.min(lines.length, activeIdx + 1 + contextLines);

  return {
    currentLine: formatEntry(lines[activeIdx]),
    previousLines: lines.slice(startPrev, activeIdx).map(formatEntry),
    upcomingLines: lines.slice(activeIdx + 1, endNext).map(formatEntry),
  };
}
