import { useCallback, useEffect, useRef, useState } from 'react';
import { useLang } from '../i18n';
import { APP_COMMIT, APP_VERSION } from 'virtual:astra-release';

const INTRO_DONE = 5600;
const REDUCED_DONE = 1400;
const EXIT_LEAD_MS = 660; // gate starts lifting this long before the overlay unmounts (4.94s)
const SKIP_EXIT_MS = 460;

/* Jittered loading curve: the gauge reads like an instrument sweeping for
   alignment rather than a linear bar. Kept in sync with the percentage. */
const PROGRESS_DELAY_MS = 400;
const PROGRESS_DUR_MS = 3850; // reaches 100% at 4.25s, just before the final pulse
const PROGRESS_STOPS: [number, number][] = [
  [0, 0],
  [0.14, 16],
  [0.26, 22],
  [0.41, 38],
  [0.55, 51],
  [0.66, 66],
  [0.8, 80],
  [0.88, 84],
  [1, 100],
];

const smooth = (t: number) => t * t * (3 - 2 * t);

/* Same image the wordmark uses, resolved absolutely so the glyph-shaped
   sheen mask also works on subpath deploys (e.g. GitHub Pages /ASTRA/). */
const WORDMARK_URL = new URL('./assets/astra-wordmark.webp', document.baseURI).href;

function progressAt(elapsedMs: number): number {
  if (elapsedMs <= PROGRESS_DELAY_MS) return 0;
  const t = Math.min(1, (elapsedMs - PROGRESS_DELAY_MS) / PROGRESS_DUR_MS);
  for (let i = 1; i < PROGRESS_STOPS.length; i++) {
    const [t0, v0] = PROGRESS_STOPS[i - 1];
    const [t1, v1] = PROGRESS_STOPS[i];
    if (t <= t1) {
      const local = (t - t0) / (t1 - t0);
      return v0 + (v1 - v0) * smooth(local);
    }
  }
  return 100;
}

export default function LoadingScreen({ onDone, onExitStart }: { onDone: () => void; onExitStart?: () => void }) {
  const { t } = useLang();
  const [pct, setPct] = useState(0);
  const [skipping, setSkipping] = useState(false);
  const doneRef = useRef(false);
  const skippingRef = useRef(false);
  const timersRef = useRef<number[]>([]);

  const finish = useCallback(() => {
    if (doneRef.current) return;
    doneRef.current = true;
    onDone();
  }, [onDone]);

  const clearTimers = useCallback(() => {
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current = [];
  }, []);

  const skip = useCallback(() => {
    if (doneRef.current || skippingRef.current) return;
    skippingRef.current = true;
    clearTimers();
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    onExitStart?.();
    if (reduce) {
      finish();
      return;
    }
    setSkipping(true);
    timersRef.current.push(window.setTimeout(finish, SKIP_EXIT_MS));
  }, [clearTimers, finish, onExitStart]);

  // Percentage sweeps along the alignment curve.
  useEffect(() => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) {
      setPct(100);
      return;
    }
    const start = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const value = progressAt(now - start);
      setPct(Math.round(value));
      if (value < 100) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  // Auto exit schedule (or a still frame for reduced motion).
  useEffect(() => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const leadAt = reduce ? REDUCED_DONE : INTRO_DONE - EXIT_LEAD_MS;
    const doneAt = reduce ? REDUCED_DONE : INTRO_DONE;
    const lead = window.setTimeout(() => onExitStart?.(), leadAt);
    const id = window.setTimeout(finish, doneAt);
    timersRef.current.push(lead, id);
    return clearTimers;
  }, [finish, onExitStart, clearTimers]);

  // Any key skips the overture; a click/tap is handled on the gate itself.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      skip();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [skip]);

  const stageKey = pct >= 82 ? 'intro.stage3' : pct >= 34 ? 'intro.stage2' : 'intro.stage1';
  const ready = pct >= 100;

  return (
    <div
      className={`intro${skipping ? ' is-skipping' : ''}${ready ? ' is-ready' : ''}`}
      role="status"
      aria-label="ASTRA"
      onPointerDown={(e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        skip();
      }}
    >
      <div className="intro-stars intro-stars--far" aria-hidden="true" />
      <div className="intro-stars intro-stars--mid" aria-hidden="true" />
      <div className="intro-meteor intro-meteor--a" aria-hidden="true" />
      <div className="intro-meteor intro-meteor--b" aria-hidden="true" />

      <span className="intro-corner intro-corner--bl" aria-hidden="true">
        {t('login.secureChannel')}&nbsp;//&nbsp;ASTRA&nbsp;//&nbsp;SYNC
      </span>
      <span className="intro-corner intro-corner--br" aria-hidden="true" title={`commit ${APP_COMMIT}`}>
        v{APP_VERSION}
      </span>

      <main className="intro-stage">
        <div className="intro-hero">
          <span className="intro-seam" aria-hidden="true" />
          <span className="intro-split" aria-hidden="true" />
          <span className="intro-spark" aria-hidden="true" />
          <span className="intro-flare" aria-hidden="true" />
          <span className="intro-pulse intro-pulse--ignite" aria-hidden="true" />
          <span className="intro-pulse intro-pulse--final" aria-hidden="true" />

          <div className="intro-orrery" aria-hidden="true">
            <svg className="intro-rings" viewBox="0 0 400 400" fill="none" aria-hidden="true">
              <defs>
                <linearGradient id="intro-ring-gold" x1="40" y1="30" x2="360" y2="370" gradientUnits="userSpaceOnUse">
                  <stop offset="0" stopColor="#f7ecd9" />
                  <stop offset="0.45" stopColor="#d8c39b" />
                  <stop offset="0.78" stopColor="#b7a6c2" />
                  <stop offset="1" stopColor="#8e89a8" />
                </linearGradient>
              </defs>

              <g className="intro-spin-dial">
                <circle className="intro-ring intro-ring--dial" cx="200" cy="200" r="194" />
              </g>
              <circle className="intro-ring intro-ring--outer" cx="200" cy="200" r="180" />
              <g className="intro-spin-outer">
                <circle
                  className="intro-ring intro-ring--arc"
                  cx="200"
                  cy="200"
                  r="180"
                  stroke="url(#intro-ring-gold)"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeDasharray="120 1011"
                />
              </g>
              <g className="intro-spin-tilt">
                <ellipse
                  className="intro-ring intro-ring--ellipse"
                  cx="200"
                  cy="200"
                  rx="188"
                  ry="72"
                  transform="rotate(-24 200 200)"
                />
              </g>
              <g className="intro-spin-tilt-rev">
                <ellipse
                  className="intro-ring intro-ring--ellipse-soft"
                  cx="200"
                  cy="200"
                  rx="176"
                  ry="58"
                  transform="rotate(34 200 200)"
                />
              </g>
              <circle className="intro-ring intro-ring--dashed" cx="200" cy="200" r="138" />
              <g className="intro-spin-inner">
                <circle
                  className="intro-ring intro-ring--arc-inner"
                  cx="200"
                  cy="200"
                  r="138"
                  stroke="url(#intro-ring-gold)"
                  strokeWidth="1.2"
                  strokeLinecap="round"
                  strokeDasharray="64 803"
                />
              </g>
            </svg>

            <div className="intro-orb intro-orb--a">
              <span className="intro-orb-star" />
            </div>
            <div className="intro-orb intro-orb--b">
              <span className="intro-orb-star" />
            </div>

            <span className="intro-beacon intro-beacon--n" />
            <span className="intro-beacon intro-beacon--e" />
            <span className="intro-beacon intro-beacon--s" />
            <span className="intro-beacon intro-beacon--w" />

            <div className="intro-crest-wrap">
              <div className="intro-halo" />
              <img className="intro-crest" src="./assets/astra-crest.png" alt="" draggable={false} />
            </div>
          </div>
        </div>

        <h1 className="intro-wordmark">
          <img
            className="intro-wordmark-img"
            src="./assets/astra-wordmark.webp"
            alt="ASTRA"
            width={1600}
            height={533}
            draggable={false}
          />
          <span
            className="intro-wordmark-sheen"
            aria-hidden="true"
            style={{
              WebkitMaskImage: `url("${WORDMARK_URL}")`,
              maskImage: `url("${WORDMARK_URL}")`,
            }}
          />
        </h1>

        <div className="intro-tagline">
          <span className="intro-tagline-rule" aria-hidden="true" />
          <span>{t('brand.tagline')}</span>
          <span className="intro-tagline-rule intro-tagline-rule--right" aria-hidden="true" />
        </div>

        <div className="intro-gauge">
          <div className="intro-progress-row">
            <span className="intro-progress-label">
              <span className="intro-progress-star" aria-hidden="true" />
              <span key={stageKey} className="intro-stage-label">
                {t(stageKey)}
              </span>
            </span>
            <span className="intro-progress-value" aria-hidden="true">
              {pct}%
            </span>
          </div>
          <div className="intro-progress">
            <span className="intro-progress-fill" style={{ width: `${pct}%` }}>
              <span className="intro-progress-head" />
            </span>
            <span className="intro-progress-ticks" aria-hidden="true" />
          </div>
        </div>
      </main>

      <span className="intro-skip-hint" aria-hidden="true">
        {t('intro.skip')}
      </span>
    </div>
  );
}
