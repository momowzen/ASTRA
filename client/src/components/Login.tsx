import { FormEvent, useEffect, useState } from 'react';
import { login, ApiError, apiBase } from '../api';
import type { Session } from '../types';
import { LangToggle, useLang } from '../i18n';
import { APP_COMMIT, APP_VERSION } from 'virtual:astra-release';

export default function Login({ onDone }: { onDone: (session: Session) => void }) {
  const { t } = useLang();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState<boolean | null>(null);

  useEffect(() => {
    let alive = true;
    const check = async () => {
      try {
        const res = await fetch(`${apiBase()}/health`, { cache: 'no-store' });
        const data = (await res.json().catch(() => null)) as { ok?: boolean } | null;
        if (alive) setOnline(res.ok && !!data?.ok);
      } catch {
        if (alive) setOnline(false);
      }
    };
    void check();
    const id = window.setInterval(check, 15000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const session = await login(username, password);
      onDone(session);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('login.failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      {/* HUD chrome: viewport corner brackets */}
      <div className="auth-frame" aria-hidden="true" />

      <div className="auth-lang">
        <LangToggle />
      </div>

      <main className="auth-stage">
        <div className="auth-crest-wrap" aria-hidden="true">
          <div className="auth-crest-halo" />
          <div className="auth-orrery">
            <svg className="auth-rings" viewBox="0 0 400 400" fill="none" aria-hidden="true">
              <defs>
                <linearGradient id="auth-ring-gold" x1="40" y1="30" x2="360" y2="370" gradientUnits="userSpaceOnUse">
                  <stop offset="0" stopColor="#f7ecd9" />
                  <stop offset="0.45" stopColor="#d8c39b" />
                  <stop offset="0.78" stopColor="#b7a6c2" />
                  <stop offset="1" stopColor="#8e89a8" />
                </linearGradient>
              </defs>

              <g className="auth-spin-dial">
                <circle className="auth-ring auth-ring--dial" cx="200" cy="200" r="194" />
              </g>
              <circle className="auth-ring auth-ring--outer" cx="200" cy="200" r="180" />
              <g className="auth-spin-outer">
                <circle
                  className="auth-ring auth-ring--arc"
                  cx="200"
                  cy="200"
                  r="180"
                  stroke="url(#auth-ring-gold)"
                  strokeLinecap="round"
                  strokeDasharray="120 1011"
                />
              </g>
              <g className="auth-spin-tilt">
                <ellipse
                  className="auth-ring auth-ring--ellipse"
                  cx="200"
                  cy="200"
                  rx="188"
                  ry="72"
                  transform="rotate(-24 200 200)"
                />
              </g>
              <g className="auth-spin-tilt-rev">
                <ellipse
                  className="auth-ring auth-ring--ellipse-soft"
                  cx="200"
                  cy="200"
                  rx="176"
                  ry="58"
                  transform="rotate(34 200 200)"
                />
              </g>
              <circle className="auth-ring auth-ring--dashed" cx="200" cy="200" r="138" />
              <g className="auth-spin-inner">
                <circle
                  className="auth-ring auth-ring--arc-inner"
                  cx="200"
                  cy="200"
                  r="138"
                  stroke="url(#auth-ring-gold)"
                  strokeLinecap="round"
                  strokeDasharray="64 803"
                />
              </g>
            </svg>

            <div className="auth-orb auth-orb--a">
              <span className="auth-orb-star" />
            </div>
            <div className="auth-orb auth-orb--b">
              <span className="auth-orb-star" />
            </div>

            <span className="auth-beacon auth-beacon--n" />
            <span className="auth-beacon auth-beacon--e" />
            <span className="auth-beacon auth-beacon--s" />
            <span className="auth-beacon auth-beacon--w" />

            <img className="auth-crest" src="./assets/astra-crest.png" alt="" draggable={false} />
          </div>
        </div>

        <h1 className="auth-wordmark">
          <img
            className="auth-wordmark-img"
            src="./assets/astra-wordmark.webp"
            alt="ASTRA"
            width={1600}
            height={533}
            draggable={false}
          />
        </h1>

        <div className="auth-tagline">
          <span className="auth-tagline-rule" aria-hidden="true" />
          <span>{t('brand.tagline')}</span>
          <span className="auth-tagline-rule auth-tagline-rule--right" aria-hidden="true" />
        </div>

        <form className="auth-console" onSubmit={submit}>
          <div className="auth-console-head">
            <span className="auth-console-title">{t('login.secureAccess')}</span>
            <span
              className={`auth-console-status ${online === null ? 'checking' : online ? 'online' : 'offline'}`}
              aria-live="polite"
            >
              <span className="status-dot" />
              {online === null
                ? t('login.systemsChecking')
                : online
                  ? t('login.systemsOnline')
                  : t('login.systemsOffline')}
            </span>
          </div>

          {error && <div className="error">{error}</div>}

          <div className="field">
            <label htmlFor="u">{t('login.username')}</label>
            <input
              id="u"
              className="input"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder={t('login.usernamePh')}
              autoFocus
              autoComplete="username"
              spellCheck={false}
            />
          </div>
          <div className="field">
            <label htmlFor="p">{t('login.password')}</label>
            <input
              id="p"
              className="input"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              autoComplete="current-password"
            />
          </div>

          <button className="btn btn-primary auth-submit" type="submit" disabled={busy}>
            {busy ? (
              <span className="spinner" />
            ) : (
              <>
                {t('login.signIn')}
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M5 12h14" />
                  <path d="m13 6 6 6-6 6" />
                </svg>
              </>
            )}
          </button>

          <p className="auth-console-foot">
            <span className="auth-console-note">&gt; {t('login.members')} —</span> {t('login.hint')}
          </p>
        </form>
      </main>

      <footer className="auth-bar">
        <span className="auth-bar-mid mono">AUTHORIZED PERSONNEL ONLY</span>
        <span className="mono" title={`commit ${APP_COMMIT}`}>
          v{APP_VERSION}
        </span>
      </footer>
    </div>
  );
}
