/**
 * Relay contract 2 against the real build, for both build profiles: snapshot modes, hints, inline
 * snapshots, refs on a page that keeps changing, and the fallback to contract 1. The Standard spec
 * and the Advanced spec (debugger on) run the same tests, so the two adapters are held to the
 * same outline.
 */
import type { Page, Worker } from '@playwright/test';
import { expect, test } from '../fixtures';
import { BrowserRelay, startPageServer } from './browser-relay';
import { connectedBrowser, refOf } from './connect-browser';

type Result = Record<string, unknown>;

const controlLines = (outline: string) =>
  outline
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^\[e\d+\] (?!nav|main|dialog|form|region|banner|contentinfo|aside|search)/.test(line));

export function relayContract2Suite(profile: 'standard' | 'advanced'): void {
  let relay: BrowserRelay;
  let site: Awaited<ReturnType<typeof startPageServer>>;
  let siteOrigin: string;
  let helpers: ReturnType<typeof connectedBrowser>;

  const start = async (relayContract: 1 | 2) => {
    relay = new BrowserRelay({ relayContract });
    await relay.start();
    site = await startPageServer();
    siteOrigin = `http://127.0.0.1:${site.port}`;
    helpers = connectedBrowser(relay, () => siteOrigin);
  };

  test.afterEach(async () => {
    await relay.stop();
    await site.stop();
  });

  /** Registers the browser and, on the Advanced build, turns the debugger on so the debugger adapter reads the page. */
  const connect = async (worker: Worker, openPanel: () => Promise<Page>) => {
    const panel = await helpers.connectBrowser(worker, openPanel);
    if (profile === 'advanced') {
      const enable = panel.getByRole('dialog', { name: 'Browser control' }).getByRole('checkbox', { name: /Let agents use Chrome’s debugger/ });
      await enable.click();
      await expect(enable).toBeChecked();
      await expect.poll(() => relay.capabilities.at(-1)).toEqual(['standard', 'advanced']);
    }
    return panel;
  };

  const ok = async (action: string, params: Record<string, unknown>): Promise<Result> => {
    const outcome = await helpers.run(action, params);
    expect(outcome, `${action} ${JSON.stringify(outcome.error ?? {})}`).toMatchObject({ ok: true });
    return outcome.result as Result;
  };
  const snapshot = async (params: Record<string, unknown> = {}) => (await ok('snapshot', { tab: 't1', mode: 'interactive', max_chars: 60_000, ...params })) as { text: string; generation: number; mode?: string; delta_fallback?: boolean };

  test('a contract 2 Gateway gets snapshot modes, hints and redaction', async ({ serviceWorker, openPanel }) => {
    await start(2);
    await connect(serviceWorker, openPanel);
    expect(relay.attaches.at(-1)).toMatchObject({ relay_contract: 2 });

    const opened = await ok('open', { url: `${siteOrigin}/app`, return_snapshot: 'interactive' });
    expect(opened).toMatchObject({ tab: 't1', url: `${siteOrigin}/app`, title: 'E2E App', snapshot_mode: 'interactive', generation: expect.any(Number), webmcp_available: expect.any(Boolean) });
    expect(opened.snapshot_text).toMatch(/\[e\d+\] main/);

    const full = await snapshot({ mode: 'full' });
    const interactive = await snapshot();
    expect(full.mode).toBe('full');
    expect(interactive.mode).toBe('interactive');
    // At least 70% shorter, with every control and the page structure kept.
    expect(interactive.text.length).toBeLessThanOrEqual(full.text.length * 0.3);
    expect(controlLines(interactive.text)).toEqual(controlLines(full.text));
    expect(controlLines(interactive.text).length).toBeGreaterThanOrEqual(12 + 4 + 5 + 1 + 8);
    expect(interactive.text).toMatch(/\[e\d+\] nav "Primary"\n\s+\[e\d+\] link "Section 0" href="\/section\/0\?utm=1"/);
    expect(interactive.text).toMatch(/heading "Release notes" level=1/);
    expect(interactive.text).toMatch(/\[e\d+\] form "Profile"/);
    expect(interactive.text).toMatch(/\[e\d+\] button "More options" collapsed/);
    expect(interactive.text).not.toContain('Paragraph 3.');
    expect(full.text).toContain('Paragraph 3.');
    // A dialog that is not open is not on the page.
    expect(interactive.text).not.toContain('Invoice options');

    // Look-alike and unnamed buttons are told apart.
    expect(interactive.text).toMatch(/\[e\d+\] button "Edit" hint="in:Invoice #1041"/);
    expect(interactive.text).toMatch(/\[e\d+\] button "Edit" hint="in:Invoice #1042"/);
    expect(interactive.text).toMatch(/\[e\d+\] button "" hint="icon:trash in:Invoice #1041"/);
    expect(interactive.text).toMatch(/\[e\d+\] button "" hint="icon:trash in:Invoice #1042"/);

    // A field named in Vietnamese as a password is redacted in every mode.
    expect(interactive.text).toMatch(/\[e\d+\] textbox "Mật khẩu" value=\[redacted\]/);
    for (const mode of ['full', 'read', 'outline', 'delta']) expect((await snapshot({ mode })).text).not.toContain('bi-mat-e2e');
    expect(interactive.text).not.toContain('bi-mat-e2e');

    const read = await snapshot({ mode: 'read' });
    expect(read.mode).toBe('read');
    expect(read.text.startsWith('# Release notes\n')).toBe(true);
    expect(read.text).toContain('## Known issues');
    expect(read.text).not.toContain('Section 0');
    expect(read.text).not.toContain('Copyright');
    const outline = await snapshot({ mode: 'outline' });
    expect(outline.text).toMatch(/heading "Release notes" level=1 ~\d{4} chars/);
    expect(outline.text.length).toBeLessThan(500);

    const form = refOf(interactive.text, 'Profile');
    const scoped = await snapshot({ scope: form });
    expect(scoped.text.split('\n')[0]).toBe(`[${form}] form "Profile"`);
    expect(scoped.text).toMatch(/\[e\d+\] textbox "Name" value="Ada"/);
    expect(scoped.text).not.toContain('Section 0');
    // A landmark names a scope; it takes no input.
    expect(await helpers.run('click', { tab: 't1', ref: form, generation: interactive.generation })).toMatchObject({ ok: false, error: { code: 'element_not_interactable' } });

    // The page is longer than the window: the footer is off screen, the navigation is not.
    const onScreen = await snapshot({ viewport_only: true });
    expect(onScreen.text).toContain('link "Section 0"');
    expect(onScreen.text).not.toContain('Legal 0');
  });

  test('actions bring back what changed, in the same result', async ({ serviceWorker, openPanel }) => {
    await start(2);
    await connect(serviceWorker, openPanel);
    await ok('open', { url: `${siteOrigin}/app` });
    const before = await snapshot();
    const { generation } = before;

    const menu = await ok('click', { tab: 't1', ref: refOf(before.text, 'More options'), generation, return_snapshot: 'delta' });
    expect(menu).toMatchObject({ tab: 't1', url: `${siteOrigin}/app`, generation, snapshot_mode: 'delta' });
    expect(menu.delta_fallback).toBeUndefined();
    const menuLines = String(menu.snapshot_text).split('\n');
    expect(menuLines).toEqual(expect.arrayContaining([expect.stringMatching(/^~ \[e\d+\] button "More options" expanded$/), expect.stringMatching(/^\+ \[e\d+\] menuitem "Export"$/)]));
    expect(menuLines.length).toBeLessThanOrEqual(3);

    const typed = await ok('type', { tab: 't1', ref: refOf(before.text, 'Name'), generation, text: 'Grace', return_snapshot: 'delta' });
    expect(typed).toMatchObject({ value: 'Grace', snapshot_mode: 'delta' });
    expect(String(typed.snapshot_text)).toMatch(/^~ \[e\d+\] textbox "Name" value="Grace"$/m);

    const dialog = await ok('click', { tab: 't1', ref: refOf(before.text, 'Open dialog'), generation, return_snapshot: 'delta' });
    expect(dialog.snapshot_mode).toBe('delta');
    expect(String(dialog.snapshot_text)).toContain('modal: opened "Invoice options"');
    expect(String(dialog.snapshot_text)).toMatch(/^\+ \[e\d+\] button "Archive"$/m);

    // A key press returns the page's address only together with a snapshot.
    expect(await ok('press', { tab: 't1', key: 'Tab' })).toEqual({ tab: 't1' });
    const pressed = await ok('press', { tab: 't1', key: 'Tab', return_snapshot: 'interactive' });
    expect(pressed).toMatchObject({ tab: 't1', url: `${siteOrigin}/app`, snapshot_mode: 'interactive' });
    expect(String(pressed.snapshot_text)).toMatch(/\[e\d+\] dialog "Invoice options" modal/);

    // Another page has nothing to compare with: the whole outline comes back, and says so.
    const moved = await ok('navigate', { tab: 't1', url: `${siteOrigin}/account`, return_snapshot: 'delta' });
    expect(moved).toMatchObject({ url: `${siteOrigin}/account`, title: 'E2E Shop', snapshot_mode: 'interactive', delta_fallback: true });
    expect(String(moved.snapshot_text)).toMatch(/\[e\d+\] textbox "Email"/);
    expect(String(moved.snapshot_text)).not.toContain('hunter2-e2e-secret');
    expect(moved.generation).not.toBe(generation);
  });

  test('a ref still works after hundreds of changes elsewhere on the page', async ({ serviceWorker, openPanel }) => {
    await start(2);
    await connect(serviceWorker, openPanel);
    await ok('open', { url: `${siteOrigin}/app` });
    const before = await snapshot();
    await ok('click', { tab: 't1', ref: refOf(before.text, 'Start feed'), generation: before.generation });
    await ok('wait', { tab: 't1', text: 'Feed 400' });
    // The same ref, from the snapshot taken before 400 rows came and went.
    const clicked = await ok('click', { tab: 't1', ref: refOf(before.text, 'More options'), generation: before.generation, return_snapshot: 'delta' });
    expect(clicked.generation).toBe(before.generation);
    expect(String(clicked.snapshot_text)).toMatch(/^~ \[e\d+\] button "More options" expanded$/m);
  });

  test('nothing of a page outside the grant comes back with an action', async ({ serviceWorker, openPanel }) => {
    await start(2);
    await connect(serviceWorker, openPanel);
    await ok('open', { url: `${siteOrigin}/app` });
    const before = await snapshot();
    const left = await helpers.run('click', { tab: 't1', ref: refOf(before.text, 'Partner site'), generation: before.generation, return_snapshot: 'interactive' });
    expect(left.ok).toBe(false);
    expect(JSON.stringify(left)).not.toContain('Foreign');
    expect(JSON.stringify(left)).not.toContain('snapshot_text');
  });

  test('a contract 1 Gateway is served exactly as before', async ({ serviceWorker, openPanel }) => {
    await start(1);
    await connect(serviceWorker, openPanel);
    // The Gateway refused the new field once; the attach that went through does not carry it.
    expect(relay.attaches.some((params) => 'relay_contract' in params)).toBe(true);
    expect(relay.attaches.at(-1)).not.toHaveProperty('relay_contract');
    expect(relay.attaches.at(-1)).toMatchObject({ shared_tab_contract: 1, webmcp_contract: 1 });

    expect(await ok('open', { url: `${siteOrigin}/app` })).toEqual({ tab: 't1', url: `${siteOrigin}/app`, title: 'E2E App' });
    const v1 = await ok('snapshot', { tab: 't1', max_chars: 60_000 });
    expect(Object.keys(v1).sort()).toEqual(['generation', 'tab', 'text', 'title', 'url']);
    expect(String(v1.text)).toContain('Paragraph 3.');
    expect(String(v1.text)).not.toContain('hint=');
    expect(String(v1.text)).not.toContain('bi-mat-e2e');
    expect(await ok('click', { tab: 't1', ref: refOf(String(v1.text), 'More options'), generation: v1.generation as number })).toEqual({ tab: 't1', url: `${siteOrigin}/app`, title: 'E2E App' });

    // Contract 2 parameters are refused, not half-served.
    expect(await helpers.run('snapshot', { tab: 't1', mode: 'interactive' })).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
    expect(await helpers.run('press', { tab: 't1', key: 'Tab', return_snapshot: 'delta' })).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
  });
}
