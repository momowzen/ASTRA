import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DataResponse, TabData } from '../types';
import { BOSSES } from '../bosses';
import type { Boss } from '../bosses';
import { addRow, ApiError, recordAttendance, recordWarAttendance, saveCells, seedBossConfig } from '../api';
import { ocrVariants, scanParty } from '../ocr';
import { useLang } from '../i18n';
import { bossLabel } from '../display';
import { Select } from './Dropdown';
import Avatar from './Avatar';
import { IconClose } from './icons';

interface Props {
  view: 'dashboard' | 'attendance' | 'config';
  data: DataResponse;
  onPatch: (tabTitle: string, updates: { row: number; col: number; value: string }[]) => void;
  toast: (msg: string, kind?: 'ok' | 'err') => void;
}

function intPoints(value: string | undefined): number {
  const n = parseInt(value ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = () => reject(new Error('Could not read the file'));
    fr.readAsDataURL(file);
  });
}

function useWideScreen(): boolean {
  const [wide, setWide] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(min-width: 901px)').matches,
  );
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 901px)');
    const onChange = () => setWide(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return wide;
}

export default function BossTracker({ view, data, onPatch, toast }: Props) {
  const { t, lang } = useLang();
  const attendanceTab = data.tabs.find((t) => t.meta.title.toUpperCase() === 'BOSS ATTENDANCE');
  const configTab = data.tabs.find((t) => t.meta.title.toUpperCase() === 'BOSS CONFIG');

  const configRows = useMemo(() => {
    const m = new Map<string, { row: number; points: number }>();
    for (const r of configTab?.rows ?? []) {
      const name = (r.cells[0] || '').trim();
      if (!name) continue;
      const p = parseInt(r.cells[1] ?? '', 10);
      m.set(name, { row: r.row, points: Number.isFinite(p) && p >= 0 ? p : 1 });
    }
    return m;
  }, [configTab]);

  const pointsFor = (name: string): number => configRows.get(name)?.points ?? 1;

  if (view === 'config') {
    return (
      <ConfigView
        configTab={configTab}
        configRows={configRows}
        onSave={async (name, points) => {
          const existing = configRows.get(name);
          try {
            if (existing) {
              await saveCells('BOSS CONFIG', [{ row: existing.row, col: 1, value: String(points) }]);
              onPatch('BOSS CONFIG', [{ row: existing.row, col: 1, value: String(points) }]);
            } else {
              await addRow('BOSS CONFIG', [name, String(points)]);
              toast(t('boss.added', { name: bossLabel(name, t, lang) }), 'ok');
            }
          } catch (err) {
            toast(err instanceof ApiError ? err.message : t('boss.couldNotSave'), 'err');
          }
        }}
        toast={toast}
      />
    );
  }

  if (view === 'attendance') {
    return (
      <AttendanceView
        data={data}
        attendanceTab={attendanceTab}
        pointsFor={pointsFor}
        toast={toast}
      />
    );
  }

  return <DashboardView attendanceTab={attendanceTab} avatars={data.avatars} />;
}

function ConfigView({
  configTab,
  configRows,
  onSave,
  toast,
}: {
  configTab: TabData | undefined;
  configRows: Map<string, { row: number; points: number }>;
  onSave: (name: string, points: number) => Promise<void>;
  toast: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const { t, lang } = useLang();
  const [seeding, setSeeding] = useState(false);
  const empty = !configTab || configTab.rows.length === 0;

  const scrollRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLTableCellElement>(null);
  const rowRef = useRef<HTMLTableRowElement>(null);
  const [boxH, setBoxH] = useState(0);
  const [boxW, setBoxW] = useState(0);
  const [headH, setHeadH] = useState(34);
  const [rowH, setRowH] = useState(36);
  const wide = useWideScreen();

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const sync = () => {
      setBoxH(el.clientHeight);
      const styles = window.getComputedStyle(el);
      const padX =
        parseFloat(styles.paddingLeft || '0') + parseFloat(styles.paddingRight || '0');
      setBoxW(Math.max(0, el.clientWidth - padX));
      const h = headRef.current?.offsetHeight;
      const r = rowRef.current?.offsetHeight;
      if (h) setHeadH(h);
      if (r) setRowH(r);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [wide]);

  // Fill the visible height of the panel, then continue in the next set of
  // columns. The number of columns is also capped by the available width so
  // the boss names and point fields never get squeezed.
  const COL_GAP = 12;
  const MIN_COL_W = 240;
  const rowCap =
    !wide || boxH <= 0
      ? Math.max(BOSSES.length, 1)
      : Math.max(1, Math.floor((boxH - headH - 2) / Math.max(rowH, 1)));
  const heightCols = Math.max(1, Math.ceil(BOSSES.length / rowCap));
  const widthCols =
    boxW > 0 ? Math.max(1, Math.floor((boxW + COL_GAP) / (MIN_COL_W + COL_GAP))) : 1;
  const colCount = Math.max(1, Math.min(heightCols, widthCols));
  const perCol = Math.max(1, Math.ceil(BOSSES.length / colCount));
  const chunks = useMemo(() => {
    const out: Boss[][] = [];
    for (let i = 0; i < BOSSES.length; i += perCol) out.push(BOSSES.slice(i, i + perCol));
    return out;
  }, [perCol]);

  if (empty) {
    return (
      <div className="boss-view">
        <div className="panel-card">
          <div className="panel-head">
            <div>
              <h3>{t('admin.bossConfig')}</h3>
            </div>
          </div>
          <div className="empty">
            <div className="big">
              <span className="spinner" />
            </div>
            {seeding ? t('boss.seeding') : t('boss.noBosses')}
          </div>
          {!seeding && (
            <div className="empty-actions">
              <button
                className="btn btn-primary"
                onClick={() => {
                  setSeeding(true);
                  seedBossConfig()
                    .catch((err) => toast(err instanceof ApiError ? err.message : t('boss.seedErr'), 'err'))
                    .finally(() => setSeeding(false));
                }}
              >
                {t('boss.seed')}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="boss-view config-view">
      <div className="table-card">
        <div className="table-meta">
          <div className="table-meta-info">
            <span>
              <strong>{BOSSES.length}</strong> {t('boss.meta')}
            </span>
          </div>
          <span className="muted">{t('boss.changesInstant')}</span>
        </div>
        <div className="table-scroll config-scroll" ref={scrollRef}>
          <div
            className="config-grid"
            style={{
              gridTemplateColumns: `repeat(${colCount}, minmax(${wide ? `${MIN_COL_W}px` : '0px'}, 1fr))`,
            }}
          >
            {chunks.map((chunk, ci) => (
              <table className="grid boss-config config-table" key={ci}>
                <thead>
                  <tr className="labels single">
                    <th className="ign-col" ref={ci === 0 ? headRef : undefined}>
                      {t('boss.boss')}
                    </th>
                    <th>{t('boss.points')}</th>
                  </tr>
                </thead>
                <tbody>
                  {chunk.map((b, i) => (
                    <tr key={b.id} ref={ci === 0 && i === 0 ? rowRef : undefined}>
                      <td className="ign-col">
                        <div className="cell">{bossLabel(b.name, t, lang)}</div>
                      </td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <PointsCell
                          value={configRows.get(b.name)?.points ?? 1}
                          onSave={(n) => onSave(b.name, n)}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function PointsCell({ value, onSave }: { value: number; onSave: (n: number) => Promise<void> }) {
  const [val, setVal] = useState(String(value));
  const [busy, setBusy] = useState(false);
  useEffect(() => setVal(String(value)), [value]);

  async function commit() {
    const parsed = parseInt(val, 10);
    const final = Number.isFinite(parsed) && parsed >= 0 ? parsed : 1;
    setVal(String(final));
    setBusy(true);
    try {
      await onSave(final);
    } finally {
      setBusy(false);
    }
  }

  return (
    <input
      className="cell-input"
      value={val}
      disabled={busy}
      onChange={(e) => setVal(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        e.stopPropagation();
      }}
    />
  );
}

function AttendanceView({
  data,
  attendanceTab,
  pointsFor,
  toast,
}: {
  data: DataResponse;
  attendanceTab: TabData | undefined;
  pointsFor: (name: string) => number;
  toast: (msg: string, kind?: 'ok' | 'err') => void;
}) {
  const { t, lang } = useLang();
  const [bossName, setBossName] = useState(BOSSES[0].name);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [custom, setCustom] = useState(false);
  const [customPoints, setCustomPoints] = useState('1');
  const [recording, setRecording] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [unmatched, setUnmatched] = useState<string[]>([]);
  /** Names matched by screenshots, kept in the order they were read. */
  const [scanOrder, setScanOrder] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  const scanRef = useRef<HTMLInputElement>(null);

  const roster = data.tabs.find((t) => t.meta.title.toUpperCase() === 'BASIC INFORMATION');

  const memberNames = useMemo(() => {
    const set = new Set<string>();
    for (const r of roster?.rows ?? []) {
      const n = (r.cells[0] || '').trim();
      if (n) set.add(n);
    }
    for (const r of attendanceTab?.rows ?? []) {
      const n = (r.cells[0] || '').trim();
      if (n) set.add(n);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [roster, attendanceTab]);

  const nickCol = useMemo(() => {
    const h = roster?.meta.headers[0] || [];
    return h.findIndex((x) => String(x).trim().toLowerCase() === 'nickname');
  }, [roster]);
  const nickByIgn = useMemo(() => {
    const m = new Map<string, string>();
    if (!roster || nickCol < 0) return m;
    for (const r of roster.rows) {
      const ign = (r.cells[0] || '').trim().toLowerCase();
      if (ign) m.set(ign, (r.cells[nickCol] || '').trim());
    }
    return m;
  }, [roster, nickCol]);

  const bossPoints = pointsFor(bossName);
  const customPts = intPoints(customPoints);
  const effPoints = custom ? customPts : bossPoints;
  const filterQ = filter.trim().toLowerCase();
  const filtered = filterQ
    ? memberNames.filter(
        (n) => n.toLowerCase().includes(filterQ) || (nickByIgn.get(n.toLowerCase()) ?? '').toLowerCase().includes(filterQ),
      )
    : memberNames;

  /** Rank of each scanned name so matched rows keep their screenshot order. */
  const scanRank = useMemo(() => {
    const m = new Map<string, number>();
    scanOrder.forEach((n, i) => m.set(n, i));
    return m;
  }, [scanOrder]);

  /**
   * Selected (i.e. scan-matched) members float to the top of the list:
   * scanned names first in read order, then any other selected names,
   * with the rest staying alphabetical. Array.sort is stable, so the
   * untouched rows keep their original relative order.
   */
  const ordered = [...filtered].sort((a, b) => {
    const sa = selected.has(a);
    const sb = selected.has(b);
    if (sa !== sb) return sa ? -1 : 1;
    if (sa) {
      const ra = scanRank.get(a) ?? Number.MAX_SAFE_INTEGER;
      const rb = scanRank.get(b) ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
    }
    return 0;
  });

  function toggle(name: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  async function scanFiles(files: File[]) {
    if (files.length === 0) return;
    setScanning(true);
    try {
      const found = new Set<string>();
      const missed = new Map<string, string>();
      let scanErr = '';
      for (const f of files) {
        try {
          const dataUrl = await fileToDataUrl(f);
          const variants = await ocrVariants(dataUrl, 'attendance');
          const res = scanParty(variants, memberNames);
          for (const ign of res.matched) found.add(ign);
          for (const name of res.unmatched) missed.set(name.toLowerCase(), name);
        } catch (err) {
          if (!scanErr) scanErr = err instanceof ApiError ? err.message : (err as Error)?.message || '';
        }
      }
      setUnmatched([...missed.values()]);
      if (found.size === 0) {
        toast(scanErr || (missed.size > 0 ? t('boss.scanUnmatched', { n: missed.size }) : t('boss.scanNone')), missed.size > 0 ? 'ok' : 'err');
      } else {
        setSelected((prev) => new Set([...prev, ...found]));
        setScanOrder((prev) => [...prev, ...[...found].filter((n) => !prev.includes(n))]);
        toast(t('boss.scanDone', { n: found.size }), 'ok');
      }
    } finally {
      setScanning(false);
      if (scanRef.current) scanRef.current.value = '';
    }
  }

  async function onScanFiles(e: React.ChangeEvent<HTMLInputElement>) {
    await scanFiles(Array.from(e.target.files ?? []));
  }

  function onDropFiles(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    dragDepth.current = 0;
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith('image/'));
    if (files.length > 0) void scanFiles(files);
  }

  async function record() {
    if (selected.size === 0) return;
    if (custom && customPts < 1) return;
    setRecording(true);
    try {
      await recordAttendance(custom ? 'Custom' : bossName, effPoints, [...selected]);
      const boss = BOSSES.find((b) => b.name === bossName);
      if (!custom && boss && (boss.cat === 'kransia' || boss.cat === 'corrosion' || boss.cat === 'conquest')) {
        await recordWarAttendance(bossName, [...selected]);
      }
      toast(t('boss.recordedToast', { n: selected.size, pts: effPoints }), 'ok');
      setSelected(new Set());
      setScanOrder([]);
      setFilter('');
    } catch (err) {
      toast(err instanceof ApiError ? err.message : t('boss.couldNotRecord'), 'err');
    } finally {
      setRecording(false);
    }
  }

  return (
    <div className="boss-view attendance-view">
      <div
        className={`panel-card attendance-panel-card${dragOver ? ' drop-active' : ''}`}
        onDragOver={(e) => {
          if ([...e.dataTransfer.types].includes('Files')) {
            e.preventDefault();
          }
        }}
        onDragEnter={(e) => {
          if ([...e.dataTransfer.types].includes('Files')) {
            e.preventDefault();
            dragDepth.current += 1;
            setDragOver(true);
          }
        }}
        onDragLeave={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDragOver(false);
        }}
        onDrop={onDropFiles}
      >
        <div className="panel-head">
          <div>
            <h3>{t('boss.recordTitle')}</h3>
          </div>
        </div>
        <div className="att-toolbar">
          <div className="field field-min220">
            <label>{custom ? t('boss.customPoints') : t('boss.boss')}</label>
            {custom ? (
              <input
                className="input"
                type="number"
                min="1"
                value={customPoints}
                onChange={(e) => setCustomPoints(e.target.value)}
              />
            ) : (
              <Select
                value={bossName}
                onChange={(v) => setBossName(v)}
                clearable={false}
                searchable
                searchPlaceholder={t('boss.searchBoss')}
                options={BOSSES.map((b) => ({
                  value: b.name,
                  label: `${bossLabel(b.name, t, lang)} — ${pointsFor(b.name)} ${pointsFor(b.name) === 1 ? t('boss.pt') : t('boss.pts')}`,
                  group: b.cat ? t(`boss.category.${b.cat}`) : undefined,
                }))}
              />
            )}
          </div>
          <label className="att-custom">
            <span className="switch">
              <input
                type="checkbox"
                checked={custom}
                onChange={(e) => setCustom(e.target.checked)}
              />
              <span className="switch-track">
                <span className="switch-thumb" />
              </span>
            </span>
            {t('boss.custom')}
          </label>
          <div className="att-stats">
            <div className="att-stat">
              <span>{selected.size}</span>
              <small>{t('boss.selected')}</small>
            </div>
            <div className="att-stat att-stat--pts">
              <span>+{effPoints * selected.size}</span>
              <small>{t('boss.ptsTotal')}</small>
            </div>
          </div>
        </div>

        <div className="att-actions">
          <div className="att-search">
            <input
              className="input"
              placeholder={t('boss.filterMembers')}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            {filter !== '' && (
              <button
                type="button"
                className="att-search-clear"
                aria-label={t('admin.clear')}
                title={t('admin.clear')}
                onClick={() => setFilter('')}
              >
                <IconClose />
              </button>
            )}
          </div>
          <button className="btn btn-ghost btn-sm" onClick={() => setSelected(new Set(filtered))}>
            {t('boss.selectAll')}
          </button>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setSelected(new Set());
              setScanOrder([]);
            }}
          >
            {t('boss.clear')}
          </button>
          <input
            ref={scanRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => void onScanFiles(e)}
          />
          <button
            className="btn btn-ghost btn-sm"
            disabled={scanning}
            onClick={() => scanRef.current?.click()}
          >
            {scanning && <span className="spinner" />}
            {scanning ? t('boss.scanning') : t('boss.scan')}
          </button>
        </div>

        {unmatched.length > 0 && (
          <div className="att-unmatched">
            <span className="att-unmatched-label">{t('boss.scanUnmatched', { n: unmatched.length })}</span>
            <div className="att-unmatched-list">
              {unmatched.map((n) => (
                <span className="att-unmatched-chip" key={n} title={n}>
                  {n}
                </span>
              ))}
            </div>
          </div>
        )}

        <div className="att-picker">
          {ordered.map((name) => {
            const on = selected.has(name);
            const scanned = scanRank.has(name);
            return (
              <div
                key={name}
                className={`att-row ${on ? 'on' : ''}${scanned ? ' scanned' : ''}`}
                onClick={() => toggle(name)}
              >
                <Avatar
                  ign={name}
                  src={data.avatars?.[name.trim().toLowerCase()]}
                  className="att-avatar"
                />
                <span className="att-ign">{name}</span>
                <span className="att-check" aria-hidden="true">
                  {on ? '✓' : ''}
                </span>
                <input type="checkbox" checked={on} readOnly tabIndex={-1} />
              </div>
            );
          })}
          {ordered.length === 0 && (
            <div className="empty empty-span">
              {t('boss.noMembersMatch')}
            </div>
          )}
        </div>

        <div className="att-footer">
          <button className="btn btn-primary" disabled={recording || selected.size === 0 || (custom && customPts < 1)} onClick={() => void record()}>
            {recording ? <span className="spinner" /> : t('boss.record')}
          </button>
        </div>
        {dragOver && <div className="drop-overlay">{t('drop.screenshot')}</div>}
      </div>
    </div>
  );
}

function DashboardView({ attendanceTab, avatars }: { attendanceTab: TabData | undefined; avatars?: Record<string, string> }) {
  const { t } = useLang();
  const leaderboard = useMemo(() => {
    return (attendanceTab?.rows ?? [])
      .map((r) => ({ ign: (r.cells[0] || '').trim(), points: intPoints(r.cells[1]) }))
      .filter((x) => x.ign)
      .sort((a, b) => b.points - a.points || a.ign.localeCompare(b.ign));
  }, [attendanceTab]);

  const topPoints = leaderboard[0]?.points ?? 0;
  const threshold = topPoints > 0 ? Math.max(1, Math.round(topPoints * 0.4)) : 0;
  const inBand = (points: number) => threshold > 0 && points >= threshold;
  const bandCount = leaderboard.filter((x) => inBand(x.points)).length;

  return (
    <div className="boss-view dashboard-view">
      <div className="table-card">
        <div className="table-meta">
          <div className="table-meta-info">
            <span>
              <strong>{leaderboard.length}</strong> {t('boss.membersOnBoard')}
              {bandCount > 0 && (
                <>
                  {' '}
                  · {t('boss.top30Meta', { n: bandCount })}
                </>
              )}
            </span>
          </div>
        </div>
        <div className="table-scroll">
          <table className="grid">
            <thead>
              <tr className="labels single">
                <th className="rownum">#</th>
                <th className="ign-col">IGN</th>
                <th>{t('boss.points')}</th>
              </tr>
            </thead>
            <tbody>
              {leaderboard.map((x, i) => {
                const mark = inBand(x.points);
                const cellCls = mark ? 'cell top-cell' : 'cell';
                return (
                  <tr key={x.ign}>
                    <td className={`rownum ${i < 3 ? `rank-${i + 1}` : ''}`}>{i + 1}</td>
                    <td className="ign-col">
                      <div className={`${cellCls} roster-name`}>
                        <Avatar
                          ign={x.ign}
                          src={avatars?.[x.ign.trim().toLowerCase()]}
                          className="mini-avatar"
                        />
                        {x.ign}
                      </div>
                    </td>
                    <td>
                      <div className={`${cellCls} points-cell`} title={mark ? t('boss.top30') : undefined}>
                        {x.points}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {leaderboard.length === 0 && (
                <tr>
                  <td colSpan={3}>
                    <div className="empty">
                      <div className="big">—</div>
                      {t('boss.noAttendance')}
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
