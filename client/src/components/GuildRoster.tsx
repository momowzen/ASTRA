import { useMemo } from 'react';
import type { DataResponse, TabData } from '../types';
import { attendanceStats, buildColumns, formatCp } from '../utils';
import type { AttendanceStats } from '../utils';
import { useLang } from '../i18n';
import { bossLabel, valueLabel } from '../display';
import { computeNextSpawn, formatRemaining, useBossData } from '../bossSchedule';
import AnimatedNumber from './AnimatedNumber';
import Avatar from './Avatar';
import { IconGem, IconTrendingUp, IconTrophy, IconUsers } from './icons';

interface Props {
  data: DataResponse;
}

function cpNumber(value: string | undefined): number {
  const digits = (value ?? '').replace(/[^\d]/g, '');
  const n = Number(digits);
  return Number.isFinite(n) ? n : 0;
}

const BRACKETS: { key: string; min: number; max: number }[] = [
  { key: 'roster.bracket0', min: 0, max: 100_000 },
  { key: 'roster.bracket1', min: 100_000, max: 125_000 },
  { key: 'roster.bracket2', min: 125_000, max: 150_000 },
  { key: 'roster.bracket3', min: 150_000, max: 175_000 },
  { key: 'roster.bracket4', min: 175_000, max: 200_000 },
  { key: 'roster.bracket5', min: 200_000, max: Infinity },
];

function DistList({
  rows,
  max: maxOverride,
}: {
  rows: { label: string; value: number; count: string }[];
  max?: number;
}) {
  const max = maxOverride && maxOverride > 0 ? maxOverride : Math.max(1, ...rows.map((r) => r.value));
  return (
    <div className="dist-list">
      {rows.map((r) => (
        <div className="dist-row" key={r.label}>
          <span className="dist-label" title={r.label}>
            {r.label}
          </span>
          <span className="dist-track">
            <span className="dist-fill" style={{ width: `${(r.value / max) * 100}%` }} />
          </span>
          <span className="dist-count">{r.count}</span>
        </div>
      ))}
    </div>
  );
}

interface ColumnSummary {
  filled: number;
  total: number;
  rows: { label: string; value: number; count: string }[];
}

function columnSummary(tab: TabData | undefined, label: string): ColumnSummary | null {
  if (!tab) return null;
  const col = buildColumns(tab.meta).find((c) => c.label.trim().toUpperCase() === label);
  if (!col) return null;
  const counts = new Map<string, number>();
  let filled = 0;
  for (const r of tab.rows) {
    const v = (r.cells[col.index] ?? '').trim();
    if (!v) continue;
    filled += 1;
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  const rows = [...counts.entries()]
    .map(([value, n]) => ({ label: value, value: n, count: String(n) }))
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
  return { filled, total: tab.rows.length, rows };
}

function SummaryPanel({ titleKey, data }: { titleKey: string; data: ColumnSummary | null }) {
  const { t, lang } = useLang();
  const rows = (data?.rows ?? []).map((r) => ({ ...r, label: valueLabel(r.label, t, lang) }));
  return (
    <div className="panel-card summary-panel">
      <div className="panel-head">
        <div>
          <h3>{t(titleKey)}</h3>
        </div>
      </div>
      {rows.length > 0 ? (
        <>
          <div className="muted roster-summary-meta">
            {t('roster.summaryMeta', { n: data?.filled ?? 0, m: data?.total ?? 0 })}
          </div>
          <DistList rows={rows} />
        </>
      ) : (
        <div className="empty">{t('roster.noData')}</div>
      )}
    </div>
  );
}

function AttendancePanel({ stats }: { stats: AttendanceStats | null }) {
  const { t } = useLang();
  const arc = stats && stats.slots > 0 ? Math.min(100, Math.max(0, stats.pct)) : 0;
  const aria =
    stats && stats.slots > 0
      ? t('roster.attendanceAria', {
          pct: stats.pct.toFixed(1),
          attended: stats.attended,
          missed: stats.missed,
        })
      : stats
        ? t('roster.attendanceEmpty')
        : t('roster.attendanceNoRoster');

  return (
    <div className="panel-card attendance-panel">
      <div className="panel-head">
        <div>
          <h3>{t('roster.attendanceTitle')}</h3>
        </div>
      </div>
      <div className="attendance-ring" role="img" aria-label={aria} title={aria}>
        <svg className="attendance-donut" viewBox="0 0 120 120" aria-hidden="true" focusable="false">
          <defs>
            <linearGradient id="attendance-arc-grad" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="var(--astra-gold-bright)" />
              <stop offset="55%" stopColor="var(--astra-purple)" />
              <stop offset="100%" stopColor="var(--astra-blue)" />
            </linearGradient>
          </defs>
          <circle className="attendance-track" cx="60" cy="60" r="50" />
          {arc > 0 && (
            <circle
              className="attendance-arc"
              cx="60"
              cy="60"
              r="50"
              pathLength={100}
              strokeDasharray="100 100"
              strokeDashoffset={100 - arc}
              transform="rotate(-90 60 60)"
            />
          )}
        </svg>
        <div className="attendance-center">
          <strong>
            {stats && stats.slots > 0 ? (
              <AnimatedNumber value={Math.round(stats.pct * 10)} format={(n) => `${n / 10}%`} />
            ) : (
              '—'
            )}
          </strong>
        </div>
      </div>

      {stats && stats.slots > 0 ? (
        <div className="attendance-totals">
          <div className="attendance-total">
            <span>{t('roster.attended')}</span>
            <strong>
              <AnimatedNumber value={stats.attended} />
            </strong>
          </div>
          <div className="attendance-total">
            <span>{t('roster.missed')}</span>
            <strong>
              <AnimatedNumber value={stats.missed} />
            </strong>
          </div>
        </div>
      ) : (
        <div className="attendance-empty">
          {stats ? t('roster.attendanceEmpty') : t('roster.attendanceNoRoster')}
        </div>
      )}
    </div>
  );
}

function RecentActivityPanel({ basic, attendance }: { basic?: TabData; attendance?: TabData }) {
  const { t, lang } = useLang();
  const entries = useMemo(() => {
    if (!attendance) return [];
    const members = new Set(
      (basic?.rows ?? []).map((r) => (r.cells[0] ?? '').trim().toLowerCase()).filter(Boolean),
    );
    const headers = attendance.meta.headers[0] ?? [];
    const width = Math.max(attendance.meta.columnCount, headers.length);
    const cols: number[] = [];
    for (let i = 2; i < width; i++) {
      if (String(headers[i] ?? '').trim()) cols.push(i);
    }
    return cols
      .slice(-6)
      .reverse()
      .map((col) => {
        let attended = 0;
        for (const row of attendance.rows) {
          const ign = (row.cells[0] ?? '').trim().toLowerCase();
          if (!ign || (members.size > 0 && !members.has(ign))) continue;
          if ((row.cells[col] ?? '').trim()) attended += 1;
        }
        return { boss: String(headers[col]).trim(), attended };
      });
  }, [basic, attendance]);

  return (
    <div className="panel-card recent-activity-panel">
      <div className="panel-head">
        <div>
          <h3>{t('roster.recentActivity')}</h3>
        </div>
      </div>
      {entries.length > 0 ? (
        <ul className="recent-list">
          {entries.map((e, i) => (
            <li key={`${e.boss}-${i}`}>
              <span className="recent-boss">{bossLabel(e.boss, t, lang)}</span>
              <span className="recent-count">{t('roster.attendedCount', { n: e.attended })}</span>
            </li>
          ))}
        </ul>
      ) : (
        <div className="empty">{t('roster.noData')}</div>
      )}
    </div>
  );
}

function NextSpawnPanel() {
  const { t, lang } = useLang();
  const { timers, now } = useBossData(true);
  const next = useMemo(() => computeNextSpawn(timers, now), [timers, now]);
  return (
    <div className="panel-card next-spawn-panel">
      {next && (
        <img
          className="next-spawn-bg"
          src={`./tools/assets/${next.boss.id}.png`}
          alt=""
          aria-hidden="true"
          draggable={false}
          onError={(e) => {
            e.currentTarget.style.display = 'none';
          }}
        />
      )}
      <div className="panel-head">
        <div>
          <h3>{t('boss.nextSpawn')}</h3>
        </div>
      </div>
      {next ? (
        <div className="next-spawn">
          <strong className="next-spawn-name">{bossLabel(next.boss.name, t, lang)}</strong>
          <span className="next-spawn-time">
            {t('boss.inPrefix')}
            {formatRemaining(Math.max(0, next.at - now))}
            {t('boss.inSuffix')}
          </span>
          <span className="next-spawn-note">{t('roster.beReady')}</span>
        </div>
      ) : (
        <div className="empty">{t('roster.noData')}</div>
      )}
    </div>
  );
}

export default function GuildRoster({ data }: Props) {
  const { t } = useLang();

  const basic = data.tabs.find((tb) => tb.meta.title.toUpperCase() === 'BASIC INFORMATION');
  const equipment = data.tabs.find((tb) => tb.meta.title.toUpperCase() === 'EQUIPMENT');
  const attendanceTab = data.tabs.find((tb) => tb.meta.title.toUpperCase() === 'BOSS ATTENDANCE');
  const computedAttendance = useMemo(
    () => attendanceStats(basic, attendanceTab),
    [basic, attendanceTab],
  );
  /* The server sends a precomputed summary so members (who don't receive the
     internal BOSS ATTENDANCE sheet) see identical numbers. */
  const attendance = data.attendance ?? computedAttendance;

  const members = useMemo(() => {
    return (basic?.rows ?? [])
      .map((r) => ({ ign: (r.cells[0] || '').trim(), cp: cpNumber(r.cells[1]) }))
      .filter((m) => m.ign);
  }, [basic]);

  const withCp = useMemo(() => members.filter((m) => m.cp > 0), [members]);

  const stats = useMemo(() => {
    const total = withCp.reduce((s, m) => s + m.cp, 0);
    const top = withCp.reduce((best, m) => Math.max(best, m.cp), 0);
    return { total, avg: withCp.length ? Math.round(total / withCp.length) : 0, top };
  }, [withCp]);

  const brackets = useMemo(() => {
    const counts = BRACKETS.map((b) => withCp.filter((m) => m.cp >= b.min && m.cp < b.max).length);
    return BRACKETS.map((b, i) => ({
      label: t(b.key),
      value: counts[i],
      count: String(counts[i]),
    }));
  }, [withCp, t]);

  const cpRank = useMemo(
    () => [...withCp].sort((a, b) => b.cp - a.cp || a.ign.localeCompare(b.ign)),
    [withCp],
  );
  const cpHalf = Math.ceil(cpRank.length / 2);

  const weaponSummary = useMemo(() => columnSummary(equipment, 'MAIN WEAPON'), [equipment]);

  return (
    <div className="roster-view">
      <div className="stat-row">
        <div className="stat-card stat-card--members">
          <span className="stat-ico"><IconUsers /></span>
          <div className="stat-label">{t('roster.members')}</div>
          <div className="stat-value"><AnimatedNumber value={members.length} /></div>
          <span className="stat-rule" />
        </div>
        <div className="stat-card stat-card--cp">
          <span className="stat-ico"><IconGem /></span>
          <div className="stat-label">{t('roster.totalCp')}</div>
          <div className="stat-value">
            {withCp.length ? <AnimatedNumber value={stats.total} format={(n) => formatCp(String(n))} /> : '—'}
          </div>
          <span className="stat-rule" />
        </div>
        <div className="stat-card stat-card--avg">
          <span className="stat-ico"><IconTrendingUp /></span>
          <div className="stat-label">{t('roster.avgCp')}</div>
          <div className="stat-value">
            {withCp.length ? <AnimatedNumber value={stats.avg} format={(n) => formatCp(String(n))} /> : '—'}
          </div>
          <span className="stat-rule" />
        </div>
        <div className="stat-card stat-card--top">
          <span className="stat-ico"><IconTrophy /></span>
          <div className="stat-label">{t('roster.topCp')}</div>
          <div className="stat-value">
            {withCp.length ? <AnimatedNumber value={stats.top} format={(n) => formatCp(String(n))} /> : '—'}
          </div>
          <span className="stat-rule" />
        </div>
      </div>

      <div className="overview-stack">
        <div className="overview-row overview-row--three">
          <AttendancePanel stats={attendance} />
          <RecentActivityPanel basic={basic} attendance={attendanceTab} />
          <NextSpawnPanel />
        </div>

        <div className="overview-row overview-row--two">
          <SummaryPanel titleKey="roster.mainWeapon" data={weaponSummary} />
          <div className="panel-card cp-dist">
          <div className="panel-head">
            <div>
              <h3>{t('roster.distTitle')}</h3>
            </div>
          </div>
          {withCp.length ? (
            <DistList rows={brackets} />
          ) : (
            <div className="empty">{t('roster.noCp')}</div>
          )}
          </div>
        </div>

      <div className="table-card cp-rank-wide">
        <div className="table-meta">
          <div className="table-meta-info">
            <span>{t('roster.cpRank')} · {cpRank.length} {t('roster.members')}</span>
          </div>
        </div>
        <div className="table-scroll">
          <table className="grid cp-rank-table">
            <thead>
              <tr className="labels single">
                <th className="rownum">#</th>
                <th className="ign-col">IGN</th>
                <th>{t('roster.cp')}</th>
                <th className="rownum">#</th>
                <th className="ign-col">IGN</th>
                <th>{t('roster.cp')}</th>
              </tr>
            </thead>
            <tbody>
              {cpRank.slice(0, cpHalf).map((m, i) => {
                const right = cpRank[cpHalf + i];
                return (
                  <tr key={m.ign}>
                    <td className={`rownum ${i < 3 ? `rank-${i + 1}` : ''}`}>{i + 1}</td>
                    <td className="ign-col">
                      <div className="cell roster-name">
                        <Avatar
                          ign={m.ign}
                          src={data.avatars?.[m.ign.trim().toLowerCase()]}
                          className="mini-avatar"
                        />
                        {m.ign}
                      </div>
                    </td>
                    <td>
                      <div className="cell cp-value">{formatCp(String(m.cp))}</div>
                    </td>
                    {right ? (
                      <>
                        <td className="rownum">{cpHalf + i + 1}</td>
                        <td className="ign-col">
                          <div className="cell roster-name">
                            <Avatar
                              ign={right.ign}
                              src={data.avatars?.[right.ign.trim().toLowerCase()]}
                              className="mini-avatar"
                            />
                            {right.ign}
                          </div>
                        </td>
                        <td>
                          <div className="cell cp-value">{formatCp(String(right.cp))}</div>
                        </td>
                      </>
                    ) : (
                      <>
                        <td className="rownum" />
                        <td className="ign-col" />
                        <td />
                      </>
                    )}
                  </tr>
                );
              })}
              {cpRank.length === 0 && (
                <tr>
                  <td colSpan={6}>
                    <div className="empty">{t('roster.noCp')}</div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      </div>
    </div>
  );
}
