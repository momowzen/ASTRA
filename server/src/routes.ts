import { Router, Request, Response } from 'express';
import { config } from './config';
import * as sheets from './sheets';
import { findCredential, findCredentialByIgn, renameUsername, deleteCredentialByIgn, setPassword, verifyCredential } from './credentials';
import { rateLimit, requireAdmin, requireAuth, signToken } from './auth';
import { applyLocalWrite, findIgn, getSnapshot, getTab, intPoints, memberEditEnabled, rowBelongsTo, scheduleRefresh, noteWrite, noteTabMutation, lastError } from './store';
import { avatarMap, clearAvatar, setAvatar } from './avatars';
import { deleteAvatarByUrl, prepareAvatar, storeAvatar } from './storage';
import { BOSS_NAMES, CONQUEST_BOSSES, FIELD_BOSSES, WAR_BOSS_POINTS, WAR_BOSSES } from './bosses';
import { listActivity, logEntries, makeCellEntry, snapshotValue } from './activity';
import type { ActivityActor } from './activity';
import type { Snapshot } from './store';
import { getMedia, getTrackLyrics, streamMediaTrack } from './media';
import { delay, describeFetchError, isTransientNetworkError } from './net';

class ForbiddenRow extends Error {
  constructor(public row: number) {
    super(`Row ${row} does not belong to this member`);
  }
}

const NOT_READY_MSG = 'The server is still loading spreadsheet data. Try again in a moment.';

/** True when a handler failed only because the snapshot has not been built yet. */
function notLoaded(err: unknown): boolean {
  return err instanceof Error && err.message === 'Data not loaded yet';
}

export const api = Router();

const MAX_VALUE_LEN = 1000;
const MAX_UPDATES = 200;
const MAX_AVATAR_BYTES = 4 * 1024 * 1024;

const INTERNAL_TABS = ['BOSS ATTENDANCE', 'BOSS CONFIG', 'BOSS DISTRIBUTION HISTORY', 'CP HISTORY', 'SETTINGS', 'WAR ATTENDANCE', 'WAR DISTRIBUTION HISTORY', 'ACTIVE PARTICIPATION HISTORY', 'WAR BOSS CONFIG'];

/* Guild-visible tabs sent whole to members (needed by the member Dashboard,
   which mirrors the admin Overview). Members never see these as editable sheet
   tabs - the client hides them - but the roster data is already exposed. */
const MEMBER_FULL_TABS = new Set(['BASIC INFORMATION', 'EQUIPMENT']);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function distributionDate(d: Date): string {
  return `${MONTHS[d.getMonth()]}. ${d.getDate()}, ${d.getFullYear()}`;
}

function formatCp(value: string): string {
  const digits = value.replace(/[^0-9]/g, '');
  if (!digits) return '';
  return Number(digits).toLocaleString('en-US');
}

function bad(res: Response, status: number, message: string): void {
  res.status(status).json({ error: message });
}

function avatarTarget(req: Request): string | null {
  const s = req.session!;
  const requested = String(req.body?.ign ?? '').trim();
  if (s.role === 'ADMIN') return requested || s.ign.trim() || null;
  return s.ign.trim() || null;
}

function actorFor(req: Request): ActivityActor {
  const s = req.session!;
  return s.role === 'ADMIN'
    ? { actor: s.username, role: 'ADMIN', source: 'admin' }
    : { actor: s.ign || s.username, role: 'MEMBER', source: 'profile' };
}

api.get('/health', (_req, res) => {
  let rev: string | null = null;
  let tabs = 0;
  try {
    const snap = getSnapshot();
    rev = snap.rev;
    tabs = snap.tabs.length;
  } catch {
  }
  // Never expose the raw upstream error text here: it can contain Google API
  // details and this endpoint is unauthenticated. Details stay in server logs.
  res.json({ ok: rev !== null, rev, tabs, syncError: lastError !== null });
});

api.post('/auth/login', async (req, res) => {
  const username = String(req.body?.username ?? '').trim();
  const password = String(req.body?.password ?? '');
  if (!username || !password) return bad(res, 400, 'Username and password are required');

  // Per-IP cap first: without it, one IP could try unlimited usernames since
  // the per-username bucket below is keyed by username.
  if (!rateLimit(`login-ip:${req.ip}`, 30, 10 * 60 * 1000)) {
    return bad(res, 429, 'Too many login attempts. Try again in a few minutes.');
  }
  const key = `login:${req.ip}:${username.toLowerCase()}`;
  if (!rateLimit(key, 10, 10 * 60 * 1000)) {
    return bad(res, 429, 'Too many login attempts. Try again in a few minutes.');
  }

  try {
    const cred = (await findCredential(username)) || (await findCredentialByIgn(username));
    let role: 'ADMIN' | 'MEMBER';
    let canonical: string;
    let ign: string;

    if (cred) {
      if (!(await verifyCredential(cred, password))) {
        return bad(res, 401, 'Invalid username or password');
      }
      role = cred.role;
      canonical = cred.username;
      ign = role === 'ADMIN' ? '' : cred.ign || canonical;
    } else {
      const found = findIgn(username);
      if (!found || password !== found) {
        return bad(res, 401, 'Invalid username or password');
      }
      await setPassword(found, password, 'MEMBER', found);
      role = 'MEMBER';
      canonical = found;
      ign = found;
    }

    const session = { username: canonical, role, ign };
    const token = signToken(session);
    res.json({ token, role, username: canonical, ign });
  } catch (err) {
    console.error('[auth] login failed:', err);
    bad(res, 500, 'Login failed. Please try again.');
  }
});

api.get('/me', requireAuth, (req, res) => {
  const s = req.session!;
  res.json({ username: s.username, role: s.role, ign: s.ign });
});

api.post('/auth/password', requireAuth, async (req, res) => {
  const s = req.session!;
  const current = String(req.body?.currentPassword ?? '');
  const next = String(req.body?.newPassword ?? '');
  if (!current || !next) return bad(res, 400, 'Current and new password are required');
  if (next.length < 6) return bad(res, 400, 'New password must be at least 6 characters');
  if (next.length > 128) return bad(res, 400, 'New password must be 128 characters or fewer');
  if (!rateLimit(`password:${req.ip}`, 10, 10 * 60 * 1000)) {
    return bad(res, 429, 'Too many attempts. Try again in a few minutes.');
  }

  try {
    const cred =
      (s.role === 'MEMBER' && s.ign ? await findCredentialByIgn(s.ign) : null) ||
      (await findCredential(s.username));
    let ok: boolean;
    if (cred) {
      ok = await verifyCredential(cred, current);
    } else {
      ok = current === s.ign || current === s.username;
      if (ok && s.role === 'ADMIN') {
        ok = current === config.adminInitialPassword;
      }
    }
    if (!ok) return bad(res, 403, 'Current password is incorrect');
    await setPassword(cred ? cred.username : s.username, next, s.role);
    res.json({ ok: true });
  } catch (err) {
    console.error('[auth] password change failed:', err);
    bad(res, 500, 'Could not change password');
  }
});

api.post('/auth/username', requireAuth, async (req, res) => {
  const s = req.session!;
  if (s.role !== 'MEMBER') return bad(res, 403, 'Only members can change their username');
  const current = String(req.body?.currentPassword ?? '');
  const next = String(req.body?.username ?? '').trim();
  if (!next) return bad(res, 400, 'A username is required');
  if (!current) return bad(res, 400, 'Your current password is required');
  if (!rateLimit(`username:${req.ip}`, 10, 10 * 60 * 1000)) {
    return bad(res, 429, 'Too many attempts. Try again in a few minutes.');
  }

  try {
    const cred =
      (s.ign ? await findCredentialByIgn(s.ign) : null) || (await findCredential(s.username));
    let ok: boolean;
    if (cred) {
      ok = await verifyCredential(cred, current);
    } else {
      ok = current === s.ign || current === s.username;
    }
    if (!ok) return bad(res, 403, 'Current password is incorrect');

    const currentUsername = cred?.username ?? s.username;
    if (next.toLowerCase() !== currentUsername.toLowerCase()) {
      if (await findCredential(next)) return bad(res, 409, 'That username is already taken');
      const clash = findIgn(next);
      if (clash && clash.trim().toLowerCase() !== s.ign.trim().toLowerCase()) {
        return bad(res, 409, "That username matches another member's IGN");
      }
    }

    const ign = s.ign.trim() || cred?.ign || findIgn(currentUsername) || currentUsername;
    if (cred) {
      await renameUsername(cred.username, next, ign);
    } else {
      await setPassword(next, current, 'MEMBER', ign);
    }

    const session = { username: next, role: 'MEMBER' as const, ign };
    const token = signToken(session);
    res.json({ token, role: 'MEMBER', username: next, ign });
  } catch (err) {
    console.error('[auth] username change failed:', err);
    bad(res, 500, 'Could not change username');
  }
});

export interface ParticipationRow {
  ign: string;
  field: number;
  war: number;
  active: number;
}

/**
 * Active participation: per IGN, share of recorded field-boss / war-boss kills
 * attended. Derived from BOSS ATTENDANCE (field columns) and WAR ATTENDANCE
 * (kransia/rift columns). Shared by GET /data and the participation history
 * snapshot so the displayed value and the archived value always agree.
 */
function computeParticipation(snap: Snapshot): ParticipationRow[] {
  const basic = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'BASIC INFORMATION');
  const igns: string[] = [];
  const seenIgn = new Set<string>();
  for (const r of basic?.rows ?? []) {
    const ign = (r.cells[0] || '').trim();
    if (!ign) continue;
    const k = ign.toLowerCase();
    if (seenIgn.has(k)) continue;
    seenIgn.add(k);
    igns.push(ign);
  }

  const attTab = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'BOSS ATTENDANCE');
  const warTab = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'WAR ATTENDANCE');
  const fieldSet = new Set(FIELD_BOSSES.map((n) => n.toLowerCase()));
  const warSet = new Set([...WAR_BOSSES, ...CONQUEST_BOSSES].map((n) => n.toLowerCase()));

  const attHeaders = attTab?.meta.headers[0] ?? [];
  const fieldCols: number[] = [];
  for (let i = 2; i < attHeaders.length; i++) {
    const boss = String(attHeaders[i] ?? '').trim().toLowerCase();
    if (boss && fieldSet.has(boss)) fieldCols.push(i);
  }
  const warHeaders = warTab?.meta.headers[0] ?? [];
  const warCols: number[] = [];
  for (let i = 0; i < warHeaders.length; i++) {
    const boss = String(warHeaders[i] ?? '').trim().toLowerCase();
    if (boss && warSet.has(boss)) warCols.push(i);
  }

  const attByIgn = new Map<string, { cells: string[] }>();
  for (const r of attTab?.rows ?? []) {
    const k = (r.cells[0] || '').trim().toLowerCase();
    if (k && !attByIgn.has(k)) attByIgn.set(k, r);
  }
  const warByIgn = new Map<string, { cells: string[] }>();
  for (const r of warTab?.rows ?? []) {
    const k = (r.cells[0] || '').trim().toLowerCase();
    if (k && !warByIgn.has(k)) warByIgn.set(k, r);
  }

  const round1 = (n: number) => Math.round(n * 10) / 10;
  return igns.map((ign) => {
    const k = ign.toLowerCase();
    const ar = attByIgn.get(k);
    let attendedField = 0;
    for (const i of fieldCols) if (ar && intPoints(ar.cells[i]) > 0) attendedField++;
    const wr = warByIgn.get(k);
    let attendedWar = 0;
    for (const i of warCols) if (wr && intPoints(wr.cells[i]) > 0) attendedWar++;
    const field = fieldCols.length > 0 ? round1((attendedField / fieldCols.length) * 100) : 0;
    const war = warCols.length > 0 ? round1((attendedWar / warCols.length) * 100) : 0;
    return { ign, field, war, active: round1((field + war) / 2) };
  });
}

export interface AttendanceSummary {
  attended: number;
  missed: number;
  slots: number;
  kills: number;
  members: number;
  pct: number;
}

/**
 * Guild attendance roll-up for the overview/dashboard (mirrors the client's
 * attendanceStats). Computed server-side so members get the same numbers
 * without receiving the internal BOSS ATTENDANCE sheet.
 */
function computeAttendance(snap: Snapshot): AttendanceSummary | null {
  const basic = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'BASIC INFORMATION');
  if (!basic) return null;
  const members = new Set<string>();
  for (const row of basic.rows) {
    const k = (row.cells[0] || '').trim().toLowerCase();
    if (k) members.add(k);
  }
  if (members.size === 0) return null;

  const empty: AttendanceSummary = { attended: 0, missed: 0, slots: 0, kills: 0, members: members.size, pct: 0 };
  const attendance = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'BOSS ATTENDANCE');
  if (!attendance) return empty;

  const headers = attendance.meta.headers;
  const width = Math.max(attendance.meta.columnCount, ...headers.map((h) => h.length));
  const bossCols: number[] = [];
  for (let i = 2; i < width; i++) {
    if (headers.some((h) => String(h[i] ?? '').trim() !== '')) bossCols.push(i);
  }
  if (bossCols.length === 0) return empty;

  const rowsByIgn = new Map<string, { cells: string[] }>();
  for (const row of attendance.rows) {
    const k = (row.cells[0] || '').trim().toLowerCase();
    if (!k || !members.has(k) || rowsByIgn.has(k)) continue;
    rowsByIgn.set(k, row);
  }

  let attended = 0;
  for (const row of rowsByIgn.values()) {
    for (const col of bossCols) if ((row.cells[col] ?? '').trim() !== '') attended += 1;
  }
  const slots = members.size * bossCols.length;
  return {
    attended,
    missed: Math.max(0, slots - attended),
    slots,
    kills: bossCols.length,
    members: members.size,
    pct: slots > 0 ? (attended / slots) * 100 : 0,
  };
}

/**
 * Ensure WAR BOSS CONFIG exists and is seeded with the default war-boss
 * points. Sheet-only: created lazily so recording a war boss always has a
 * config to read (and admins can edit it directly).
 */
async function ensureWarBossConfig(): Promise<{ seeded: boolean; count: number }> {
  const meta = await sheets.getSpreadsheetMeta();
  if (!meta.sheets.some((s) => s.title === 'WAR BOSS CONFIG')) {
    await sheets.addSheet('WAR BOSS CONFIG');
  }
  const vals = await sheets.batchGetValues(['WAR BOSS CONFIG']);
  const rows = vals['WAR BOSS CONFIG'] || [];
  const have = new Set(rows.map((r) => (r[0] || '').trim()).filter(Boolean));
  const missing = [...WAR_BOSSES, ...CONQUEST_BOSSES].filter((name) => !have.has(name));
  const writes: { a1: string; values: string[][] }[] = [];
  if (rows.length === 0) {
    writes.push({ a1: 'A1', values: [['Boss', 'Points']] });
  }
  let last = rows.length > 0 ? rows.length : 1;
  for (const name of missing) {
    last += 1;
    writes.push({ a1: `A${last}`, values: [[name, String(WAR_BOSS_POINTS[name] ?? 1)]] });
  }
  if (writes.length === 0) return { seeded: false, count: 0 };
  await sheets.batchUpdateValues('WAR BOSS CONFIG', writes);
  noteTabMutation('WAR BOSS CONFIG');
  scheduleRefresh();
  return { seeded: true, count: missing.length };
}

api.get('/data', requireAuth, (req, res) => {
  const s = req.session!;
  const snap = getSnapshot();

  const clientRev = typeof req.query.rev === 'string' ? req.query.rev : '';
  if (clientRev && clientRev === snap.rev) {
    res.json({ rev: snap.rev, unchanged: true });
    return;
  }

  const isAdmin = s.role === 'ADMIN';
  const ign = s.ign.toLowerCase();

  const tabs = snap.tabs
    .filter((t) => isAdmin || !INTERNAL_TABS.includes(t.meta.title.toUpperCase()))
    .map((t) => ({
      meta: t.meta,
      rows:
        isAdmin || MEMBER_FULL_TABS.has(t.meta.title.toUpperCase())
          ? t.rows
          : t.rows.filter((r) => (r.cells[0] || '').trim().toLowerCase() === ign),
    }));

  const basic = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'BASIC INFORMATION');
  const roster: {
    ign: string;
    role: string;
    status: string;
    guild: string;
    cp: string;
    country: string;
    nickname: string;
    joined: string;
    notes: string;
    mainWeapon: string;
  }[] = [];
  if (basic) {
    const h = (basic.meta.headers[0] || []).map((x) => String(x).trim().toUpperCase());
    const roleI = h.indexOf('ROLE');
    const statusI = h.indexOf('STATUS');
    const guildI = h.indexOf('GUILD');
    const cpI = h.indexOf('CP');
    const countryI = h.indexOf('COUNTRY');
    const nicknameI = h.indexOf('NICKNAME');
    const joinedI = h.indexOf('DATE JOINED');
    const notesI = h.indexOf('NOTES');
    const equipment = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'EQUIPMENT');
    const eh = (equipment?.meta.headers[0] || []).map((x) => String(x).trim().toUpperCase());
    const mainWeaponI = eh.indexOf('MAIN WEAPON');
    const weapons = new Map<string, string>();
    if (mainWeaponI >= 0) {
      for (const r of equipment?.rows ?? []) {
        const rowIgn = (r.cells[0] || '').trim().toLowerCase();
        if (rowIgn) weapons.set(rowIgn, (r.cells[mainWeaponI] || '').trim());
      }
    }
    for (const r of basic.rows) {
      const rowIgn = (r.cells[0] || '').trim();
      if (!rowIgn) continue;
      roster.push({
        ign: rowIgn,
        role: roleI >= 0 ? (r.cells[roleI] || '').trim() : '',
        status: statusI >= 0 ? (r.cells[statusI] || '').trim() : '',
        guild: guildI >= 0 ? (r.cells[guildI] || '').trim() : '',
        cp: cpI >= 0 ? (r.cells[cpI] || '').trim() : '',
        country: countryI >= 0 ? (r.cells[countryI] || '').trim() : '',
        nickname: nicknameI >= 0 ? (r.cells[nicknameI] || '').trim() : '',
        joined: joinedI >= 0 ? (r.cells[joinedI] || '').trim() : '',
        notes: notesI >= 0 ? (r.cells[notesI] || '').trim() : '',
        mainWeapon: weapons.get(rowIgn.toLowerCase()) || '',
      });
    }
  }

  const attTab = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'BOSS ATTENDANCE');
  const configTab = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'BOSS CONFIG');
  // Members don't receive the raw BOSS CONFIG tab; expose just name + points.
  const bossConfig = (configTab?.rows ?? [])
    .map((r) => ({ name: (r.cells[0] || '').trim(), points: intPoints(r.cells[1]) }))
    .filter((b) => b.name);
  const configPoints = new Map<string, number>();
  for (const r of configTab?.rows ?? []) {
    const boss = (r.cells[0] || '').trim().toLowerCase();
    if (boss) configPoints.set(boss, intPoints(r.cells[1]));
  }
  const attHeaders = attTab?.meta.headers[0] ?? [];
  let perfect = 0;
  for (let i = 2; i < attHeaders.length; i++) {
    const boss = String(attHeaders[i] ?? '').trim().toLowerCase();
    if (!boss) continue;
    const configured = configPoints.get(boss);
    if (configured !== undefined) {
      perfect += configured;
    } else {
      const maxCell = Math.max(0, ...(attTab?.rows ?? []).map((r) => intPoints(r.cells[i])));
      perfect += maxCell;
    }
  }
  const leaderboard = (attTab?.rows ?? [])
    .map((r) => ({ ign: (r.cells[0] || '').trim(), points: intPoints(r.cells[1]), perfect }))
    .filter((m) => m.ign)
    .sort((a, b) => b.points - a.points || a.ign.localeCompare(b.ign));

  // Active participation is derived from the internal sheets; members get the
  // computed percentages without the sheets themselves.
  const participation = computeParticipation(snap);

  res.json({
    rev: snap.rev,
    ts: snap.ts,
    serverTime: Date.now(),
    role: s.role,
    username: s.username,
    ign: s.ign,
    tabs,
    roster,
    leaderboard,
    bossConfig,
    participation,
    attendance: computeAttendance(snap),
    avatars: avatarMap(),
    memberEdit: memberEditEnabled(),
    sheetUrl: config.spreadsheetId
      ? `https://docs.google.com/spreadsheets/d/${config.spreadsheetId}/edit`
      : '',
  });
});

api.get('/activity', requireAuth, requireAdmin, async (req, res) => {
  const rawLimit = Number(req.query.limit ?? 0);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 0;
  try {
    const result = await listActivity(limit);
    res.json(result);
  } catch (err) {
    console.error('[activity] read failed:', err instanceof Error ? err.message : err);
    bad(res, 502, 'Could not load the activity log');
  }
});

api.get('/media', requireAuth, async (_req, res) => {
  try {
    const library = await getMedia();
    res.json({
      folder: library.folder,
      folderUrl: library.folderUrl,
      tracks: library.tracks,
      fetchedAt: new Date(library.fetchedAt).toISOString(),
    });
  } catch (err) {
    console.error('[media] library read failed:', err instanceof Error ? err.message : err);
    bad(res, 502, 'Could not load the music library');
  }
});

// Public audio proxy: only tracks from the cached public Drive folder are allowed.
api.get('/media/:id/stream', (req, res) => {
  void streamMediaTrack(req, res);
});

// Lyrics embedded in a track's ID3 tag (null when the file has none).
api.get('/media/:id/lyrics', async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) {
    bad(res, 400, 'Invalid track');
    return;
  }
  try {
    const lyrics = await getTrackLyrics(id);
    res.json({ lyrics });
  } catch (err) {
    console.error('[media] lyrics read failed:', err instanceof Error ? err.message : err);
    bad(res, 502, 'Could not load the lyrics');
  }
});

/** True when the session may set or clear the avatar of `target`. */
function canUseAvatarTarget(s: { role: string; ign: string }, target: string): boolean {
  return s.role === 'ADMIN' || target.toLowerCase() === s.ign.trim().toLowerCase();
}

api.post('/profile/avatar', requireAuth, async (req, res) => {
  try {
    const s = req.session!;
    const target = avatarTarget(req);
    if (!target) return bad(res, 400, 'No member selected');
    if (!canUseAvatarTarget(s, target)) {
      return bad(res, 403, 'You can only change your own profile picture');
    }
    if (!rateLimit(`avatar:${s.username.toLowerCase()}`, 10, 10 * 60 * 1000)) {
      return bad(res, 429, 'Too many profile picture changes. Try again later.');
    }

    const dataUrl = String(req.body?.image ?? '');
    const match = /^data:image\/(?:png|jpe?g|webp);base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(dataUrl);
    if (!match) return bad(res, 400, 'Choose a PNG, JPEG, or WebP image');
    const input = Buffer.from(match[1], 'base64');
    if (input.length === 0) return bad(res, 400, 'The image is empty');
    if (input.length > MAX_AVATAR_BYTES) return bad(res, 413, 'Image is too large (max 4 MB)');

    let processed: Buffer;
    try {
      processed = await prepareAvatar(input);
    } catch {
      return bad(res, 400, 'That image could not be processed. Choose a PNG, JPEG, or WebP image.');
    }

    let stored: { url: string; key: string };
    try {
      stored = await storeAvatar(processed);
    } catch (err) {
      console.error('[avatar] upload failed:', err instanceof Error ? err.message : err);
      return bad(res, 500, 'Could not store the profile picture');
    }

    const result = await setAvatar(target, stored.url).catch(async (err) => {
      await deleteAvatarByUrl(stored.url).catch(() => undefined);
      throw err;
    });
    if (!result) {
      await deleteAvatarByUrl(stored.url).catch(() => undefined);
      return bad(res, 404, 'Member row not found');
    }
    if (result.previous && result.previous !== stored.url) {
      await deleteAvatarByUrl(result.previous).catch(() => undefined);
    }
    const tab = getTab('BASIC INFORMATION');
    if (tab && result.previous !== stored.url) {
      logEntries([
        makeCellEntry(tab, result.row, result.col, result.previous, stored.url, actorFor(req)),
      ]);
    }
    res.json({ url: stored.url });
  } catch (err) {
    if (notLoaded(err)) return bad(res, 503, NOT_READY_MSG);
    console.error('[avatar] request failed:', err instanceof Error ? err.message : err);
    if (!res.headersSent) bad(res, 500, 'Could not update the profile picture');
  }
});

api.delete('/profile/avatar', requireAuth, async (req, res) => {
  try {
    const s = req.session!;
    const target = avatarTarget(req);
    if (!target) return bad(res, 400, 'No member selected');
    if (!canUseAvatarTarget(s, target)) {
      return bad(res, 403, 'You can only change your own profile picture');
    }

    const result = await clearAvatar(target);
    if (!result) return bad(res, 404, 'Member row not found');
    if (result.previous) await deleteAvatarByUrl(result.previous).catch(() => undefined);
    const tab = getTab('BASIC INFORMATION');
    if (tab && result.col >= 0 && result.previous) {
      logEntries([makeCellEntry(tab, result.row, result.col, result.previous, '', actorFor(req))]);
    }
    res.json({ ok: true });
  } catch (err) {
    if (notLoaded(err)) return bad(res, 503, NOT_READY_MSG);
    console.error('[avatar] delete failed:', err instanceof Error ? err.message : err);
    if (!res.headersSent) bad(res, 500, 'Could not remove the profile picture');
  }
});

api.put('/tabs/:title/values', requireAuth, async (req, res) => {
  const title = decodeURIComponent(req.params.title);
  try {
    const tab = getTab(title);
    if (!tab) return bad(res, 404, 'Tab not found');
    if (title === config.credentialsTab) return bad(res, 403, 'This tab is not editable');

    const updates = req.body?.updates;
    if (!Array.isArray(updates) || updates.length === 0) {
      return bad(res, 400, 'No updates supplied');
    }
    if (updates.length > MAX_UPDATES) return bad(res, 400, 'Too many updates in one request');

    const s = req.session!;
    const isAdmin = s.role === 'ADMIN';
    if (!isAdmin && INTERNAL_TABS.includes(title.toUpperCase())) {
      return bad(res, 403, 'This tab is not editable');
    }
    const clean: { row: number; col: number; value: string }[] = [];

    for (const u of updates) {
      const row = Number(u?.row);
      const col = Number(u?.col);
      const value = String(u?.value ?? '');
      if (!Number.isInteger(row) || !Number.isInteger(col)) return bad(res, 400, 'Invalid update');
      if (row <= tab.meta.headerRows) return bad(res, 400, 'Cannot edit header rows');
      if (col < 0 || col >= tab.meta.columnCount) return bad(res, 400, 'Column out of range');
      if (value.length > MAX_VALUE_LEN) return bad(res, 400, 'Value too long');
      if (value.startsWith('=')) return bad(res, 400, 'Formulas are not allowed');
      if (!isAdmin) {
        if (col === 0) return bad(res, 403, 'You cannot change your IGN');
      }
      clean.push({ row, col, value });
    }

    if (!isAdmin) {
      const rows = [...new Set(clean.map((u) => u.row))];
      if (rows.length > 50) return bad(res, 400, 'Too many rows');
      const unknown: number[] = [];
      for (const rowNum of rows) {
        if (tab.rows.some((r) => r.row === rowNum)) {
          if (!rowBelongsTo(tab, rowNum, s.ign)) throw new ForbiddenRow(rowNum);
        } else {
          unknown.push(rowNum);
        }
      }
      if (unknown.length > 0) {
        const live = await sheets.getCells(unknown.map((r) => `${sheets.q(title)}!A${r}`));
        unknown.forEach((rowNum, i) => {
          const owner = ((live[i] || [])[0] || '').trim().toLowerCase();
          if (owner !== s.ign.trim().toLowerCase()) {
            throw new ForbiddenRow(rowNum);
          }
        });
      }
    }

    const previous = new Map<string, string>();
    for (const u of clean) previous.set(`${u.row}:${u.col}`, snapshotValue(tab, u.row, u.col));

    // USER_ENTERED parses leading "+", "-", "@" as formulas too (e.g.
    // +IMPORTXML(...)), so those cells are written RAW; everything else keeps
    // the normal parsing behavior it has today.
    const risky = clean.filter((u) => /^[+\-@]/.test(u.value));
    const plain = clean.filter((u) => !/^[+\-@]/.test(u.value));
    const byCell = (list: { row: number; col: number; value: string }[]) =>
      list.map((u) => ({ a1: `${sheets.columnLetter(u.col)}${u.row}`, values: [[u.value]] }));
    await sheets.batchUpdateValues(title, byCell(plain));
    await sheets.batchUpdateValues(title, byCell(risky), 'RAW');
    for (const u of clean) noteWrite(title, u.row, u.col, u.value);
    for (const u of clean) applyLocalWrite(title, u.row, u.col, u.value);

    const actor = actorFor(req);
    const entries = clean
      .map((u) => {
        const before = previous.get(`${u.row}:${u.col}`) ?? '';
        return before === u.value
          ? null
          : makeCellEntry(tab, u.row, u.col, before, u.value, actor);
      })
      .filter((e): e is NonNullable<typeof e> => e !== null);
    logEntries(entries);
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof ForbiddenRow) {
      return bad(res, 403, 'That row does not belong to your IGN');
    }
    if (notLoaded(err)) return bad(res, 503, NOT_READY_MSG);
    console.error('[write] cell update failed:', err);
    bad(res, 502, 'Could not write to the spreadsheet');
  }
});

api.post('/tabs/:title/rows', requireAuth, requireAdmin, async (req, res) => {
  const title = decodeURIComponent(req.params.title);
  try {
    const tab = getTab(title);
    if (!tab) return bad(res, 404, 'Tab not found');

    const cells = Array.isArray(req.body?.cells) ? req.body.cells.map((c: unknown) => String(c ?? '')) : null;
    if (!cells) return bad(res, 400, 'Row cells are required');
    if (cells.some((c: string) => c.length > MAX_VALUE_LEN)) return bad(res, 400, 'Value too long');
    if (cells.some((c: string) => c.startsWith('='))) return bad(res, 400, 'Formulas are not allowed');
    if (cells.length > tab.meta.columnCount) return bad(res, 400, 'Too many cells for this tab');
    if (!cells[0] || !cells[0].trim()) return bad(res, 400, 'IGN (first column) is required');
    if (tab.rows.some((r) => (r.cells[0] || '').trim().toLowerCase() === cells[0].trim().toLowerCase())) {
      return bad(res, 409, 'A row with this IGN already exists');
    }

    const padded = [...cells];
    while (padded.length < tab.meta.columnCount) padded.push('');
    // See the PUT handler above: rows containing "+", "-", "@" go in RAW.
    const raw = padded.some((c) => /^[+\-@]/.test(c));
    await sheets.appendRow(title, padded, tab.meta.columnCount, raw ? 'RAW' : 'USER_ENTERED');
    noteTabMutation(title);
    scheduleRefresh();
    res.json({ ok: true });
  } catch (err) {
    if (notLoaded(err)) return bad(res, 503, NOT_READY_MSG);
    console.error('[write] append row failed:', err);
    bad(res, 502, 'Could not add the row');
  }
});

api.delete('/tabs/:title/rows', requireAuth, requireAdmin, async (req, res) => {
  const title = decodeURIComponent(req.params.title);
  try {
    const tab = getTab(title);
    if (!tab) return bad(res, 404, 'Tab not found');

    const row = Number(req.query.row);
    if (!Number.isInteger(row) || row <= tab.meta.headerRows) return bad(res, 400, 'Invalid row');
    if (!tab.rows.some((r) => r.row === row)) return bad(res, 404, 'Row not found');

    await sheets.deleteRow(title, tab.meta.sheetId, row);
    noteTabMutation(title);
    scheduleRefresh();
    res.json({ ok: true });
  } catch (err) {
    if (notLoaded(err)) return bad(res, 503, NOT_READY_MSG);
    console.error('[write] delete row failed:', err);
    bad(res, 502, 'Could not delete the row');
  }
});

api.post('/admin/reset-member', requireAuth, requireAdmin, async (req, res) => {
  const ign = String(req.query.ign ?? '').trim();
  if (!ign) return bad(res, 400, 'IGN is required');
  try {
    const removed = await deleteCredentialByIgn(ign);
    res.json({ ok: true, removed });
  } catch (err) {
    console.error('[admin] reset member failed:', err);
    bad(res, 502, 'Could not reset the member password');
  }
});

api.post('/admin/settings', requireAuth, requireAdmin, async (req, res) => {
  const memberEdit = !!req.body?.memberEdit;
  try {
    const tab = getTab(config.settingsTab);
    const row = tab?.rows.find((r) => (r.cells[0] || '').trim().toLowerCase() === 'member_edit');
    const value = memberEdit ? 'on' : 'off';
    if (row) {
      await sheets.updateValues(config.settingsTab, `B${row.row}`, [[value]]);
      noteWrite(config.settingsTab, row.row, 1, value);
    } else {
      await sheets.updateValues(config.settingsTab, 'A2:B2', [['member_edit', value]]);
    }
    noteTabMutation(config.settingsTab);
    scheduleRefresh();
    res.json({ ok: true, memberEdit });
  } catch (err) {
    console.error('[admin] settings failed:', err);
    bad(res, 502, 'Could not save settings');
  }
});

api.post('/boss/config/seed', requireAuth, requireAdmin, async (_req, res) => {
  try {
    const tab = getTab('BOSS CONFIG');
    const have = new Set(
      (tab?.rows ?? []).map((r) => (r.cells[0] || '').trim()).filter(Boolean),
    );
    const missing = BOSS_NAMES.filter((name) => !have.has(name));
    const writes: { a1: string; values: string[][] }[] = [];
    if ((tab?.rows.length ?? 0) === 0) {
      writes.push({ a1: 'A1', values: [['Boss', 'Points']] });
    }
    let last = tab && tab.rows.length > 0 ? tab.rows[tab.rows.length - 1].row : 1;
    for (const name of missing) {
      last += 1;
      writes.push({ a1: `A${last}`, values: [[name, '1']] });
    }
    if (writes.length === 0) {
      return res.json({ ok: true, seeded: false, count: 0 });
    }
    await sheets.batchUpdateValues('BOSS CONFIG', writes);
    noteTabMutation('BOSS CONFIG');
    scheduleRefresh();
    res.json({ ok: true, seeded: true, count: missing.length });
  } catch (err) {
    console.error('[boss] seed config failed:', err);
    bad(res, 502, 'Could not seed boss config');
  }
});

api.post('/boss/war/config/seed', requireAuth, requireAdmin, async (_req, res) => {
  try {
    const result = await ensureWarBossConfig();
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[boss] seed war config failed:', err);
    bad(res, 502, 'Could not seed war boss config');
  }
});

api.post('/boss/attendance/record', requireAuth, requireAdmin, async (req, res) => {
  const boss = String(req.body?.boss ?? '').trim();
  const points = Number(req.body?.points);
  const raw = Array.isArray(req.body?.igns) ? req.body.igns : [];
  const seen = new Set<string>();
  const igns: string[] = [];
  for (const x of raw) {
    const name = String(x ?? '').trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    igns.push(name);
  }
  if (!boss) return bad(res, 400, 'Boss name is required');
  if (!Number.isFinite(points)) return bad(res, 400, 'Points are required');
  if (igns.length === 0) return bad(res, 400, 'No members supplied');

  try {
    const tab = getTab('BOSS ATTENDANCE');
    if (!tab) return bad(res, 404, 'BOSS ATTENDANCE tab not found');

    const newCol = Math.max(tab.meta.columnCount, 2);
    const col = sheets.columnLetter(newCol);

    const writes: { a1: string; values: string[][] }[] = [
      { a1: 'B1', values: [['TOTAL POINTS']] },
      { a1: `${col}1`, values: [[boss]] },
    ];

    const existing = new Set<string>();
    for (const r of tab.rows) {
      const key = (r.cells[0] || '').trim().toLowerCase();
      if (!key) continue;
      existing.add(key);
      let sum = 0;
      for (let i = 2; i < r.cells.length; i++) sum += intPoints(r.cells[i]);
      const hit = seen.has(key);
      if (hit) sum += points;
      writes.push({ a1: `${col}${r.row}`, values: [[hit ? String(points) : '']] });
      writes.push({ a1: `B${r.row}`, values: [[String(sum)]] });
    }

    const newRows: string[][] = [];
    for (const ign of igns) {
      if (existing.has(ign.toLowerCase())) continue;
      const cells = new Array(newCol + 1).fill('');
      cells[0] = ign;
      cells[1] = String(points);
      cells[newCol] = String(points);
      newRows.push(cells);
    }

    await sheets.batchUpdateValues('BOSS ATTENDANCE', writes);
    for (const cells of newRows) await sheets.appendRow('BOSS ATTENDANCE', cells, newCol + 1);
    noteTabMutation('BOSS ATTENDANCE');
    scheduleRefresh();
    res.json({ ok: true, column: boss });
  } catch (err) {
    console.error('[boss] record attendance failed:', err);
    bad(res, 502, 'Could not record attendance');
  }
});

api.post('/boss/distribute', requireAuth, requireAdmin, async (req, res) => {
  const pool = Number(req.body?.pool);
  if (!Number.isFinite(pool) || pool <= 0) {
    return bad(res, 400, 'A positive diamond pool is required');
  }

  try {
    const snap = getSnapshot();
    const attTab = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'BOSS ATTENDANCE');
    if (!attTab) return bad(res, 404, 'BOSS ATTENDANCE tab not found');

    const members = attTab.rows
      .map((r) => ({ ign: (r.cells[0] || '').trim(), points: intPoints(r.cells[1]) }))
      .filter((m) => m.ign)
      .sort((a, b) => b.points - a.points || a.ign.localeCompare(b.ign));
    const topPoints = members[0]?.points ?? 0;
    const threshold = topPoints > 0 ? Math.max(1, Math.round(topPoints * 0.4)) : 0;
    const band = members.filter((m) => threshold > 0 && m.points >= threshold);
    if (band.length === 0) return bad(res, 400, 'No points to distribute yet');

    const totalBandPoints = band.reduce((s, m) => s + m.points, 0);

    const diamonds = new Map<string, number>();
    for (const m of band) diamonds.set(m.ign, Math.round((pool * m.points) / totalBandPoints));
    const remainder = pool - [...diamonds.values()].reduce((s, n) => s + n, 0);
    diamonds.set(band[0].ign, (diamonds.get(band[0].ign) ?? 0) + remainder);

    const rows = members.map((m) => ({ ign: m.ign, points: m.points, diamonds: diamonds.get(m.ign) ?? 0 }));

    const distTab = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'BOSS DISTRIBUTION HISTORY');
    const header0 = distTab?.meta.headers[0] || [];
    const header1 = distTab?.meta.headers[1] || [];
    const date = distributionDate(new Date());

    let pointsCol = -1;
    for (let i = 1; i < header0.length; i += 2) {
      if ((header0[i] || '').trim() === date) {
        pointsCol = i;
        break;
      }
    }
    const appending = pointsCol === -1;
    if (appending) pointsCol = header1.length > 0 ? header1.length : 1;
    const rewardCol = pointsCol + 1;

    const ignRow = new Map<string, number>();
    for (const r of distTab?.rows ?? []) {
      const ign = (r.cells[0] || '').trim();
      if (ign && !ignRow.has(ign)) ignRow.set(ign, r.row);
    }

    const writes: { a1: string; values: string[][] }[] = [];
    if (appending) {
      writes.push({ a1: `${sheets.columnLetter(pointsCol)}1`, values: [[date]] });
      writes.push({ a1: `${sheets.columnLetter(pointsCol)}2`, values: [['Points']] });
      writes.push({ a1: `${sheets.columnLetter(rewardCol)}2`, values: [['Reward']] });
    }

    const newRows: string[][] = [];
    for (const m of rows) {
      const pts = m.points > 0 ? String(m.points) : '';
      const existing = ignRow.get(m.ign);
      if (existing) {
        writes.push({ a1: `${sheets.columnLetter(pointsCol)}${existing}`, values: [[pts]] });
        writes.push({ a1: `${sheets.columnLetter(rewardCol)}${existing}`, values: [[String(m.diamonds)]] });
      } else {
        const cells = new Array(rewardCol + 1).fill('');
        cells[0] = m.ign;
        cells[pointsCol] = pts;
        cells[rewardCol] = String(m.diamonds);
        newRows.push(cells);
      }
    }

    await sheets.batchUpdateValues('BOSS DISTRIBUTION HISTORY', writes);
    for (const cells of newRows) {
      await sheets.appendRow('BOSS DISTRIBUTION HISTORY', cells, rewardCol + 1);
    }

    const resetWrites: { a1: string; values: string[][] }[] = [];
    if (attTab.rows.length > 0) {
      const firstRow = attTab.rows[0].row;
      resetWrites.push({ a1: `B${firstRow}`, values: attTab.rows.map(() => ['']) });
      const cc = attTab.meta.columnCount;
      if (cc > 2) {
        const firstBossCol = sheets.columnLetter(2);
        const lastCol = sheets.columnLetter(cc - 1);
        const maxRow = attTab.rows[attTab.rows.length - 1].row;
        const blank = (rows: number) => Array.from({ length: rows }, () => new Array(cc - 2).fill(''));
        // Clear the boss-name header row(s) and every data row in the range.
        // Starting at row 1 with only rows.length values left the last data row
        // (and therefore its points) behind after a distribution.
        resetWrites.push({
          a1: `${firstBossCol}1:${lastCol}${attTab.meta.headerRows}`,
          values: blank(attTab.meta.headerRows),
        });
        const dataRows = maxRow - firstRow + 1;
        if (dataRows > 0) {
          resetWrites.push({
            a1: `${firstBossCol}${firstRow}:${lastCol}${maxRow}`,
            values: blank(dataRows),
          });
        }
      }
    }
    if (resetWrites.length > 0) await sheets.batchUpdateValues('BOSS ATTENDANCE', resetWrites);
    for (const r of attTab.rows) noteWrite('BOSS ATTENDANCE', r.row, 1, '');
    noteTabMutation('BOSS DISTRIBUTION HISTORY');
    noteTabMutation('BOSS ATTENDANCE');

    scheduleRefresh();
    res.json({ ok: true, date, pool, totalBandPoints, rows });
  } catch (err) {
    console.error('[boss] distribute failed:', err);
    bad(res, 502, 'Could not distribute diamonds');
  }
});

api.post('/boss/war/record', requireAuth, requireAdmin, async (req, res) => {
  const boss = String(req.body?.boss ?? '').trim();
  const raw = Array.isArray(req.body?.igns) ? req.body.igns : [];
  const seen = new Set<string>();
  const igns: string[] = [];
  for (const x of raw) {
    const name = String(x ?? '').trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    igns.push(name);
  }
  if (!boss) return bad(res, 400, 'Boss name is required');
  if (igns.length === 0) return bad(res, 400, 'No members supplied');
  if (![...WAR_BOSSES, ...CONQUEST_BOSSES].some((b) => b.toLowerCase() === boss.toLowerCase())) {
    return bad(res, 400, 'Boss is not a war boss');
  }

  try {
    const tab = getTab('WAR ATTENDANCE');
    if (!tab) return bad(res, 404, 'WAR ATTENDANCE tab not found');

    // point value for this boss (from WAR BOSS CONFIG, or the default)
    if (!getTab('WAR BOSS CONFIG')) {
      try {
        await ensureWarBossConfig();
      } catch (e) {
        console.error('[war] ensure config failed:', e);
      }
    }
    const warConfigTab = getTab('WAR BOSS CONFIG');
    const warConfigPoints = new Map<string, number>();
    for (const r of warConfigTab?.rows ?? []) {
      const name = (r.cells[0] || '').trim();
      if (name) warConfigPoints.set(name.toLowerCase(), intPoints(r.cells[1]));
    }
    const points =
      warConfigPoints.get(boss.toLowerCase()) ??
      WAR_BOSS_POINTS[boss] ??
      WAR_BOSS_POINTS[
        Object.keys(WAR_BOSS_POINTS).find((k) => k.toLowerCase() === boss.toLowerCase()) ?? ''
      ] ??
      1;

    const norm = (s: string) => String(s ?? '').trim().toUpperCase();
    const headers = [...(tab.meta.headers[0] || [])];
    while (headers.length < tab.meta.columnCount) headers.push('');
    if (!headers[0]) headers[0] = 'IGN';

    let totalIdx = headers.findIndex((h) => norm(h) === 'TOTAL POINTS' || norm(h) === 'TOTALPOINTS');
    let ratioIdx = headers.findIndex((h) => norm(h) === 'ATTENDANCE RATIO' || norm(h) === 'ATTENDANCERATIO');

    if (totalIdx === -1) { totalIdx = headers.length; headers.push('TOTAL POINTS'); }
    if (ratioIdx === -1) { ratioIdx = headers.length; headers.push('ATTENDANCE RATIO'); }
    // Always append a new column for this kill, even if the same boss was recorded
    // before (mirrors BOSS ATTENDANCE, which keeps one column per kill so
    // multiple weekly instances accumulate instead of overwriting).
    const bossIdx = headers.length;
    headers.push(boss);

    const finalCount = headers.length;
    const bossCols: number[] = [];
    for (let i = 0; i < headers.length; i++) {
      const h = norm(headers[i]);
      if (!h || h === 'IGN' || h === 'TOTAL POINTS' || h === 'TOTALPOINTS' || h === 'ATTENDANCE RATIO' || h === 'ATTENDANCERATIO') continue;
      bossCols.push(i);
    }
    const pointsForBoss = (name: string): number =>
      warConfigPoints.get(name.toLowerCase()) ??
      WAR_BOSS_POINTS[name] ??
      WAR_BOSS_POINTS[Object.keys(WAR_BOSS_POINTS).find((k) => k.toLowerCase() === name.toLowerCase()) ?? ''] ??
      1;
    // Max an IGN can earn this cycle: sum of the points of every recorded war boss.
    let maxPoints = 0;
    for (const ci of bossCols) maxPoints += pointsForBoss(String(headers[ci] ?? ''));

    const writes: { a1: string; values: string[][] }[] = [];
    // write any new headers
    for (let i = 0; i < headers.length; i++) {
      const col = sheets.columnLetter(i);
      // only write headers that are newly added (we track by comparing to original tab header)
      const orig = (tab.meta.headers[0] || [])[i];
      if (orig === undefined || String(orig ?? '').trim() === '') {
        writes.push({ a1: `${col}1`, values: [[headers[i]]] });
      }
    }

    const existingRows = new Map<string, number>();
    for (const r of tab.rows) {
      const key = (r.cells[0] || '').trim().toLowerCase();
      if (key && !existingRows.has(key)) existingRows.set(key, r.row);
    }

    const fmtRatio = (total: number) => (maxPoints > 0 ? `${((total / maxPoints) * 100).toFixed(1)}%` : '0%');

    // update existing rows
    for (const r of tab.rows) {
      const key = (r.cells[0] || '').trim().toLowerCase();
      if (!key) continue;
      const hit = seen.has(key);
      // read existing boss values across boss columns
      let total = 0;
      for (const ci of bossCols) {
        if (ci === bossIdx) {
          const v = hit ? points : 0;
          total += v;
          writes.push({ a1: `${sheets.columnLetter(ci)}${r.row}`, values: [[String(v)]] });
        } else {
          total += intPoints(r.cells[ci]);
        }
      }
      writes.push({ a1: `${sheets.columnLetter(totalIdx)}${r.row}`, values: [[String(total)]] });
      writes.push({ a1: `${sheets.columnLetter(ratioIdx)}${r.row}`, values: [[fmtRatio(total)]] });
    }

    // append new rows for scanned igns not present
    const newRows: string[][] = [];
    for (const ign of igns) {
      if (existingRows.has(ign.toLowerCase())) continue;
      const cells = new Array(finalCount).fill('');
      cells[0] = ign;
      for (const ci of bossCols) {
        cells[ci] = ci === bossIdx ? String(points) : '0';
      }
      cells[totalIdx] = String(points);
      cells[ratioIdx] = fmtRatio(points);
      newRows.push(cells);
    }
    // also ensure absent scanned? already handled (existing rows updated with 0 for non-scanned)

    await sheets.batchUpdateValues('WAR ATTENDANCE', writes);
    for (const cells of newRows) await sheets.appendRow('WAR ATTENDANCE', cells, finalCount);

    noteTabMutation('WAR ATTENDANCE');
    scheduleRefresh();
    res.json({ ok: true, boss, instances: bossCols.length });
  } catch (err) {
    console.error('[war] record failed:', err);
    bad(res, 502, 'Could not record war attendance');
  }
});

api.post('/boss/war/distribute', requireAuth, requireAdmin, async (req, res) => {
  const pool = Number(req.body?.pool);
  if (!Number.isFinite(pool) || pool <= 0) {
    return bad(res, 400, 'A positive diamond pool is required');
  }

  try {
    const snap = getSnapshot();
    const warTab = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'WAR ATTENDANCE');
    const histTab = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'WAR DISTRIBUTION HISTORY');
    if (!warTab) return bad(res, 404, 'WAR ATTENDANCE tab not found');
    if (!histTab) return bad(res, 404, 'WAR DISTRIBUTION HISTORY tab not found');

    const norm = (s: string) => String(s ?? '').trim().toUpperCase();
    const wHeaders = warTab.meta.headers[0] || [];
    const totalIdx = wHeaders.findIndex((h) => norm(String(h)) === 'TOTAL POINTS' || norm(String(h)) === 'TOTALPOINTS');

    // Every IGN recorded in this war cycle, deduped case-insensitively.
    const seenIgn = new Set<string>();
    const allMembers = warTab.rows
      .map((r) => {
        const ign = (r.cells[0] || '').trim();
        const points = totalIdx >= 0 ? intPoints(r.cells[totalIdx]) : 0;
        return { ign, points };
      })
      .filter((m) => {
        if (!m.ign) return false;
        const key = m.ign.toLowerCase();
        if (seenIgn.has(key)) return false;
        seenIgn.add(key);
        return true;
      });

    // Every attendee with points shares the pool; there is no minimum threshold.
    const members = allMembers.filter((m) => m.points > 0);

    if (members.length === 0) return bad(res, 400, 'No war attendance points to distribute');

    const totalPoints = members.reduce((s, m) => s + m.points, 0);
    const diamonds = new Map<string, number>();
    for (const m of members) {
      diamonds.set(m.ign, totalPoints > 0 ? Math.round((pool * m.points) / totalPoints) : 0);
    }
    const remainder = pool - [...diamonds.values()].reduce((s, n) => s + n, 0);
    if (members.length > 0) {
      diamonds.set(members[0].ign, (diamonds.get(members[0].ign) ?? 0) + remainder);
    }

    const rows = members
      .map((m) => ({ ign: m.ign, points: m.points, diamonds: diamonds.get(m.ign) ?? 0 }))
      .sort((a, b) => b.points - a.points || a.ign.localeCompare(b.ign));

    const date = distributionDate(new Date());
    const hHeaders = histTab.meta.headers[0] || ['IGN'];
    const hHeaders1 = histTab.meta.headers[1] || [];
    // dated column pair: TOTAL POINTS (points) + Reward (diamonds). No ATTENDANCE RATIO.
    let pointsCol = -1;
    for (let i = 1; i < hHeaders.length; i += 2) {
      if (String(hHeaders[i] ?? '').trim() === date) { pointsCol = i; break; }
    }
    const appending = pointsCol === -1;
    if (appending) pointsCol = hHeaders1.length > 0 ? hHeaders1.length : 1;
    const rewardCol = pointsCol + 1;

    const ignRow = new Map<string, number>();
    for (const r of histTab.rows) {
      const ign = (r.cells[0] || '').trim().toLowerCase();
      if (ign && !ignRow.has(ign)) ignRow.set(ign, r.row);
    }

    const writes: { a1: string; values: string[][] }[] = [];
    if (appending) {
      writes.push({ a1: `${sheets.columnLetter(pointsCol)}1`, values: [[date]] });
      writes.push({ a1: `${sheets.columnLetter(pointsCol)}2`, values: [['TOTAL POINTS']] });
      writes.push({ a1: `${sheets.columnLetter(rewardCol)}2`, values: [['Reward']] });
    }

    const newRows: string[][] = [];
    for (const m of rows) {
      const pts = m.points > 0 ? String(m.points) : '';
      const existing = ignRow.get(m.ign.toLowerCase());
      if (existing) {
        writes.push({ a1: `${sheets.columnLetter(pointsCol)}${existing}`, values: [[pts]] });
        writes.push({ a1: `${sheets.columnLetter(rewardCol)}${existing}`, values: [[String(m.diamonds)]] });
      } else {
        const cells = new Array(rewardCol + 1).fill('');
        cells[0] = m.ign;
        cells[pointsCol] = pts;
        cells[rewardCol] = String(m.diamonds);
        newRows.push(cells);
      }
    }

    await sheets.batchUpdateValues('WAR DISTRIBUTION HISTORY', writes);
    for (const cells of newRows) await sheets.appendRow('WAR DISTRIBUTION HISTORY', cells, rewardCol + 1);

    // Reset WAR ATTENDANCE for the next cycle.
    const warReset: { a1: string; values: string[][] }[] = [];
    const warMaxRow = warTab.rows.length > 0 ? warTab.rows[warTab.rows.length - 1].row : 1;
    const warFirstRow = warTab.rows.length > 0 ? warTab.rows[0].row : 2;
    const warColCount = warTab.meta.columnCount;
    const warNorm = (s: string) => String(s ?? '').trim().toUpperCase();
    const warHeaders = warTab.meta.headers[0] || [];
    const warBossCols: number[] = [];
    for (let i = 0; i < warColCount; i++) {
      const h = warNorm(String(warHeaders[i] ?? ''));
      if (h && h !== 'IGN' && h !== 'TOTAL POINTS' && h !== 'TOTALPOINTS' && h !== 'ATTENDANCE RATIO' && h !== 'ATTENDANCERATIO') {
        warBossCols.push(i);
      }
    }
    if (warColCount > 1) {
      for (const ci of warBossCols) {
        const col = sheets.columnLetter(ci);
        warReset.push({ a1: `${col}1`, values: [['']] });
      }
      const firstDataCol = sheets.columnLetter(1);
      const lastDataCol = sheets.columnLetter(warColCount - 1);
      const dataRows = warMaxRow - warFirstRow + 1;
      if (dataRows > 0) {
        warReset.push({
          a1: `${firstDataCol}${warFirstRow}:${lastDataCol}${warMaxRow}`,
          values: Array.from({ length: dataRows }, () => new Array(warColCount - 1).fill('')),
        });
      }
    }
    if (warReset.length > 0) await sheets.batchUpdateValues('WAR ATTENDANCE', warReset);
    for (const r of warTab.rows) noteWrite('WAR ATTENDANCE', r.row, 1, '');

    noteTabMutation('WAR DISTRIBUTION HISTORY');
    noteTabMutation('WAR ATTENDANCE');
    scheduleRefresh();
    res.json({ ok: true, date, pool, totalBandPoints: totalPoints, rows });
  } catch (err) {
    console.error('[war] distribute failed:', err);
    bad(res, 502, 'Could not distribute war attendance');
  }
});

api.post('/boss/participation/distribute', requireAuth, requireAdmin, async (_req, res) => {
  try {
    const snap = getSnapshot();
    const histTab = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'ACTIVE PARTICIPATION HISTORY');
    if (!histTab) return bad(res, 404, 'ACTIVE PARTICIPATION HISTORY tab not found');

    const attTab = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'BOSS ATTENDANCE');
    const warTab = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'WAR ATTENDANCE');
    const attBossCols = (attTab?.meta.headers[0] || []).slice(2).filter((h) => String(h ?? '').trim() !== '');
    const warBossCols = (warTab?.meta.headers[0] || []).filter((h) => {
      const n = String(h ?? '').trim().toUpperCase();
      return n && n !== 'IGN' && n !== 'TOTAL POINTS' && n !== 'TOTALPOINTS' && n !== 'ATTENDANCE RATIO' && n !== 'ATTENDANCERATIO';
    });
    // Only archive when BOTH attendances still have recorded data - otherwise one
    // of them has already been reset and the archive would be incomplete.
    if (attBossCols.length === 0 || warBossCols.length === 0) {
      return res.json({ ok: true, skipped: true, reason: 'missing data' });
    }

    const participation = computeParticipation(snap);
    const date = distributionDate(new Date());
    const header0 = histTab.meta.headers[0] || ['IGN'];
    const existingCol = header0.findIndex((h) => String(h ?? '').trim() === date);
    const colIndex = existingCol >= 0 ? existingCol : header0.length;
    const letter = sheets.columnLetter(colIndex);

    const rowByIgn = new Map<string, number>();
    for (const r of histTab.rows) {
      const ign = (r.cells[0] || '').trim().toLowerCase();
      if (ign && !rowByIgn.has(ign)) rowByIgn.set(ign, r.row);
    }

    const writes: { a1: string; values: string[][] }[] = [];
    if (!String(header0[0] ?? '').trim()) writes.push({ a1: 'A1', values: [['IGN']] });
    if (existingCol < 0) writes.push({ a1: `${letter}1`, values: [[date]] });

    const newRows: string[][] = [];
    for (const p of participation) {
      const value = `${p.active.toFixed(1)}%`;
      const row = rowByIgn.get(p.ign.trim().toLowerCase());
      if (row) {
        writes.push({ a1: `${letter}${row}`, values: [[value]] });
      } else {
        const cells = new Array(colIndex + 1).fill('');
        cells[0] = p.ign;
        cells[colIndex] = value;
        newRows.push(cells);
      }
    }

    await sheets.batchUpdateValues('ACTIVE PARTICIPATION HISTORY', writes);
    for (const cells of newRows) await sheets.appendRow('ACTIVE PARTICIPATION HISTORY', cells, colIndex + 1);

    noteTabMutation('ACTIVE PARTICIPATION HISTORY');
    scheduleRefresh();
    res.json({ ok: true, date, count: participation.length });
  } catch (err) {
    console.error('[participation] distribute failed:', err);
    bad(res, 502, 'Could not write active participation history');
  }
});

const ATTENDANCE_PROMPT = `You transcribe player names from a game guild screenshot.
Output ONLY the player names visible in the image, one per line, in reading order.
Rules:
- Transcribe each name exactly as displayed, including decorations, spaces, punctuation, symbols and mixed scripts (e.g. "A \u00b7 \u536dTotik\u536d", "A . y").
- Do NOT correct spelling, do NOT translate.
- Do not output CP numbers, stat values, UI labels, headers, buttons, guild names or anything that is not a player name.
- No numbering, no bullets, no quotes, no commentary.
- If no player names are visible, output nothing.`;

const CP_PROMPT = `You read combat-power (CP) rows from a game guild screenshot.
For every visible member row, output one line: <player name>\t<combat power>
Rules:
- Transcribe the player name exactly as displayed, including decorations, spaces, punctuation, symbols and mixed scripts.
- Output the combat power as digits only (no commas, spaces or symbols).
- One line per row, in reading order. No headers, no numbering, no bullets, no quotes, no commentary.
- Skip a row if its name or number is unreadable.`;

/**
 * Column-A names the client matches a scan against, used as an in-prompt
 * spelling hint. Vision models are noticeably weaker on short Hangul names
 * than on Latin ones ("황제오야파파" came back as "황에오빠의백"), but when the
 * valid spellings are in the prompt the same model returns them exactly.
 */
const ROSTER_TABS: Record<'attendance' | 'cp', string[]> = {
  attendance: ['BASIC INFORMATION', 'BOSS ATTENDANCE'],
  cp: ['BASIC INFORMATION'],
};

function rosterNames(flow: 'attendance' | 'cp'): string[] {
  try {
    const snap = getSnapshot();
    const names = new Set<string>();
    for (const title of ROSTER_TABS[flow]) {
      const tab = snap.tabs.find((t) => t.meta.title.toUpperCase() === title);
      for (const row of tab?.rows ?? []) {
        const name = (row.cells[0] || '').trim();
        if (name) names.add(name);
      }
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  } catch {
    // Reading the screenshot must not depend on the sheet snapshot.
    return [];
  }
}

/** Append the guild roster to a reader prompt, when there is a sane amount of it. */
function withRoster(prompt: string, names: string[]): string {
  if (names.length === 0 || names.length > 300) return prompt;
  return `${prompt}
- This guild's member names are listed below. When a name in the image is one of these members, output that member's name exactly as written in the list (same spelling, spacing and symbols). Names that are not on the list must still be transcribed as displayed.
- Only include names you can actually see in the image. Never add a roster name that is not visible.
Guild roster (one name per line):
${names.join('\n')}`;
}

interface ChatCompletionResponse {
  error?: { message?: string };
  choices?: { message?: { content?: string } }[];
}

interface GeminiResponse {
  error?: { code?: number; message?: string };
  candidates?: { content?: { parts?: { text?: string }[] } }[];
}

/**
 * OCR timing budget. A vision read normally returns in under two seconds, so
 * these are ceilings for the bad cases (provider queueing, quota errors,
 * upstream outages), not the expected timings.
 *
 * - ONE attempt never waits longer than OCR_ATTEMPT_TIMEOUT_MS.
 * - One provider (all its models) never spends longer than OCR_PROVIDER_BUDGET_MS.
 * - A fallback provider is started once the primary has been busy for
 *   OCR_HEDGE_DELAY_MS, instead of waiting for the primary to fail first.
 * - The endpoint as a whole gives up after OCR_DEADLINE_MS.
 */
const OCR_ATTEMPT_TIMEOUT_MS = 15_000;
const OCR_PROVIDER_BUDGET_MS = 20_000;
const OCR_HEDGE_DELAY_MS = 2_500;
const OCR_DEADLINE_MS = 30_000;

/** Raised when the whole request ran out of its OCR_DEADLINE_MS budget. */
class OcrDeadlineExceeded extends Error {}

/**
 * Shared client for OpenAI-compatible chat-completions OCR readers (Groq,
 * DeepSeek). The request/response shapes are identical; only the URL, key,
 * model and a few body extras differ.
 */
async function readWithOpenAiChat(
  image: string,
  prompt: string,
  opts: {
    url: string;
    apiKey: string;
    model: string;
    extraBody?: Record<string, unknown>;
    timeoutMs?: number;
  },
): Promise<string> {
  let upstream: globalThis.Response;
  try {
    upstream = await fetch(opts.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({
        model: opts.model,
        messages: [
          { role: 'system', content: prompt },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Transcribe the player names in this screenshot.' },
              { type: 'image_url', image_url: { url: image } },
            ],
          },
        ],
        ...(opts.extraBody ?? {}),
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? OCR_ATTEMPT_TIMEOUT_MS),
    });
  } catch (err) {
    // undici only says "fetch failed"; the cause carries ENOTFOUND/EAI_AGAIN/…
    throw new Error(describeFetchError(err));
  }
  const data = (await upstream.json().catch(() => null)) as ChatCompletionResponse | null;
  if (!upstream.ok) {
    throw new Error(String(data?.error?.message ?? `HTTP ${upstream.status}`));
  }
  const text = String(data?.choices?.[0]?.message?.content ?? '');
  if (!text.trim()) throw new Error('empty reading');
  return text;
}

async function readWithGroq(image: string, prompt: string): Promise<string> {
  return readWithOpenAiChat(image, prompt, {
    url: 'https://api.groq.com/openai/v1/chat/completions',
    apiKey: config.groqApiKey,
    model: 'qwen/qwen3.8-27b',
    extraBody: { temperature: 0, reasoning_format: 'hidden', max_tokens: 1000 },
  });
}

async function readWithDeepSeek(image: string, prompt: string): Promise<string> {
  return readWithOpenAiChat(image, prompt, {
    url: 'https://api.deepseek.com/chat/completions',
    apiKey: config.deepseekApiKey,
    model: 'deepseek-flash',
    extraBody: { stream: false },
  });
}

/**
 * Model order matters here. The flash-lite models read a full-size phone
 * screenshot in 2-4 s. The bigger flash models are not usable for OCR:
 * `gemini-3.8-flash` and `gemini-3.7-flash` accept `thinkingBudget: 0` but
 * then never answer at all — the request just hangs until it is aborted, so
 * putting them first turned every scan into a 504. They stay at the end, with
 * their default thinking config, purely as a last resort.
 */
const GEMINI_MODELS: { model: string; generationConfig?: Record<string, unknown> }[] = [
  { model: 'gemini-3.5-flash-lite' },
  { model: 'gemini-3.1-flash-lite', generationConfig: { thinkingConfig: { thinkingBudget: 0 } } },
  { model: 'gemini-3.8-flash' },
];

/** One failed Gemini attempt, with the real cause and whether a retry is sane. */
class GeminiAttemptError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly transient: boolean,
  ) {
    super(message);
    this.name = 'GeminiAttemptError';
  }
}

/** Single Gemini request; returns the reading or throws GeminiAttemptError. */
async function geminiAttempt(
  model: string,
  generationConfig: Record<string, unknown> | undefined,
  image: { mime: string; data: string },
  prompt: string,
  timeoutMs: number,
): Promise<string> {
  let upstream: globalThis.Response;
  try {
    upstream = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.geminiApiKey },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: 'Read this screenshot.' },
                { inline_data: { mime_type: image.mime, data: image.data } },
              ],
            },
          ],
          systemInstruction: { parts: [{ text: prompt }] },
          ...(generationConfig ? { generationConfig } : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
  } catch (err) {
    // Keep the nested cause: a bare "fetch failed" cannot be told apart from a
    // DNS failure, a refused IPv6 route, a TLS error or a reset connection.
    throw new GeminiAttemptError(
      describeFetchError(err),
      0,
      isTransientNetworkError(err),
    );
  }
  let body: GeminiResponse | null = null;
  try {
    body = (await upstream.json()) as GeminiResponse;
  } catch (err) {
    if (upstream.ok) {
      throw new GeminiAttemptError(describeFetchError(err), 0, isTransientNetworkError(err));
    }
  }
  if (upstream.ok) {
    const text = (body?.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('\n');
    if (text.trim()) return text;
    throw new GeminiAttemptError('empty reading', upstream.status, false);
  }
  const status = body?.error?.code ?? upstream.status;
  const message = String(body?.error?.message ?? '').split('\n')[0] || `HTTP ${status}`;
  throw new GeminiAttemptError(message, status, status === 429 || status >= 500);
}

async function readWithGemini(image: string, prompt: string): Promise<string> {
  const mime = image.slice(image.indexOf('data:') + 5, image.indexOf(';'));
  const data = image.slice(image.indexOf(',') + 1);
  const deadline = Date.now() + OCR_PROVIDER_BUDGET_MS;
  let lastError = '';
  for (const { model, generationConfig } of GEMINI_MODELS) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining < 2_000) {
        lastError = lastError || `${model}: skipped, OCR provider budget exhausted`;
        break;
      }
      try {
        return await geminiAttempt(
          model,
          generationConfig,
          { mime, data },
          prompt,
          Math.min(OCR_ATTEMPT_TIMEOUT_MS, remaining),
        );
      } catch (err) {
        const failure =
          err instanceof GeminiAttemptError
            ? err
            : new GeminiAttemptError(describeFetchError(err), 0, false);
        lastError = `${model}: ${failure.message}`;
        if (failure.status === 401 || failure.status === 403) throw new Error(lastError);
        // One quick retry for a reset/refused connection; a model that answered
        // with a real error or an empty reading moves straight to the next one.
        if (!failure.transient || attempt === 2) break;
        await delay(300);
      }
    }
  }
  throw new Error(lastError || 'Gemini request failed');
}

function readerFor(provider: string): { name: string; key: string; read: (image: string, prompt: string) => Promise<string> } | null {
  switch (provider) {
    case 'groq':
      return { name: 'Groq', key: config.groqApiKey, read: readWithGroq };
    case 'gemini':
      return { name: 'Gemini', key: config.geminiApiKey, read: readWithGemini };
    case 'deepseek':
      return { name: 'DeepSeek', key: config.deepseekApiKey, read: readWithDeepSeek };
    default:
      return null;
  }
}

type OcrReader = { name: string; key: string; read: (image: string, prompt: string) => Promise<string> };

let loggedOcrOrder = '';

/** Validation shared by every OCR endpoint: image shape + provider config. */
function prepareOcrReaders(
  image: string,
): { ok: true; ready: OcrReader[] } | { ok: false; status: number; error: string } {
  if (!image.startsWith('data:image/') || !image.includes(';base64,')) {
    return { ok: false, status: 400, error: 'A base64 image data URL is required' };
  }
  if (image.length > 12_000_000) return { ok: false, status: 413, error: 'Image is too large' };

  const chosen = config.aiProviders.map(readerFor);
  if (chosen.some((r) => r === null)) {
    return { ok: false, status: 400, error: `Unknown AI_PROVIDER value: ${config.aiProviders.join(', ')}` };
  }
  // AI_PROVIDER sets the order, but any other provider that has a key is still
  // a useful last-resort fallback: a single-provider deploy used to turn one
  // provider's rate-limit or outage into a hard OCR failure.
  const ordered = [...config.aiProviders];
  for (const provider of ['groq', 'gemini', 'deepseek']) {
    if (!ordered.includes(provider)) ordered.push(provider);
  }
  const ready = ordered
    .map(readerFor)
    .filter((r): r is NonNullable<typeof r> => r !== null && r.key !== '');
  if (ready.length === 0) {
    return { ok: false, status: 503, error: 'No AI reader key is configured on the server' };
  }
  // Groq first: it's the fastest vision reader, so it takes the primary slot
  // and the remaining providers hedge behind it. The rest keep their configured
  // order.
  ready.sort((a, b) => Number(b.name === 'Groq') - Number(a.name === 'Groq'));
  // Log the order once (and whenever it changes) so a deploy can be checked for
  // a missing provider key without exposing the keys themselves.
  const order = ready.map((r) => r.name).join(' -> ');
  if (order !== loggedOcrOrder) {
    loggedOcrOrder = order;
    console.log(`[ocr] provider order: ${order}`);
  }
  return { ok: true, ready };
}

/** Run `promise`, rejecting with OcrDeadlineExceeded after `ms`. */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new OcrDeadlineExceeded(`OCR gave up after ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function runOcrReader(
  image: string,
  prompt: string,
): Promise<{ ok: true; text: string } | { ok: false; status: number; error: string }> {
  const prep = prepareOcrReaders(image);
  if (!prep.ok) return prep;

  const errors: string[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];

  /**
   * One provider attempt that starts now (`delayMs` 0) or after the hedge
   * delay, and that can also be started early if the primary fails first.
   */
  const provider = (reader: OcrReader, delayMs: number): { promise: Promise<string>; start: () => void } => {
    let start!: () => void;
    const promise = new Promise<string>((resolve, reject) => {
      let fired = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      start = () => {
        if (fired) return;
        fired = true;
        if (timer) clearTimeout(timer);
        reader.read(image, prompt).then(resolve, (err) => {
          console.error(`[ocr] ${reader.name} failed:`, err);
          errors.push(`${reader.name}: ${(err as Error).message}`);
          reject(err);
        });
      };
      if (delayMs > 0) {
        timer = setTimeout(start, delayMs);
        timers.push(timer);
      } else {
        start();
      }
    });
    return { promise, start };
  };

  // Hedge instead of chaining. The primary starts immediately and every
  // fallback starts once the primary has been busy for OCR_HEDGE_DELAY_MS, so a
  // provider that is queued upstream can no longer block the scan for its full
  // timeout before the next one is even tried. The first success wins and the
  // whole request is capped by OCR_DEADLINE_MS.
  const [primary, ...fallbacks] = prep.ready;
  const primarySlot = provider(primary, 0);
  const fallbackSlots = fallbacks.map((reader) => provider(reader, OCR_HEDGE_DELAY_MS));

  // A fast primary failure should not sit out the hedge delay: start the
  // fallbacks the moment there is nothing left to wait for.
  primarySlot.promise.catch(() => {
    for (const slot of fallbackSlots) slot.start();
  });

  try {
    const text = await withDeadline(
      Promise.any([primarySlot.promise, ...fallbackSlots.map((slot) => slot.promise)]),
      OCR_DEADLINE_MS,
    );
    return { ok: true, text };
  } catch (err) {
    const timedOut =
      err instanceof OcrDeadlineExceeded ||
      (errors.length > 0 && errors.every((e) => /abort|tim(ed)? ?out|budget exhausted/i.test(e)));
    if (timedOut) {
      console.error('[ocr] timed out:', errors.join(' | ') || (err as Error).message);
      return { ok: false, status: 504, error: 'The screenshot reader timed out. Try again in a moment.' };
    }
    return { ok: false, status: 502, error: errors.join(' | ') || 'All AI readers failed' };
  } finally {
    // A provider that answered before the hedge delay must not leave its timer
    // armed: otherwise it fires a pointless fallback request after the response
    // has already been sent.
    for (const timer of timers) clearTimeout(timer);
  }
}

api.post('/ocr/attendance', requireAuth, requireAdmin, async (req, res) => {
  const prompt = withRoster(ATTENDANCE_PROMPT, rosterNames('attendance'));
  const result = await runOcrReader(String(req.body?.image ?? ''), prompt);
  if (!result.ok) return bad(res, result.status, result.error);
  res.json({ text: result.text });
});

api.post('/ocr/cp', requireAuth, requireAdmin, async (req, res) => {
  // Same hedging reader as attendance: the first provider that produces a
  // reading answers, and fallbacks only start if the primary is slow, so a
  // failing secondary provider can no longer hold the whole response. The
  // client still accepts an array so the response shape is unchanged.
  const prompt = withRoster(CP_PROMPT, rosterNames('cp'));
  const result = await runOcrReader(String(req.body?.image ?? ''), prompt);
  if (!result.ok) return bad(res, result.status, result.error);
  res.json({ texts: [result.text] });
});

api.post('/cp/update', requireAuth, requireAdmin, async (req, res) => {
  const items = req.body?.items;
  if (!Array.isArray(items) || items.length === 0) return bad(res, 400, 'No CP items supplied');

  try {
    const snap = getSnapshot();
    const basic = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'BASIC INFORMATION');
    const cpHist = snap.tabs.find((t) => t.meta.title.toUpperCase() === 'CP HISTORY');
    if (!basic) return bad(res, 404, 'BASIC INFORMATION tab not found');
    if (!cpHist) return bad(res, 404, 'CP HISTORY tab not found');

    const clean: { ign: string; cp: string }[] = [];
    for (const it of items) {
      const ign = String(it?.ign ?? '').trim();
      const cp = formatCp(String(it?.cp ?? ''));
      if (!ign || !cp) continue;
      if (clean.some((c) => c.ign.toLowerCase() === ign.toLowerCase())) continue;
      clean.push({ ign, cp });
    }
    if (clean.length === 0) return bad(res, 400, 'No valid CP items supplied');

    const basicRow = new Map<string, number>();
    for (const r of basic.rows) {
      const ign = (r.cells[0] || '').trim();
      if (ign && !basicRow.has(ign)) basicRow.set(ign, r.row);
    }
    const histRow = new Map<string, number>();
    for (const r of cpHist.rows) {
      const ign = (r.cells[0] || '').trim();
      if (ign && !histRow.has(ign)) histRow.set(ign, r.row);
    }

    const header0 = cpHist.meta.headers[0] || ['IGN'];
    const date = distributionDate(new Date());
    const existingCol = header0.findIndex((h) => String(h ?? '').trim() === date);
    const reusedColumn = existingCol >= 0;
    const colIndex = reusedColumn ? existingCol : header0.length;
    const letter = sheets.columnLetter(colIndex);

    const basicWrites: { a1: string; values: string[][] }[] = [];
    const histWrites: { a1: string; values: string[][] }[] = reusedColumn
      ? []
      : [{ a1: `${letter}1`, values: [[date]] }];
    const newRows: string[][] = [];

    // Discover the CP column by header name, exactly like GET /data does.
    // Fall back to column B (index 1) when no CP header exists — that is the
    // only layout that works today. Never column A (the IGN column).
    const basicHeaders = (basic.meta.headers[0] || []).map((x) => String(x).trim().toUpperCase());
    let cpCol = basicHeaders.indexOf('CP');
    if (cpCol < 1) cpCol = 1;

    for (const it of clean) {
      const bRow = basicRow.get(it.ign);
      if (bRow) basicWrites.push({ a1: `${sheets.columnLetter(cpCol)}${bRow}`, values: [[it.cp]] });
      const hRow = histRow.get(it.ign);
      if (hRow) {
        histWrites.push({ a1: `${letter}${hRow}`, values: [[it.cp]] });
      } else {
        const cells = new Array(colIndex + 1).fill('');
        cells[0] = it.ign;
        cells[colIndex] = it.cp;
        newRows.push(cells);
      }
    }

    await sheets.batchUpdateValues('BASIC INFORMATION', basicWrites);
    await sheets.batchUpdateValues('CP HISTORY', histWrites);
    for (const cells of newRows) {
      await sheets.appendRow('CP HISTORY', cells, colIndex + 1);
    }
    for (const it of clean) {
      const bRow = basicRow.get(it.ign);
      if (bRow) noteWrite('BASIC INFORMATION', bRow, cpCol, it.cp);
    }
    noteTabMutation('BASIC INFORMATION');
    noteTabMutation('CP HISTORY');

    scheduleRefresh();
    res.json({ ok: true, date, count: clean.length, items: clean, reusedColumn });
  } catch (err) {
    console.error('[cp] update failed:', err);
    bad(res, 502, 'Could not update CP');
  }
});
