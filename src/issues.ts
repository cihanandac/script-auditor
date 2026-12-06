import { createHash } from 'node:crypto';
import type { ReviewedItem } from './review/queue.js';
import {
  findingKey,
  isLoaded,
  observedVersions,
  type Inspection,
  type Review,
  type State,
} from './state.js';

const LABEL = 'auditor:checked';

interface Issue {
  number: number;
  html_url: string;
  state: string;
  labels: { name: string }[];
  body: string | null;
  user: { login: string };
  pull_request?: unknown;
}

interface IssueEvent {
  event: string;
  actor: { login: string; type: string } | null;
  created_at: string;
  label?: { name: string };
}

interface Finding {
  key: string;
  sha256: string;
  review: Review;
  pages: string[];
}

function literal(value: string): string {
  return '`' + value.replace(/[\r\n`]/g, ' ') + '`';
}

/** Reconcile against current GitHub state; never treat an event payload as authorization. */
export class IssueTracker {
  private readonly permissions = new Map<string, boolean>();
  constructor(
    readonly repository: string,
    private readonly token: string,
    private readonly api = 'https://api.github.com',
    private readonly request = fetch,
  ) {}

  private async apiRequest<T>(path: string, body?: unknown): Promise<T> {
    const response = await this.request(`${this.api}/repos/${this.repository}/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`GitHub ${path}: HTTP ${response.status}`);
    return (await response.json()) as T;
  }

  private async *list<T>(path: string): AsyncGenerator<T> {
    for (let page = 1; ; page++) {
      const rows = await this.apiRequest<T[]>(
        `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`,
      );
      yield* rows;
      if (rows.length < 100) return;
    }
  }

  private async canCheck(event: IssueEvent): Promise<boolean> {
    if (!event.actor || event.actor.type !== 'User') return false;
    const login = event.actor.login;
    if (!this.permissions.has(login)) {
      const { permission } = await this.apiRequest<{ permission: string }>(
        `collaborators/${encodeURIComponent(login)}/permission`,
      );
      this.permissions.set(login, ['admin', 'maintain', 'write'].includes(permission));
    }
    return this.permissions.get(login)!;
  }

  private async decision(issue: Issue): Promise<Inspection['checked']> {
    if (issue.state !== 'closed' || !issue.labels.some((label) => label.name === LABEL)) return;
    let labeled: IssueEvent | undefined;
    let closed: IssueEvent | undefined;
    for await (const event of this.list<IssueEvent>(`issues/${issue.number}/events`)) {
      if (event.label?.name === LABEL) {
        if (event.event === 'labeled') labeled = event;
        if (event.event === 'unlabeled') labeled = undefined;
      }
      if (event.event === 'closed') closed = event;
      if (event.event === 'reopened') closed = undefined;
    }
    if (closed && labeled && (await this.canCheck(closed)) && (await this.canCheck(labeled))) {
      const last = closed.created_at >= labeled.created_at ? closed : labeled;
      return { by: last.actor!.login, at: last.created_at };
    }
  }

  async sync(state: State, reviewed: ReviewedItem[] = [], eventNumber?: number): Promise<string[]> {
    this.permissions.clear();
    const index = (state.inspections ??= { repository: this.repository, findings: {} });
    if (index.repository !== this.repository)
      throw new Error('Inspection data belongs to another repository');
    index.enabled = true;
    const candidates = new Map<string, Finding>();
    const add = (finding: Finding) => {
      const id = findingKey(finding.key, finding.sha256);
      if (finding.review.verdict !== 'benign') candidates.set(id, finding);
    };
    for (const { item, review } of reviewed) {
      add({ key: item.key, sha256: item.newSha256, review, pages: item.pages });
    }
    for (const script of Object.values(state.scripts)
      .filter((s) => isLoaded(s, state))
      .flatMap(observedVersions)) {
      const id = findingKey(script.key, script.sha256);
      const version = script.versions.findLast((v) => v.sha256 === script.sha256);
      const review = index.findings[id]?.review ?? state.reviews[version?.reviewKey ?? ''];
      if (review) add({ ...script, review });
    }
    if (eventNumber) {
      for (const [id, entry] of Object.entries(index.findings)) {
        if (entry.number !== eventNumber) continue;
        const [key, sha256] = JSON.parse(id);
        if (!candidates.has(id)) add({ key, sha256, ...entry });
      }
    }
    // Recover create-before-save failures from bot-authored issues, not arbitrary titles
    // or hashes pasted into user issues. Fetch this list only when a mapping is missing.
    let recovered: Promise<Map<string, Issue>> | undefined;
    const syncOne = async (id: string, finding: Finding) => {
      const previous = index.findings[id];
      let issue: Issue;
      if (previous) {
        delete previous.checked;
        issue = await this.apiRequest<Issue>(`issues/${previous.number}`);
      } else {
        recovered ??= this.recoverIssues();
        const marker = `<!-- script-auditor:${createHash('sha256').update(id).digest('hex')} -->`;
        issue =
          (await recovered).get(marker) ??
          (await this.apiRequest<Issue>('issues', {
            title: `${finding.review.verdict}: ${finding.key}`.slice(0, 240),
            body: [
              marker,
              `Script: ${literal(finding.key)}`,
              `SHA-256: ${literal(finding.sha256)}`,
              `Automated verdict: ${finding.review.verdict}. ${literal(finding.review.summary)}`,
              `Pages:\n${finding.pages.map((page) => `- ${literal(page)}`).join('\n')}`,
              `After inspection, apply \`${LABEL}\` and close to accept these exact bytes.`,
            ].join('\n\n'),
          }));
      }
      const pages = [...new Set([...(previous?.pages ?? []), ...finding.pages])];
      const added = previous ? pages.filter((page) => !previous.pages.includes(page)) : [];
      if (added.length) {
        await this.apiRequest(`issues/${issue.number}/comments`, {
          body: `Also observed on:\n${added.map((page) => `- ${literal(page)}`).join('\n')}`,
        });
      }
      index.findings[id] = {
        number: issue.number,
        url: issue.html_url,
        review: finding.review,
        pages,
      };
      index.findings[id].checked = await this.decision(issue);
    };
    const errors: string[] = [];
    for (const [id, finding] of candidates) {
      try {
        await syncOne(id, finding);
      } catch (error) {
        errors.push(`Issue sync failed for ${finding.key} (${finding.sha256}): ${String(error)}`);
      }
    }
    return errors;
  }

  private async recoverIssues(): Promise<Map<string, Issue>> {
    const recovered = new Map<string, Issue>();
    for await (const candidate of this.list<Issue>(
      'issues?state=all&creator=github-actions%5Bbot%5D',
    )) {
      if (!candidate.pull_request && candidate.user.login === 'github-actions[bot]') {
        recovered.set(candidate.body?.split('\n', 1)[0] ?? '', candidate);
      }
    }
    return recovered;
  }
}
