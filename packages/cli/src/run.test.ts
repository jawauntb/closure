/**
 * The CLI as the user drives it: capture → search → promote → get, idempotence,
 * harness outputs, and the capture daemon. `run()` is exercised directly with an
 * injected store root and captured I/O — no process spawned.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '@closure/core';
import { run, type Io } from './run.js';
import { createDaemon } from './daemon.js';

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'closure-cli-test-'));
  home = mkdtempSync(join(tmpdir(), 'closure-cli-home-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function mkIo(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    // CLOSURE_HOME points at a temp dir so license/trial state never touches
    // the real ~/.closure. These tests don't exercise the license gate; the
    // built-in 20-capture trial covers everything they do.
    env: { CLOSURE_STORE: root, CLOSURE_HOME: home },
    out: (s) => out.push(s),
    err: (e) => err.push(e),
    stdin: null,
  };
  return { io, out, err };
}

describe('capture → search → promote → get', () => {
  it('captures text to inbox, finds it, promotes it, gets it', async () => {
    const cap = mkIo();
    expect(await run(['capture', '--text', 'hello advance-party world', '--why', 'because', '--json'], cap.io)).toBe(0);
    const captured = JSON.parse(cap.out[0]!);
    expect(captured.deduped).toBe(false);
    expect(captured.tier).toBe('inbox');
    expect(captured.kind).toBe('source');
    expect(readdirSync(join(root, 'inbox'))).toHaveLength(1);

    const search = mkIo();
    await run(['search', 'advance-party', '--tier', 'inbox', '--json'], search.io);
    const hits = JSON.parse(search.out[0]!);
    expect(hits).toHaveLength(1);
    expect(hits[0].why).toBe('because');
    const id = hits[0].id;

    const promote = mkIo();
    await run(['promote', id], promote.io);
    expect(promote.out[0]).toContain(`${id} -> canon`);

    const get = mkIo();
    await run(['get', id, '--json'], get.io);
    const rec = JSON.parse(get.out[0]!);
    expect(rec.tier).toBe('canon');
    expect(rec.body).toContain('advance-party');
  });

  it('is idempotent — capturing the same text twice dedupes', async () => {
    const a = mkIo();
    await run(['capture', '--text', 'same thing', '--json'], a.io);
    const b = mkIo();
    await run(['capture', '--text', 'same thing', '--json'], b.io);
    expect(JSON.parse(b.out[0]!).deduped).toBe(true);
    expect(readdirSync(join(root, 'inbox'))).toHaveLength(1);
  });

  it('captures a harness output with provenance', async () => {
    const cap = mkIo();
    await run(
      ['capture', '--text', '# skill: primer', '--kind', 'output', '--harness', 'claude-code', '--path', 'skills/primer/SKILL.md', '--json'],
      cap.io,
    );
    const id = JSON.parse(cap.out[0]!).id;
    const get = mkIo();
    await run(['get', id, '--json'], get.io);
    const rec = JSON.parse(get.out[0]!);
    expect(rec.kind).toBe('output');
    expect(rec.provenance.harness).toBe('claude-code');
    expect(rec.provenance.path).toBe('skills/primer/SKILL.md');
  });

  it('path prints the resolved store root', async () => {
    const p = mkIo();
    await run(['path'], p.io);
    expect(p.out[0]).toBe(root);
  });
});

describe('capture daemon', () => {
  it('accepts a POST /capture and stores it; /health reports counts', async () => {
    const store = new Store(root);
    const server = createDaemon(store);
    await new Promise<void>((r) => server.listen(0, r));
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const res = await fetch(`http://127.0.0.1:${port}/capture`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'daemon-captured note', why: 'via daemon', harness: 'browser' }),
      });
      const body = (await res.json()) as { ok: boolean; tier: string };
      expect(body.ok).toBe(true);
      expect(body.tier).toBe('inbox');

      const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { inbox: number };
      expect(health.inbox).toBe(1);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
