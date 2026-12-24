import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import { config } from './config';

export interface MediaTrack {
  id: string;
  title: string;
  artist: string;
  modified: string;
  mime: string;
  stream: string;
}

export interface MediaLibrary {
  folder: string;
  folderUrl: string;
  tracks: MediaTrack[];
  fetchedAt: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const DRIVE_ORIGIN = 'https://drive.usercontent.google.com';

let cache: MediaLibrary | null = null;
let inflight: Promise<MediaLibrary> | null = null;

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function parseLibrary(html: string, folderId: string): MediaLibrary {
  const folderMatch = /<title>([\s\S]*?)<\/title>/i.exec(html);
  const folder = decodeEntities(folderMatch?.[1]?.trim() || 'ASTRA SONGS');
  const tracks: MediaTrack[] = [];
  const seen = new Set<string>();
  const entryRe = /<div class="flip-entry"[^>]*id="entry-([^"]+)"[^>]*>([\s\S]*?)(?=<div class="flip-entry"|$)/g;

  let match: RegExpExecArray | null;
  while ((match = entryRe.exec(html))) {
    const [, id, body] = match;
    if (seen.has(id)) continue;

    const mimeMatch = /type\/(audio\/[a-z0-9.+-]+)/i.exec(body);
    const titleMatch = /<div class="flip-entry-title">([\s\S]*?)<\/div>/.exec(body);
    if (!titleMatch) continue;

    const rawTitle = decodeEntities(titleMatch[1].replace(/<[^>]*>/g, '')).trim();
    const audio = /type\/audio\//i.test(body) || /\.(mp3|m4a|aac|wav|ogg|flac)\b/i.test(rawTitle);
    if (!rawTitle || !audio) continue;

    const modifiedMatch = /<div class="flip-entry-last-modified"><div>([\s\S]*?)<\/div>/.exec(body);
    const modified = modifiedMatch
      ? decodeEntities(modifiedMatch[1].replace(/<[^>]*>/g, '')).trim()
      : '';
    const title = rawTitle.replace(/\.(mp3|m4a|aac|wav|ogg|flac)$/i, '').trim();

    seen.add(id);
    tracks.push({
      id,
      title: title || rawTitle,
      artist: 'ASTRA',
      modified,
      mime: mimeMatch?.[1] || 'audio/mpeg',
      stream: `/media/${encodeURIComponent(id)}/stream`,
    });
  }

  return {
    folder,
    folderUrl: `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`,
    tracks,
    fetchedAt: Date.now(),
  };
}

async function fetchLibrary(): Promise<MediaLibrary> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(
      `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(config.mediaFolderId)}#list`,
      {
        headers: {
          Accept: 'text/html,application/xhtml+xml',
          'User-Agent': 'ASTRA-Guild-Media/1.0',
        },
        signal: controller.signal,
      },
    );
    if (!res.ok) throw new Error(`Google Drive folder request failed (${res.status})`);
    return parseLibrary(await res.text(), config.mediaFolderId);
  } finally {
    clearTimeout(timer);
  }
}

export async function getMedia(force = false): Promise<MediaLibrary> {
  if (!force && cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) return cache;
  if (inflight) return inflight;

  inflight = fetchLibrary()
    .then((next) => {
      cache = next;
      return next;
    })
    .catch((err) => {
      if (cache) {
        console.warn('[media] refresh failed; using cached library:', err instanceof Error ? err.message : err);
        return cache;
      }
      throw err;
    })
    .finally(() => {
      inflight = null;
    });

  return inflight;
}

async function findTrack(id: string): Promise<MediaTrack | null> {
  const library = await getMedia();
  return library.tracks.find((track) => track.id === id) ?? null;
}

/**
 * Streams an audio file from the public Drive folder. Only IDs present in the
 * cached folder listing can be streamed, so this route cannot proxy arbitrary
 * Drive files.
 */
export async function streamMediaTrack(req: Request, res: Response): Promise<void> {
  const id = String(req.params.id || '').trim();
  if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) {
    res.status(400).json({ error: 'Invalid track' });
    return;
  }

  let track: MediaTrack | null;
  try {
    track = await findTrack(id);
  } catch (err) {
    console.error('[media] track lookup failed:', err instanceof Error ? err.message : err);
    res.status(502).json({ error: 'Could not load the music library' });
    return;
  }
  if (!track) {
    res.status(404).json({ error: 'Track not found' });
    return;
  }

  const controller = new AbortController();
  res.once('close', () => controller.abort());

  const upstreamHeaders: Record<string, string> = {
    Accept: '*/*',
    'User-Agent': 'ASTRA-Guild-Media/1.0',
  };
  const range = req.headers.range;
  if (range) upstreamHeaders.Range = range;

  let upstream: globalThis.Response;
  try {
    upstream = await fetch(
      `${DRIVE_ORIGIN}/download?id=${encodeURIComponent(id)}&export=download`,
      { headers: upstreamHeaders, signal: controller.signal },
    );
  } catch (err) {
    if (!res.headersSent) {
      console.error('[media] stream request failed:', err instanceof Error ? err.message : err);
      res.status(502).json({ error: 'Could not reach the music source' });
    }
    return;
  }

  if (!upstream.ok && upstream.status !== 206 && upstream.status !== 416) {
    if (!res.headersSent) res.status(502).json({ error: 'Could not load this track' });
    return;
  }

  res.status(upstream.status);
  for (const name of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = upstream.headers.get(name);
    if (value) res.setHeader(name, value);
  }
  const safeName = track.title.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '').trim() || 'ASTRA track';
  res.setHeader('Content-Type', track.mime || 'audio/mpeg');
  res.setHeader('Content-Disposition', `inline; filename="${safeName}.mp3"`);
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

  if (!upstream.body) {
    res.end();
    return;
  }

  const stream = Readable.fromWeb(upstream.body as never);
  stream.on('error', (err) => {
    console.error('[media] stream failed:', err instanceof Error ? err.message : err);
    if (!res.headersSent) res.status(502);
    res.destroy();
  });
  res.once('close', () => stream.destroy());
  stream.pipe(res);
}

/* -------------------------------------------------------------------------- */
/* Embedded lyrics                                                            */
/* -------------------------------------------------------------------------- */

const LYRICS_CHUNK_BYTES = 262144;
// Cache lyrics briefly so toggling tracks does not re-fetch the tag, while a
// Drive edit or a transient miss (for example a file replaced after an earlier
// read) is picked up without needing a server restart.
const LYRICS_CACHE_TTL_MS = 5 * 60 * 1000;
const lyricsCache = new Map<string, { lyrics: string | null; expiresAt: number }>();

function syncsafeInt(buf: Buffer, offset: number): number {
  return (
    ((buf[offset] & 0x7f) << 21) |
    ((buf[offset + 1] & 0x7f) << 14) |
    ((buf[offset + 2] & 0x7f) << 7) |
    (buf[offset + 3] & 0x7f)
  );
}

/** Total byte length of the ID3v2 tag at the start of `buf` (0 when untagged). */
function id3TagEnd(buf: Buffer): number {
  if (buf.length < 10 || buf.subarray(0, 3).toString('latin1') !== 'ID3') return 0;
  return 10 + syncsafeInt(buf, 6);
}

function id3Text(buf: Buffer, encoding: number, start: number, end: number): string {
  if (start >= end) return '';
  const slice = buf.subarray(start, end);
  if (encoding === 0) return slice.toString('latin1');
  if (encoding === 3) return slice.toString('utf8');
  if (encoding === 1) {
    if (slice[0] === 0xff && slice[1] === 0xfe) return slice.subarray(2).toString('utf16le');
    if (slice[0] === 0xfe && slice[1] === 0xff) {
      const swapped = Buffer.from(slice.subarray(2));
      swapped.swap16();
      return swapped.toString('utf16le');
    }
    return slice.toString('utf16le');
  }
  const swapped = Buffer.from(slice.length % 2 ? slice.subarray(0, slice.length - 1) : slice);
  swapped.swap16();
  return swapped.toString('utf16le');
}

/** Offset just past the null terminator for the given ID3 text encoding. */
function id3Terminator(buf: Buffer, encoding: number, start: number, end: number): number {
  if (encoding === 1 || encoding === 2) {
    for (let i = start; i + 1 < end; i += 2) {
      if (buf[i] === 0 && buf[i + 1] === 0) return i + 2;
    }
    return end;
  }
  for (let i = start; i < end; i++) {
    if (buf[i] === 0) return i + 1;
  }
  return end;
}

/** First lyrics payload in an ID3v2 tag (USLT, SYLT or a lyrics TXXX frame). */
function extractEmbeddedLyrics(buf: Buffer): string | null {
  if (buf.length < 10 || buf.subarray(0, 3).toString('latin1') !== 'ID3') return null;
  const major = buf[3];
  const flags = buf[5];
  const tagEnd = Math.min(id3TagEnd(buf), buf.length);
  let offset = 10;
  if (flags & 0x40) {
    // Extended header: 4-byte size (6 in v2.4, excluding itself) plus payload.
    if (offset + 4 > tagEnd) return null;
    offset += major === 4 ? syncsafeInt(buf, offset) : buf.readUInt32BE(offset) + 4;
  }

  while (offset + (major === 2 ? 6 : 10) <= tagEnd) {
    let id: string;
    let size: number;
    let body: number;
    if (major === 2) {
      id = buf.subarray(offset, offset + 3).toString('latin1');
      size = (buf[offset + 3] << 16) | (buf[offset + 4] << 8) | buf[offset + 5];
      body = offset + 6;
    } else {
      id = buf.subarray(offset, offset + 4).toString('latin1');
      size = major === 4 ? syncsafeInt(buf, offset + 4) : buf.readUInt32BE(offset + 4);
      body = offset + 10;
    }
    if (!/^[A-Z0-9]{3,4}$/.test(id) || size <= 0 || body + size > tagEnd) break;
    const end = body + size;

    if (id === 'USLT' || id === 'ULT') {
      const encoding = buf[body];
      const textStart = id3Terminator(buf, encoding, body + 4, end);
      const text = id3Text(buf, encoding, textStart, end).trim();
      if (text) return text;
    } else if (id === 'SYLT' || id === 'SLT') {
      const encoding = buf[body];
      const text = id3Text(buf, encoding, body + 6, Math.min(end, body + 6 + 4000))
        .replace(/[\u0000-\u0008]/g, ' ')
        .trim();
      if (text) return text;
    } else if (id === 'TXXX' || id === 'TXX') {
      const encoding = buf[body];
      const descEnd = id3Terminator(buf, encoding, body + 1, end);
      const desc = id3Text(buf, encoding, body + 1, descEnd).trim();
      if (/lyric|unsync|가사|歌詞|歌词/i.test(desc)) {
        const text = id3Text(buf, encoding, descEnd, end).trim();
        if (text) return text;
      }
    }
    offset = end;
  }
  return null;
}

async function fetchDriveBytes(id: string, end: number): Promise<Buffer> {
  const res = await fetch(`${DRIVE_ORIGIN}/download?id=${encodeURIComponent(id)}&export=download`, {
    headers: {
      Accept: '*/*',
      'User-Agent': 'ASTRA-Guild-Media/1.0',
      Range: `bytes=0-${end}`,
    },
  });
  if (!res.ok && res.status !== 206) throw new Error(`Drive responded ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Reads the lyrics embedded in a track's ID3 tag. Only the tag bytes are
 * fetched from Drive (a ranged request), and the result is cached per id for a
 * short window so repeated toggles do not hit the network.
 */
export async function getTrackLyrics(id: string): Promise<string | null> {
  const cached = lyricsCache.get(id);
  if (cached && cached.expiresAt > Date.now()) return cached.lyrics;
  const track = await findTrack(id);
  if (!track) return null;
  let buf = await fetchDriveBytes(id, LYRICS_CHUNK_BYTES - 1);
  const tagEnd = id3TagEnd(buf);
  if (tagEnd > buf.length) buf = await fetchDriveBytes(id, tagEnd + 1023);
  const lyrics = extractEmbeddedLyrics(buf);
  lyricsCache.set(id, { lyrics, expiresAt: Date.now() + LYRICS_CACHE_TTL_MS });
  return lyrics;
}
