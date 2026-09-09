/**
 * CLI-side license gating. The open core is going away — Closure is a paid
 * product with a short free trial. The rules:
 *
 *   - The first `TRIAL_LIMIT` captures on a fresh machine are free (no key).
 *   - After the trial, `closure capture` refuses without a valid license key.
 *   - Read/search/promote commands are never gated. Only captures spend the
 *     trial and only captures are refused when the trial runs out.
 *   - A license key is loaded from $CLOSURE_LICENSE_KEY or ~/.closure/license.
 *     Validation is deferred to the server (`/api/license/verify`); the result
 *     is cached at ~/.closure/license.cache for 24 hours so offline use works
 *     for a day after the last successful check.
 *
 * The CLI must never see LICENSE_SIGNING_SECRET — that is what makes the
 * server → client trust boundary honest. This module deliberately does not
 * implement offline HMAC verification; it goes to the server.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const TRIAL_LIMIT = 20;
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h
export const DEFAULT_SERVER_URL = 'https://closure-server-production.up.railway.app';

export interface LicenseEnv {
  env: NodeJS.ProcessEnv;
  /** Injectable for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Optional clock for tests. Defaults to Date.now. */
  now?: () => number;
}

export interface LicenseGateOk {
  allowed: true;
  reason: 'license' | 'trial';
  tier?: string;
  /** Trial captures remaining after this one is spent (only when reason=trial). */
  remaining?: number;
}

export interface LicenseGateBlocked {
  allowed: false;
  reason: 'trial-exhausted' | 'invalid-license' | 'unreachable' | 'stale-cache';
  message: string;
}

export type LicenseGate = LicenseGateOk | LicenseGateBlocked;

interface CacheEntry {
  key: string;
  valid: boolean;
  tier?: string;
  checkedAt: number;
}

interface TrialState {
  count: number;
  firstAt: number;
}

// --- paths ------------------------------------------------------------------

/** Root for CLI-owned state. Overridable with $CLOSURE_HOME for tests + sandboxing. */
export function closureHome(env: NodeJS.ProcessEnv): string {
  return env.CLOSURE_HOME || path.join(homedir(), '.closure');
}

function licenseKeyPath(env: NodeJS.ProcessEnv): string {
  return path.join(closureHome(env), 'license');
}

function accessTokenPath(env: NodeJS.ProcessEnv): string {
  return path.join(closureHome(env), 'access-token');
}

function cachePath(env: NodeJS.ProcessEnv): string {
  return path.join(closureHome(env), 'license.cache');
}

function trialPath(env: NodeJS.ProcessEnv): string {
  return path.join(closureHome(env), 'trial.json');
}

function ensureHome(env: NodeJS.ProcessEnv): string {
  const home = closureHome(env);
  mkdirSync(home, { recursive: true });
  return home;
}

// --- license key ------------------------------------------------------------

/** Resolve the license key from env → file. Returns null if neither is set. */
export function loadLicenseKey(env: NodeJS.ProcessEnv): string | null {
  const fromEnv = env.CLOSURE_LICENSE_KEY?.trim();
  if (fromEnv) return fromEnv;
  const file = licenseKeyPath(env);
  if (!existsSync(file)) return null;
  const contents = readFileSync(file, 'utf8').trim();
  return contents || null;
}

/** Persist a key to ~/.closure/license (0600 permissions where supported). */
export function installLicenseKey(env: NodeJS.ProcessEnv, key: string): string {
  ensureHome(env);
  const file = licenseKeyPath(env);
  writeFileSync(file, key.trim() + '\n', { mode: 0o600 });
  // Any cached result was for a previous key; drop it so the next check re-verifies.
  try {
    if (existsSync(cachePath(env))) writeFileSync(cachePath(env), '', { mode: 0o600 });
  } catch {
    // best-effort
  }
  return file;
}

// --- hosted-store access token ------------------------------------------------
//
// Separate from the license key: the license key gates the paid product
// (capture allowance), the access token authenticates against the hosted
// store's bearer-auth endpoints (SPEC.md: "Auth on the endpoint, one user,
// no sharing"). Mirrors loadLicenseKey/installLicenseKey above.

/** Resolve the hosted-store access token from env → file. Null if neither is set. */
export function loadAccessToken(env: NodeJS.ProcessEnv): string | null {
  const fromEnv = env.CLOSURE_ACCESS_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const file = accessTokenPath(env);
  if (!existsSync(file)) return null;
  const contents = readFileSync(file, 'utf8').trim();
  return contents || null;
}

/** Persist an access token to ~/.closure/access-token (0600 permissions where supported). */
export function installAccessToken(env: NodeJS.ProcessEnv, token: string): string {
  ensureHome(env);
  const file = accessTokenPath(env);
  writeFileSync(file, token.trim() + '\n', { mode: 0o600 });
  return file;
}

// --- cache ------------------------------------------------------------------

function readCache(env: NodeJS.ProcessEnv): CacheEntry | null {
  const file = cachePath(env);
  if (!existsSync(file)) return null;
  const raw = readFileSync(file, 'utf8').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as CacheEntry;
  } catch {
    return null;
  }
}

function writeCache(env: NodeJS.ProcessEnv, entry: CacheEntry): void {
  ensureHome(env);
  writeFileSync(cachePath(env), JSON.stringify(entry), { mode: 0o600 });
}

// --- trial state ------------------------------------------------------------

export function readTrialState(env: NodeJS.ProcessEnv, now: () => number = Date.now): TrialState {
  const file = trialPath(env);
  if (!existsSync(file)) return { count: 0, firstAt: now() };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as TrialState;
    if (typeof parsed.count === 'number' && typeof parsed.firstAt === 'number') return parsed;
  } catch {
    // fall through to fresh state
  }
  return { count: 0, firstAt: now() };
}

export function bumpTrialState(env: NodeJS.ProcessEnv, now: () => number = Date.now): TrialState {
  const state = readTrialState(env, now);
  const next: TrialState = {
    count: state.count + 1,
    firstAt: state.firstAt || now(),
  };
  ensureHome(env);
  writeFileSync(trialPath(env), JSON.stringify(next), { mode: 0o600 });
  return next;
}

// --- verification -----------------------------------------------------------

function serverUrl(env: NodeJS.ProcessEnv): string {
  return (env.CLOSURE_SERVER_URL || DEFAULT_SERVER_URL).replace(/\/+$/, '');
}

interface VerifyResponse {
  valid: boolean;
  tier?: string;
  email?: string;
}

/**
 * Ask the server if this key is valid. Never throws — network failures return
 * `{ valid: false, reason: 'unreachable' }` and callers decide what to do
 * (fall through to cache).
 */
async function verifyWithServer(
  key: string,
  ctx: LicenseEnv,
): Promise<{ valid: boolean; tier?: string } | { valid: false; reason: 'unreachable' }> {
  const url = `${serverUrl(ctx.env)}/api/license/verify`;
  const fetchImpl = ctx.fetchImpl ?? (globalThis.fetch as typeof fetch);
  if (!fetchImpl) return { valid: false, reason: 'unreachable' };
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    if (!res.ok) {
      // A 4xx from the server (e.g. malformed body) is not "unreachable" — the
      // server said no. Treat as invalid.
      if (res.status >= 400 && res.status < 500) {
        return { valid: false };
      }
      return { valid: false, reason: 'unreachable' };
    }
    const body = (await res.json()) as VerifyResponse;
    return { valid: !!body.valid, tier: body.tier };
  } catch {
    return { valid: false, reason: 'unreachable' };
  }
}

/**
 * Verify a license key, using cache when the server is unreachable and the
 * cache is still fresh. On a successful server response the cache is refreshed.
 */
export async function verifyLicense(
  key: string,
  ctx: LicenseEnv,
): Promise<{ valid: boolean; tier?: string; source: 'server' | 'cache' | 'none' }> {
  const now = ctx.now ?? Date.now;
  const server = await verifyWithServer(key, ctx);
  if ('reason' in server && server.reason === 'unreachable') {
    const cached = readCache(ctx.env);
    if (cached && cached.key === key && now() - cached.checkedAt < CACHE_TTL_MS) {
      return { valid: cached.valid, tier: cached.tier, source: 'cache' };
    }
    return { valid: false, source: 'none' };
  }
  // Server responded (positively or negatively). Update the cache.
  const tier = 'tier' in server ? server.tier : undefined;
  writeCache(ctx.env, {
    key,
    valid: server.valid,
    tier: server.valid ? tier : undefined,
    checkedAt: now(),
  });
  return { valid: server.valid, tier, source: 'server' };
}

// --- the gate ---------------------------------------------------------------

/** Marketing URL the CLI points users at when the trial runs out. */
export function buyUrl(env: NodeJS.ProcessEnv): string {
  return env.CLOSURE_BUY_URL || 'https://closure.dev/#pricing';
}

/**
 * Called by `closure capture` before actually storing anything. Returns a
 * verdict; callers spend a trial slot only on `reason: 'trial'` and only after
 * the capture itself succeeds (so a failed capture doesn't burn a slot).
 */
export async function checkCaptureAllowed(ctx: LicenseEnv): Promise<LicenseGate> {
  const trialLimit = Number.parseInt(ctx.env.CLOSURE_TRIAL_LIMIT ?? '', 10) || TRIAL_LIMIT;
  const key = loadLicenseKey(ctx.env);

  if (key) {
    const { valid, tier, source } = await verifyLicense(key, ctx);
    if (valid) return { allowed: true, reason: 'license', tier };
    if (source === 'none') {
      return {
        allowed: false,
        reason: 'unreachable',
        message:
          `Cannot reach the license server at ${serverUrl(ctx.env)} and no fresh cache.\n` +
          `Try again once online, or set $CLOSURE_SERVER_URL if it moved.`,
      };
    }
    return {
      allowed: false,
      reason: 'invalid-license',
      message:
        `The installed license key was rejected by ${serverUrl(ctx.env)}.\n` +
        `If you just bought a key, run: closure license <key>\n` +
        `Or buy one at ${buyUrl(ctx.env)}.`,
    };
  }

  // No license → trial mode. Count captures already spent, refuse past the limit.
  const state = readTrialState(ctx.env, ctx.now);
  if (state.count >= trialLimit) {
    return {
      allowed: false,
      reason: 'trial-exhausted',
      message:
        `Free trial used — ${state.count} of ${trialLimit} captures spent.\n` +
        `Buy a license at ${buyUrl(ctx.env)} and install it with:\n` +
        `  closure license <key>`,
    };
  }
  const remaining = trialLimit - state.count - 1;
  return { allowed: true, reason: 'trial', remaining };
}
