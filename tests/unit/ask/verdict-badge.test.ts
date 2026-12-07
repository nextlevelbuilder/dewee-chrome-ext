import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { askStrings } from '@/ask/ask-strings';
import { attachBadge, type BadgeOptions, type VerdictBadge } from '@/ask/verdict-badge';
import { quickVerdictSchema, type QuickVerdict } from '@/protocol/quick-port';
import { buttonNamed, byPerson, personClick, trackShadowRoots } from './ask-test-helpers';

const strings = askStrings('en');

/** The conditions of the built-in Slop Detect policy, as the questions sent to the server name them. */
const questions = JSON.parse(readFileSync(join(__dirname, '../../contract-fixtures/quick-actions-v1/slop-detect-questions.en.json'), 'utf8')) as Record<string, { instructions: string }>;
const ids = Object.keys(questions);

function verdict(patch: Partial<QuickVerdict> = {}): QuickVerdict {
  return quickVerdictSchema.parse({
    type: 'quick.verdict',
    runId: 'r1',
    ratioPercent: 72,
    verdict: { label: 'Likely AI Slop', icon: 'robot', tone: 'warning' },
    metricLabel: 'AI slop',
    confidence: 0.83,
    answeredRules: ids.length - 1,
    totalRules: ids.length,
    breakdown: ids.map((id, index) => ({
      id,
      text: questions[id]!.instructions.replace(/^.*Condition: /, ''),
      weight: 'medium',
      probabilityPercent: index === ids.length - 1 ? null : 90 - index * 10,
      matched: index < 2,
    })),
    ...patch,
  });
}

describe('verdict badge', () => {
  let shadows: ReturnType<typeof trackShadowRoots>;
  let badges: VerdictBadge[];
  let calls: Record<'cancel' | 'retry' | 'sidePanel' | 'remove', number>;

  const attach = (anchor: Element | { top: number; bottom: number; left: number; right: number }, patch: Partial<BadgeOptions> = {}) => {
    const badge = attachBadge(document, anchor, {
      strings,
      byPerson,
      onCancel: () => (calls.cancel += 1),
      onRetry: () => (calls.retry += 1),
      onSidePanel: () => (calls.sidePanel += 1),
      onRemove: () => (calls.remove += 1),
      ...patch,
    });
    badges.push(badge);
    return { badge, root: shadows.rootOf(badge.host) };
  };
  const chip = (root: ShadowRoot) => root.querySelector('.chip .main') as HTMLButtonElement;
  const card = (root: ShadowRoot) => root.querySelector('.breakdown') as HTMLElement;
  const post = (id: string, rect: DOMRect) => {
    const el = document.getElementById(id)!;
    el.getBoundingClientRect = () => rect;
    return el;
  };

  beforeEach(() => {
    document.body.innerHTML = '<article id="a">First post</article><article id="b">Second post</article>';
    shadows = trackShadowRoots();
    badges = [];
    calls = { cancel: 0, retry: 0, sidePanel: 0, remove: 0 };
  });
  afterEach(() => {
    for (const badge of badges) badge.remove();
    shadows.restore();
    vi.useRealTimers();
  });

  it('starts as a loading chip in a closed shadow root and leaves the post untouched', () => {
    const el = post('a', new DOMRect(100, 200, 500, 300));
    const before = el.outerHTML;
    const { badge, root } = attach(el);
    expect(shadows.modes).toEqual(['closed']);
    expect(badge.host.shadowRoot).toBeNull();
    expect(badge.host.parentElement).toBe(document.documentElement);
    expect(el.outerHTML).toBe(before);
    expect(chip(root).textContent).toBe('Analyzing…');
    expect(chip(root).disabled).toBe(true);
    expect(card(root).hidden).toBe(true);
  });

  it('cancels the run when dismissed while loading', () => {
    const { badge, root } = attach(post('a', new DOMRect(0, 0, 400, 200)));
    buttonNamed(root, 'Cancel').click();
    expect(badge.removed).toBe(false);
    personClick(buttonNamed(root, 'Cancel'));
    expect(calls).toEqual({ cancel: 1, retry: 0, sidePanel: 0, remove: 1 });
    expect(badge.removed).toBe(true);
    expect(document.querySelector('dewee-ask-badge')).toBeNull();
  });

  it('shows the percentage, label and tone, and opens the per-condition breakdown', () => {
    const { root } = attach(post('a', new DOMRect(0, 0, 400, 200)));
    badges[0]!.verdict(verdict());
    expect(chip(root).textContent).toBe('72% Likely AI Slop');
    expect(chip(root).classList.contains('warning')).toBe(true);
    expect(chip(root).getAttribute('aria-expanded')).toBe('false');
    expect(card(root).hidden).toBe(true);

    chip(root).click();
    expect(card(root).hidden).toBe(true);
    personClick(chip(root));
    expect(card(root).hidden).toBe(false);
    expect(chip(root).getAttribute('aria-expanded')).toBe('true');
    expect(card(root).querySelector('h3')!.textContent).toBe('72% AI slop');
    expect(card(root).textContent).toContain(`Confidence: 83% · ${ids.length - 1} of ${ids.length} conditions answered`);

    const rows = [...card(root).querySelectorAll('li')];
    expect(rows).toHaveLength(ids.length);
    expect(rows[0]!.textContent).toContain('Opens with a generic, clichéd hook instead of a specific point.');
    expect(rows[0]!.querySelector('b')!.textContent).toBe('90%');
    expect((rows[0]!.querySelector('.meter i') as HTMLElement).style.width).toBe('90%');
    expect(rows[0]!.querySelector('b')!.classList.contains('warning')).toBe(true);
    expect(rows[2]!.querySelector('b')!.classList.contains('muted')).toBe(true);
    // A condition the model did not answer has no number and no bar.
    expect(rows.at(-1)!.querySelector('b')!.textContent).toBe('not answered');
    expect(rows.at(-1)!.querySelector('.meter')).toBeNull();

    personClick(chip(root));
    expect(card(root).hidden).toBe(true);
  });

  it('lists the conditions that matched most strongly first', () => {
    const { badge, root } = attach(post('a', new DOMRect(0, 0, 400, 200)));
    const rule = (id: string, probabilityPercent: number | null) => ({ id, text: id, weight: 'medium' as const, probabilityPercent, matched: (probabilityPercent ?? 0) >= 50 });
    badge.verdict(verdict({ breakdown: [rule('low', 10), rule('unanswered', null), rule('high', 95), rule('mid', 55)] }));
    expect([...card(root).querySelectorAll('li span')].map((el) => el.textContent)).toEqual(['high', 'mid', 'low', 'unanswered']);
  });

  it('keeps a matched condition above an unmatched one whatever their percentages', () => {
    const { badge, root } = attach(post('a', new DOMRect(0, 0, 400, 200)));
    const rule = (id: string, probabilityPercent: number | null, matched: boolean) => ({ id, text: id, weight: 'medium' as const, probabilityPercent, matched });
    badge.verdict(verdict({ breakdown: [rule('unmatched-80', 80, false), rule('unanswered', null, false), rule('matched-60', 60, true), rule('matched-90', 90, true)] }));
    expect([...card(root).querySelectorAll('li span')].map((el) => el.textContent)).toEqual(['matched-90', 'matched-60', 'unmatched-80', 'unanswered']);
  });

  it('continues in the side panel or runs again from the breakdown, and is removed on a press', () => {
    const { badge, root } = attach(post('a', new DOMRect(0, 0, 400, 200)));
    badge.verdict(verdict());
    personClick(chip(root));
    personClick(buttonNamed(root, 'Ask in the side panel'));
    personClick(buttonNamed(root, 'Run again'));
    expect(calls).toEqual({ cancel: 0, retry: 1, sidePanel: 1, remove: 0 });
    personClick(buttonNamed(root, 'Remove'));
    // Removing a finished badge cancels nothing.
    expect(calls).toEqual({ cancel: 0, retry: 1, sidePanel: 1, remove: 1 });
    expect(badge.removed).toBe(true);
  });

  it('shows no number when nothing was answered', () => {
    const { badge, root } = attach(post('a', new DOMRect(0, 0, 400, 200)));
    badge.verdict(verdict({ ratioPercent: null, verdict: null, answeredRules: 0, breakdown: [] }));
    expect(chip(root).textContent).toBe('No result');
    personClick(chip(root));
    expect(card(root).querySelector('h3')!.textContent).toBe('No result');
    expect(card(root).querySelector('.meter')).toBeNull();
  });

  it('explains a failure and offers to run again', () => {
    const { badge, root } = attach(post('a', new DOMRect(0, 0, 400, 200)));
    badge.fail('This action needs Quick Actions on your Dewee server, which is not available yet.');
    expect(chip(root).classList.contains('danger')).toBe(true);
    expect(card(root).hidden).toBe(false);
    expect(card(root).textContent).toContain('not available yet');
    personClick(buttonNamed(root, 'Run again'));
    expect(calls.retry).toBe(1);
  });

  it('shows verdict text from the server as text, never as markup', () => {
    const { badge, root } = attach(post('a', new DOMRect(0, 0, 400, 200)));
    const base = verdict();
    badge.verdict({ ...base, metricLabel: '<img src=x onerror=alert(1)>', verdict: { ...base.verdict!, label: '<script>alert(1)</script>' }, breakdown: [{ ...base.breakdown[0]!, text: '<b onclick="x()">rule</b>' }] });
    expect(root.querySelector('img, script, b[onclick]')).toBeNull();
    expect(chip(root).textContent).toBe('72% <script>alert(1)</script>');
    expect(card(root).querySelector('li span')!.textContent).toBe('<b onclick="x()">rule</b>');
  });

  it('keeps several badges apart, each pinned to the corner of its own post', () => {
    const first = attach(post('a', new DOMRect(100, 120, 500, 300)));
    const second = attach(post('b', new DOMRect(100, 460, 500, 300)));
    expect(document.querySelectorAll('dewee-ask-badge')).toHaveLength(2);
    first.badge.verdict(verdict({ ratioPercent: 12, verdict: { label: 'Clean / Human', icon: 'person', tone: 'success' } }));
    second.badge.verdict(verdict());
    expect(chip(first.root).textContent).toBe('12% Clean / Human');
    expect(chip(second.root).textContent).toBe('72% Likely AI Slop');
    const top = (root: ShadowRoot) => (root.querySelector('.ui') as HTMLElement).style.top;
    expect(top(first.root)).toBe('128px');
    expect(top(second.root)).toBe('468px');

    personClick(buttonNamed(first.root, 'Remove'));
    expect(document.querySelectorAll('dewee-ask-badge')).toHaveLength(1);
    expect(second.badge.removed).toBe(false);
  });

  it('follows its post when the page scrolls and hides once the post is out of view', async () => {
    let rect = new DOMRect(100, 120, 500, 300);
    const el = document.getElementById('a')!;
    el.getBoundingClientRect = () => rect;
    const { root } = attach(el);
    const box = root.querySelector('.ui') as HTMLElement;
    expect(box.style.top).toBe('128px');
    rect = new DOMRect(100, 40, 500, 300);
    window.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => expect(box.style.top).toBe('48px'));
    expect(box.style.visibility).toBe('visible');
    rect = new DOMRect(100, window.innerHeight + 50, 500, 300);
    window.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => expect(box.style.visibility).toBe('hidden'));
  });

  it('removes itself when its post leaves the page, without a scroll', () => {
    vi.useFakeTimers();
    const el = post('a', new DOMRect(0, 0, 400, 200));
    const { badge } = attach(el);
    const other = attach(post('b', new DOMRect(0, 300, 400, 200)));
    el.remove();
    vi.advanceTimersByTime(1100);
    expect(badge.removed).toBe(true);
    expect(calls.remove).toBe(1);
    expect(other.badge.removed).toBe(false);
    expect(document.querySelectorAll('dewee-ask-badge')).toHaveLength(1);
  });

  it('stops watching the page once the last badge is gone', () => {
    const removed = vi.spyOn(window, 'removeEventListener');
    const one = attach(post('a', new DOMRect(0, 0, 400, 200)));
    const two = attach(post('b', new DOMRect(0, 300, 400, 200)));
    one.badge.remove();
    expect(removed.mock.calls.filter(([type]) => type === 'scroll')).toHaveLength(0);
    two.badge.remove();
    expect(removed.mock.calls.map(([type]) => type)).toEqual(expect.arrayContaining(['scroll', 'resize']));
    removed.mockRestore();
  });

  it('pins to a spot on the page for a bare selection and scrolls with it', async () => {
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
    const { root } = attach({ top: 200, bottom: 220, left: 100, right: 400 });
    const box = root.querySelector('.ui') as HTMLElement;
    expect(box.style.top).toBe('208px');
    Object.defineProperty(window, 'scrollY', { value: 150, configurable: true });
    window.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => expect(box.style.top).toBe('58px'));
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
  });
});
