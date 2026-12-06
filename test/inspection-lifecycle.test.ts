import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config.js';
import { IssueTracker } from '../src/issues.js';
import { runAudit } from '../src/run.js';
import { sha256 } from '../src/script-key.js';
import { DataStore } from '../src/state.js';
import { buildSite } from '../src/site.js';

it('keeps decisions on the exact bytes through issue events, changed content and rollbacks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'audit-inspections-'));
  const siteDir = join(dir, 'site');
  const page = 'https://example.org/';
  const key = 'https://cdn.example/lib.js';
  const host = new URL(key).hostname;
  const config = parseConfig({ pages: [page], llm: { reviewBaseline: true } });
  const review = vi.fn(async () => ({
    verdict: 'suspicious' as const,
    confidence: 1,
    summary: 'Inspect',
    reasons: [],
  }));
  const closed = new Set<number>();
  const issues: string[] = [];
  function issue(number: number) {
    return {
      number,
      html_url: `https://github.com/x/y/issues/${number}`,
      state: closed.has(number) ? 'closed' : 'open',
      labels: [{ name: 'auditor:checked' }],
      body: issues[number - 1],
      user: { login: 'github-actions[bot]' },
    };
  }
  const request: typeof fetch = async (url, options) => {
    const path = String(url).split('/repos/x/y/')[1]!;
    if (path.startsWith('issues?')) return Response.json(issues.map((_, i) => issue(i + 1)));
    if (path === 'issues' && options?.method === 'POST') {
      issues.push(JSON.parse(String(options.body)).body);
      return Response.json(issue(issues.length));
    }
    if (path.startsWith('collaborators/')) return Response.json({ permission: 'write' });
    if (path.includes('/events?'))
      return Response.json(
        ['labeled', 'closed'].map((event) => ({
          event,
          label: { name: 'auditor:checked' },
          actor: { login: 'inspector', type: 'User' },
          created_at: '2026-01-01T00:00:00Z',
        })),
      );
    if (/^issues\/\d+$/.test(path)) return Response.json(issue(Number(path.split('/')[1])));
    throw new Error(path);
  };
  const tracker = new IssueTracker('x/y', 'token', undefined, request);
  const store = new DataStore(join(dir, 'data'));
  const audit = (body: string) =>
    runAudit({
      config,
      dataDir: store.dir,
      siteDir,
      reviewer: { provider: 'test', model: 'test', review },
      issueTracker: tracker,
      crawler: async () => ({
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        consentAccepted: false,
        consentConfigured: false,
        pages: [
          { url: page, name: 'Home', scriptUrls: [key], scannedAt: new Date().toISOString() },
        ],
        scripts: new Map([
          [
            key,
            {
              key,
              url: key,
              host,
              sha256: sha256(body),
              body: Buffer.from(body),
              pages: new Set([page]),
            },
          ],
        ]),
      }),
    });
  const refresh = async (number: number) => {
    const state = await store.load(new Date());
    await tracker.sync(state, [], number);
    await store.save(state);
    await buildSite(state, config, siteDir);
    return readFile(join(siteDir, 'index.html'), 'utf8');
  };
  try {
    await audit('tick(1);');
    closed.add(1);
    expect(await refresh(1)).toContain('<h2>Checked</h2>');
    const changed = await audit('tick(2);');
    expect(changed.report.alerts).toHaveLength(1);
    expect(issues).toHaveLength(2);
    // A delayed closure event for A must not accept B.
    const index = await refresh(1);
    expect(index).toContain('1 needs attention');
    expect(index).toContain('Issue #2</a>');
    expect(index).not.toContain('<h2>Checked</h2>');
    expect((await audit('tick(1);')).report.alerts).toEqual([]);
    expect(await refresh(1)).toContain('Issue #1</a>');
    closed.delete(1);
    expect(await refresh(1)).toContain('1 needs attention');
    expect(issues).toHaveLength(2);
    expect(review).toHaveBeenCalledTimes(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
