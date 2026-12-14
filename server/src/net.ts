/**
 * Helpers for the outbound Google calls (Sheets, Gemini, OAuth).
 *
 * Node's `fetch` (undici) reports every connection-level problem as a bare
 * `TypeError: fetch failed`. The useful part - `ENOTFOUND`, `EAI_AGAIN`,
 * `ECONNRESET`, `UND_ERR_CONNECT_TIMEOUT`, a TLS certificate error, a refused
 * IPv6 address - lives in `err.cause`, sometimes nested several levels deep.
 * Logging only `err.message` therefore turns any container network problem
 * into an indistinguishable "fetch failed", which is what Railway showed for
 * both the screenshot reader and the sheet sync.
 *
 * `describeFetchError` flattens that chain into one line, and
 * `isTransientNetworkError` says whether retrying the same request makes
 * sense (DNS blip, reset socket) or not (bad request, missing key).
 */

import dns from 'node:dns';

interface ErrorLike {
  name?: string;
  message?: string;
  code?: string | number;
  errno?: string | number;
  syscall?: string;
  hostname?: string;
  address?: string;
  port?: number;
  cause?: unknown;
  errors?: unknown[];
}

/** Codes worth retrying: the request never reached the API or the socket died. */
const TRANSIENT_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_FAIL',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'ENETUNREACH',
  'ENETDOWN',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
]);

function chain(err: unknown, depth = 0): ErrorLike[] {
  if (!err || depth > 6) return [];
  if (typeof err !== 'object') return [{ message: String(err) }];
  const e = err as ErrorLike;
  const out: ErrorLike[] = [e];
  if (Array.isArray(e.errors)) {
    for (const inner of e.errors) out.push(...chain(inner, depth + 1));
  }
  if (e.cause) out.push(...chain(e.cause, depth + 1));
  return out;
}

/**
 * One-line, log-safe description: `fetch failed (EAI_AGAIN getaddrinfo
 * sheets.googleapis.com)` instead of just `fetch failed`.
 */
export function describeFetchError(err: unknown): string {
  const parts = chain(err);
  if (parts.length === 0) return String(err);
  const head = parts[0].message || String(err);
  const details: string[] = [];
  for (const part of parts.slice(1)) {
    const code = part.code !== undefined ? String(part.code) : '';
    const bits = [
      code,
      part.syscall,
      part.hostname ? `host=${part.hostname}` : '',
      part.address ? `addr=${part.address}` : '',
      part.port ? `port=${part.port}` : '',
      // The cause message usually repeats the code ("getaddrinfo ENOTFOUND x");
      // keep it only when it adds information (TLS errors, "bad port", ...).
      part.message && part.message !== head && !(code && part.message.includes(code))
        ? part.message
        : '',
    ].filter(Boolean);
    if (bits.length > 0) details.push(bits.join(' '));
  }
  const unique = [...new Set(details)];
  return unique.length > 0 ? `${head} (${unique.join(' <- ')})` : head;
}

/** True when the failure is a network blip that a short retry can survive. */
export function isTransientNetworkError(err: unknown): boolean {
  const parts = chain(err);
  if (
    parts.some((part) => part.code !== undefined && TRANSIENT_CODES.has(String(part.code)))
  ) {
    return true;
  }
  const message = String((parts[0] as ErrorLike | undefined)?.message ?? '');
  return /fetch failed|socket hang up|other side closed|network|EAI_AGAIN/i.test(message);
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * `fetch` with a timeout and a couple of retries for connection-level
 * failures. HTTP error statuses are returned untouched: those are the callers'
 * business (rate limits, auth, bad requests).
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  opts: { timeoutMs: number; attempts?: number; label: string },
): Promise<Response> {
  const attempts = Math.max(opts.attempts ?? 3, 1);
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fetch(url, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(opts.timeoutMs),
      });
    } catch (err) {
      lastError = err;
      if (attempt >= attempts || !isTransientNetworkError(err)) break;
      console.warn(
        `[net] ${opts.label} attempt ${attempt}/${attempts} failed, retrying: ${describeFetchError(err)}`,
      );
      await delay(250 * attempt);
    }
  }
  throw new Error(`${opts.label}: ${describeFetchError(lastError)}`);
}

/**
 * Railway (like most container runtimes) gives the container no usable IPv6
 * route. A DNS answer that lists an AAAA record first makes undici dial an
 * unreachable IPv6 address, which then surfaces only as `fetch failed` - for
 * Sheets, OAuth and Gemini at the same time. IPv4 first keeps every outbound
 * call on the route that actually works, and is harmless where IPv6 is fine.
 */
export function preferIpv4(): void {
  dns.setDefaultResultOrder('ipv4first');
}

function lookupHost(host: string): Promise<{ address: string; family: number }> {
  return new Promise((resolve, reject) => {
    dns.lookup(host, (err, address, family) => {
      if (err) reject(err);
      else resolve({ address, family });
    });
  });
}

/**
 * One-off boot log of what the container resolves for each outbound API. When
 * a deploy cannot reach Google, this says whether DNS is the problem before
 * the first sync failure appears.
 */
export async function logOutboundDns(hosts: string[]): Promise<void> {
  for (const host of hosts) {
    try {
      const { address, family } = await lookupHost(host);
      console.log(`[net] ${host} -> ${address} (IPv${family})`);
    } catch (err) {
      console.error(`[net] ${host} lookup failed: ${describeFetchError(err)}`);
    }
  }
}
