/**
 * License gating: 20-capture free trial, then require a server-verified key.
 * The gate is driven through `run()` with a fake fetch and a temp $CLOSURE_HOME,
 * so no network, no real ~/.closure state.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run, type Io } from './run.js';
import { closureHome, TRIAL_LIMIT, readTrialState } from './license.js';

let store: string;
let home: string;

beforeEach(() => {
  store = mkdtempSync(join(tmpdir(), 'closure-cli-store-'));
  home = mkdtempSync(join(tmpdir(), 'closure-cli-home-'));
});
afterEach(() => {
  rmSync(store, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

interface FakeResponse {
  status: number;
  body: unknown;
}

/** A fetch double that returns a queued sequence of responses. */
function fakeFetch(responses: FakeResponse[]): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    calls.push(typeof input === 'string' ? input : (input as URL).toString());
    const next = responses.shift();
    if (!next) throw new Error('no more fake responses queued');
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetch: fetchImpl, calls };
}

/** Fetch that always rejects — simulates offline. */
const offlineFetch: typeof fetch = async () => {
  throw new Error('network unreachable');
};

function mkIo(opts: {
  fetchImpl?: typeof fetch;
  env?: Record<string, string>;
  now?: () => number;
} = {}): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    env: {
      CLOSURE_STORE: store,
      CLOSURE_HOME: home,
      CLOSURE_SERVER_URL: 'http://fake.local',
      // These tests exercise the license/trial gate, not the hosted-store
      // HTTP client — keep captures on the local-FS store so the queued fake
      // fetch above is only ever consumed by license verification calls.
      CLOSURE_MODE: 'local',
      ...opts.env,
    },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    stdin: null,
    fetchImpl: opts.fetchImpl,
    now: opts.now,
  };
  return { io, out, err };
}

async function capture(io: Io, seed: string): Promise<number> {
  return run(['capture', '--text', seed, '--json'], io);
}

describe('free trial', () => {
  it(`allows the first ${TRIAL_LIMIT} captures with no license`, async () => {
    for (let i = 0; i < TRIAL_LIMIT; i += 1) {
      const { io, out } = mkIo();
      const code = await capture(io, `note ${i}`);
      expect(code).toBe(0);
      const body = JSON.parse(out[0]!);
      expect(body.trial.remaining).toBe(TRIAL_LIMIT - i - 1);
    }
    const state = readTrialState({ CLOSURE_HOME: home });
    expect(state.count).toBe(TRIAL_LIMIT);
  });

  it(`refuses capture N+1 without a license`, async () => {
    for (let i = 0; i < TRIAL_LIMIT; i += 1) {
      const r = mkIo();
      expect(await capture(r.io, `note ${i}`)).toBe(0);
    }
    const blocked = mkIo();
    const code = await capture(blocked.io, 'one too many');
    expect(code).toBe(1);
    const body = JSON.parse(blocked.out[0]!);
    expect(body.error).toBe('trial-exhausted');
    expect(body.message).toMatch(/closure license <key>/);
  });

  it('does NOT spend a trial slot on read commands', async () => {
    // Burn one capture, then run search/recent/list/get many times.
    const cap = mkIo();
    await capture(cap.io, 'hello');
    for (let i = 0; i < 100; i += 1) {
      const r = mkIo();
      await run(['recent', '--json'], r.io);
      await run(['search', 'hello', '--json'], r.io);
      await run(['list'], r.io);
    }
    const state = readTrialState({ CLOSURE_HOME: home });
    expect(state.count).toBe(1);
  });

  it('does NOT spend a trial slot if the capture itself fails', async () => {
    const bad = mkIo();
    // Pointing --html-file at a non-existent path throws in readFileSync,
    // before store.capture ever runs. Trial counter must stay at 0.
    const code = await run(
      ['capture', '--html-file', '/definitely/does/not/exist.html', '--json'],
      bad.io,
    );
    expect(code).not.toBe(0);
    const state = readTrialState({ CLOSURE_HOME: home });
    expect(state.count).toBe(0);
  });

  it('respects a lowered CLOSURE_TRIAL_LIMIT (test convenience)', async () => {
    const one = mkIo({ env: { CLOSURE_TRIAL_LIMIT: '1' } });
    expect(await capture(one.io, 'first')).toBe(0);
    const blocked = mkIo({ env: { CLOSURE_TRIAL_LIMIT: '1' } });
    expect(await capture(blocked.io, 'second')).toBe(1);
    expect(JSON.parse(blocked.out[0]!).error).toBe('trial-exhausted');
  });
});

describe('license commands', () => {
  const goodKey = 'CLO-abcdefgh-ijklmnop';

  it('installs a license and writes it to the CLOSURE_HOME/license file', async () => {
    const { fetch, calls } = fakeFetch([{ status: 200, body: { valid: true, tier: 'lifetime' } }]);
    const inst = mkIo({ fetchImpl: fetch });
    const code = await run(['license', goodKey], inst.io);
    expect(code).toBe(0);
    expect(inst.out.join('\n')).toMatch(/tier=lifetime/);
    expect(readFileSync(join(home, 'license'), 'utf8').trim()).toBe(goodKey);
    expect(calls[0]).toBe('http://fake.local/api/license/verify');
  });

  it('rejects a syntactically obvious non-key', async () => {
    const bad = mkIo();
    const code = await run(['license', 'not-a-real-key'], bad.io);
    expect(code).toBe(2);
    expect(existsSync(join(home, 'license'))).toBe(false);
  });

  it('license status without a key shows trial usage', async () => {
    const cap = mkIo();
    await capture(cap.io, 'one');
    const s = mkIo();
    await run(['license', 'status'], s.io);
    expect(s.out.join('\n')).toMatch(/no license installed. trial: 1\/20/);
  });

  it('license status with a valid key reports valid + tier', async () => {
    const { fetch } = fakeFetch([
      { status: 200, body: { valid: true, tier: 'lifetime' } }, // install
      { status: 200, body: { valid: true, tier: 'lifetime' } }, // status re-check
    ]);
    const inst = mkIo({ fetchImpl: fetch });
    await run(['license', goodKey], inst.io);
    const s = mkIo({ fetchImpl: fetch });
    const code = await run(['license', 'status'], s.io);
    expect(code).toBe(0);
    expect(s.out.join('\n')).toMatch(/license: valid.*tier=lifetime.*via server/);
  });
});

describe('licensed captures', () => {
  const goodKey = 'CLO-abcdefgh-ijklmnop';

  it('a valid license unlocks unlimited captures without touching the trial', async () => {
    const install = fakeFetch([{ status: 200, body: { valid: true, tier: 'lifetime' } }]);
    await run(['license', goodKey], mkIo({ fetchImpl: install.fetch }).io);

    // A fresh fake fetch that keeps saying valid — one server call per capture
    // (until the cache kicks in — cache updates each success, so subsequent
    // calls still hit the server in this test because we always return valid).
    const many = fakeFetch(
      Array.from({ length: TRIAL_LIMIT + 5 }, () => ({
        status: 200,
        body: { valid: true, tier: 'lifetime' },
      })),
    );
    for (let i = 0; i < TRIAL_LIMIT + 5; i += 1) {
      const cap = mkIo({ fetchImpl: many.fetch });
      const code = await capture(cap.io, `licensed ${i}`);
      expect(code).toBe(0);
      const body = JSON.parse(cap.out[0]!);
      expect(body.license.tier).toBe('lifetime');
      expect(body.trial).toBeUndefined();
    }
    // Trial counter was never incremented.
    const state = readTrialState({ CLOSURE_HOME: home });
    expect(state.count).toBe(0);
  });

  it('an invalid license blocks capture', async () => {
    const install = fakeFetch([
      { status: 200, body: { valid: true, tier: 'lifetime' } }, // initial install succeeds
      { status: 200, body: { valid: false } }, // later revocation
    ]);
    await run(['license', goodKey], mkIo({ fetchImpl: install.fetch }).io);
    const cap = mkIo({ fetchImpl: install.fetch });
    const code = await capture(cap.io, 'after revocation');
    expect(code).toBe(1);
    const body = JSON.parse(cap.out[0]!);
    expect(body.error).toBe('invalid-license');
  });

  it('server unreachable + no fresh cache → clear denial, key stays installed', async () => {
    // Install phase: server unreachable, so cache never populates.
    const inst = mkIo({ fetchImpl: offlineFetch });
    await run(['license', goodKey], inst.io);
    expect(existsSync(join(home, 'license'))).toBe(true);

    const cap = mkIo({ fetchImpl: offlineFetch });
    const code = await capture(cap.io, 'offline capture');
    expect(code).toBe(1);
    const body = JSON.parse(cap.out[0]!);
    expect(body.error).toBe('unreachable');
  });

  it('server unreachable but cache is fresh → capture succeeds from cache', async () => {
    const t0 = 1_000_000_000_000;
    // Prime the cache with a valid server response.
    const primed = fakeFetch([{ status: 200, body: { valid: true, tier: 'monthly' } }]);
    await run(['license', goodKey], mkIo({ fetchImpl: primed.fetch, now: () => t0 }).io);

    // Now go offline. Cache is still within its 24h TTL.
    const cap = mkIo({ fetchImpl: offlineFetch, now: () => t0 + 60_000 });
    const code = await capture(cap.io, 'offline but cached');
    expect(code).toBe(0);
    const body = JSON.parse(cap.out[0]!);
    expect(body.license.tier).toBe('monthly');
  });
});

describe('CLOSURE_HOME isolation', () => {
  it('all license/trial state is confined to CLOSURE_HOME', async () => {
    const cap = mkIo();
    await capture(cap.io, 'inside home');
    expect(existsSync(join(home, 'trial.json'))).toBe(true);
    expect(closureHome({ CLOSURE_HOME: home })).toBe(home);
  });
});
