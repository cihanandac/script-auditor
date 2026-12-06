import { describe, expect, it, vi } from 'vitest';
import { IssueTracker } from '../src/issues.js';
import { emptyState, findingKey, type Review } from '../src/state.js';

const review: Review = {
  verdict: 'malicious',
  reasons: [],
  confidence: 1,
  model: 'test',
  provider: 'test',
  reviewedAt: '',
  summary: 'Flagged',
};
const key = 'https://example.org/a.js';
const item = {
  key,
  url: key,
  host: 'example.org',
  pages: [key],
  newSha256: 'a',
  newHost: false,
  kind: 'new' as const,
  queuedAt: '',
  attempts: 0,
  reviewKey: 'a',
};

describe('runner issue tracking', () => {
  it('recovers a created issue, checks both actors and revokes approval independently per hash', async () => {
    const state = emptyState(new Date());
    const reviewed = [{ item, review, cached: false }];
    const issue = {
      number: 7,
      state: 'open',
      html_url: 'https://github.com/x/y/issues/7',
      body: '',
      user: { login: 'github-actions[bot]' },
      labels: [{ name: 'auditor:checked' }],
    };
    let creates = 0;
    let labelPermission = 'triage';
    let unavailable = false;
    const request = vi.fn<typeof fetch>(async (url, options) => {
      const path = String(url).split('/repos/x/y/')[1]!;
      if (unavailable) return new Response(null, { status: 503 });
      if (path.startsWith('issues?')) return Response.json(creates ? [issue] : []);
      if (path === 'issues' && options?.method === 'POST') {
        creates++;
        issue.body = JSON.parse(String(options.body)).body;
        return Response.json(issue);
      }
      if (path === 'issues/7') return Response.json(issue);
      if (path.startsWith('issues/7/events?'))
        return Response.json([
          {
            event: 'labeled',
            actor: { login: 'alice', type: 'User' },
            label: issue.labels[0],
            created_at: '1',
          },
          { event: 'closed', actor: { login: 'bob', type: 'User' }, created_at: '2' },
        ]);
      if (path.startsWith('collaborators/'))
        return Response.json({ permission: path.includes('alice') ? labelPermission : 'write' });
      throw new Error(path);
    });
    const sync = () => new IssueTracker('x/y', 'test', undefined, request).sync(state, reviewed);
    const entry = () => state.inspections!.findings[findingKey(key, 'a')]!;
    await sync();
    delete state.inspections; // GitHub creation succeeded but the state push failed.
    issue.state = 'closed';
    await sync();
    expect(creates).toBe(1);
    expect(entry().checked).toBeUndefined();
    labelPermission = 'write';
    await sync();
    expect(entry().checked).toEqual({ by: 'bob', at: '2' });
    expect(state.inspections!.findings[findingKey(key, 'b')]).toBeUndefined();
    unavailable = true;
    expect(await sync()).toEqual([expect.stringContaining('HTTP 503')]);
    expect(entry().checked).toBeUndefined();
    expect(entry().number).toBe(7);
    unavailable = false;
    expect(await sync()).toEqual([]);
    expect(entry().checked).toBeDefined();
    issue.state = 'open';
    await sync();
    expect(entry().checked).toBeUndefined();
  });
});
