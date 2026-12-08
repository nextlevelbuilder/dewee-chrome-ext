import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { DeweeApiError } from '@/api/errors';
import type { PanelState } from '@/browser/panel-state';
import { panelStateSchema } from '@/browser/panel-state';
import type { RecipeDraft, RecordedStep } from '@/protocol/browser-recipes';
import { ApprovalCards } from '@/sidepanel/browser/BrowserActivity';
import { Composer } from '@/sidepanel/components/Composer';
import { RecorderBar } from '@/sidepanel/recipes/RecorderBar';
import type { RecorderApi, RecorderPort } from '@/sidepanel/recipes/recorder-session';
import { shortcutsFor } from '@/sidepanel/recipes/use-recipes';
import { useRecorder, type RecorderControls, type RecorderGate } from '@/sidepanel/recipes/use-recorder';

const ORIGIN = 'https://shop.example.test';
const STEPS: RecordedStep[] = [
  { action: 'click', locator: { role: 'link', name: 'Invoices', exact: true } },
  { action: 'select', locator: { role: 'combobox', name: 'Month', exact: true }, param: 'month' },
  { action: 'type', locator: { role: 'searchbox', name: 'Search invoices', exact: true }, param: 'query', submit: true },
];

function controls(patch: Partial<RecorderControls> = {}): RecorderControls {
  return { phase: 'idle', origin: null, steps: [], skipped: 0, notice: null, available: ORIGIN, start: vi.fn(async () => undefined), stop: vi.fn(), remove: vi.fn(), rename: vi.fn(), discard: vi.fn(), ...patch };
}
const bar = () => screen.getByTestId('recorder');

describe('RecorderBar', () => {
  it('offers to record the site in front, and starts only on a click', () => {
    const recorder = controls();
    render(<RecorderBar recorder={recorder} onSave={vi.fn()} />);
    expect(bar().dataset.state).toBe('idle');
    expect(recorder.start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Record a workflow on shop.example.test' }));
    expect(recorder.start).toHaveBeenCalledTimes(1);
  });

  it('has nothing to record without a website tab, and says why a recording did not start', () => {
    const { rerender } = render(<RecorderBar recorder={controls({ available: null })} onSave={vi.fn()} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(bar().textContent).toContain('click the Dewee toolbar button');
    rerender(<RecorderBar recorder={controls({ notice: 'denied' })} onSave={vi.fn()} />);
    expect(screen.getByRole('status').textContent).toBe('Chrome did not grant access to this site, so nothing was recorded.');
  });

  it('shows that it is recording, what it never reads, and one Stop', () => {
    const recorder = controls({ phase: 'recording', origin: ORIGIN, steps: STEPS.slice(0, 2), skipped: 1 });
    render(<RecorderBar recorder={recorder} onSave={vi.fn()} />);
    expect(bar().dataset.state).toBe('recording');
    expect(screen.getByRole('status').textContent).toBe('Recording on shop.example.test: 2 steps');
    expect(bar().textContent).toContain('What you type or choose is never read');
    expect(bar().textContent).toContain('Left out: 1');
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(recorder.stop).toHaveBeenCalledTimes(1);
  });

  it('lists every step as text for review, lets the person delete steps and name parameters, and saves nothing by itself', () => {
    const recorder = controls({ phase: 'review', origin: ORIGIN, steps: STEPS });
    const onSave = vi.fn(async () => undefined);
    render(<RecorderBar recorder={recorder} onSave={onSave} />);
    const items = screen.getAllByTestId('recorder-step');
    expect(items.map((item) => item.querySelector('span')?.textContent)).toEqual(['Click link “Invoices”', 'Choose in combobox “Month”', 'Fill in searchbox “Search invoices” and press Enter, with']);
    expect((within(items[1] as HTMLElement).getByRole('textbox') as HTMLInputElement).value).toBe('month');
    fireEvent.change(within(items[2] as HTMLElement).getByRole('textbox'), { target: { value: 'search_text' } });
    expect(recorder.rename).toHaveBeenCalledWith(2, 'search_text');
    fireEvent.click(screen.getByRole('button', { name: 'Remove step 1' }));
    expect(recorder.remove).toHaveBeenCalledWith(0);
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(recorder.discard).toHaveBeenCalledTimes(1);
  });

  it('asks for a name and a shortcut before it sends the draft, then forgets the recording', async () => {
    const recorder = controls({ phase: 'review', origin: ORIGIN, steps: STEPS });
    const saved: RecipeDraft[] = [];
    render(<RecorderBar recorder={recorder} onSave={async (draft) => void saved.push(draft)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(screen.getByRole('alert').textContent).toBe('Give the workflow a name.');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Export invoices' } });
    fireEvent.change(screen.getByLabelText('Shortcut'), { target: { value: 'Export Invoices' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(screen.getByRole('alert').textContent).toContain('lowercase letters, digits and hyphens');
    expect(saved).toEqual([]);

    fireEvent.change(screen.getByLabelText('Shortcut'), { target: { value: 'export-invoices' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(recorder.discard).toHaveBeenCalledTimes(1));
    expect(saved).toEqual([{ recipe_contract: 1, name: 'Export invoices', shortcut: 'export-invoices', origin: ORIGIN, steps: STEPS }]);
  });

  it('keeps the recording when the server refuses the draft', async () => {
    const recorder = controls({ phase: 'review', origin: ORIGIN, steps: STEPS });
    render(<RecorderBar recorder={recorder} onSave={() => Promise.reject(new DeweeApiError(403, 'forbidden', 'no'))} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Export invoices' } });
    fireEvent.change(screen.getByLabelText('Shortcut'), { target: { value: 'export' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(recorder.discard).not.toHaveBeenCalled();
    expect(screen.getAllByTestId('recorder-step')).toHaveLength(3);
  });
});

class FakePort implements RecorderPort {
  private listeners: Array<(message: unknown) => void> = [];
  disconnected = false;
  postMessage = vi.fn();
  disconnect = () => void (this.disconnected = true);
  onMessage = { addListener: (listener: (message: unknown) => void) => void this.listeners.push(listener) };
  onDisconnect = { addListener: () => undefined };
  receive(message: unknown) {
    for (const listener of this.listeners) listener(message);
  }
}

describe('useRecorder', () => {
  const tab = { id: 7, url: `${ORIGIN}/cart` };
  const ON: RecorderGate = { enabled: true, scope: 'ws_1' };
  const CLICK = { type: 'step', step: { action: 'click', locator: { role: 'link', name: 'Invoices', exact: true } } };
  function api() {
    const port = new FakePort();
    const inject = vi.fn(async () => undefined);
    const recorderApi: RecorderApi = { lock: async () => true, inject, connect: () => port, tabUrl: async () => tab.url, onTabUpdated: () => () => undefined, onTabRemoved: () => () => undefined };
    return { port, inject, recorderApi };
  }
  const allow = (granted: boolean) => {
    const request = vi.fn(async () => granted);
    fakeBrowser.permissions.request = request as unknown as typeof fakeBrowser.permissions.request;
    return request;
  };

  it('asks Chrome for that one site first, and listens to nothing when it is refused', async () => {
    const { inject, recorderApi } = api();
    const request = allow(false);
    const { result } = renderHook(() => useRecorder(tab, ON, recorderApi));
    await act(() => result.current.start());
    expect(request).toHaveBeenCalledWith({ origins: ['https://shop.example.test/*'] });
    expect(inject).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({ phase: 'idle', notice: 'denied', steps: [] });
  });

  it('collects the steps in memory, goes to review on Stop, and forgets everything on Discard', async () => {
    const { port, recorderApi } = api();
    allow(true);
    const setItem = vi.spyOn(fakeBrowser.storage.local, 'set');
    const { result } = renderHook(() => useRecorder(tab, ON, recorderApi));
    await act(() => result.current.start());
    expect(result.current).toMatchObject({ phase: 'recording', origin: ORIGIN });
    act(() => {
      port.receive({ type: 'step', step: { action: 'click', locator: { role: 'link', name: 'Invoices', exact: true } } });
      port.receive({ type: 'step', step: { action: 'type', locator: { role: 'searchbox', name: 'Search', exact: true }, field: 'q', submit: true } });
      port.receive({ type: 'skipped', reason: 'sensitive' });
    });
    expect(result.current.steps).toEqual([
      { action: 'click', locator: { role: 'link', name: 'Invoices', exact: true } },
      { action: 'type', locator: { role: 'searchbox', name: 'Search', exact: true }, param: 'q', submit: true },
    ]);
    expect(result.current.skipped).toBe(1);

    act(() => result.current.stop());
    expect(result.current.phase).toBe('review');
    expect(port.disconnected).toBe(true);
    act(() => result.current.rename(1, 'query'));
    act(() => result.current.remove(0));
    expect(result.current.steps).toEqual([{ action: 'type', locator: { role: 'searchbox', name: 'Search', exact: true }, param: 'query', submit: true }]);

    act(() => result.current.discard());
    expect(result.current).toMatchObject({ phase: 'idle', steps: [], origin: null });
    expect(setItem).not.toHaveBeenCalled();
  });

  it('stops listening when the panel goes away', async () => {
    const { port, recorderApi } = api();
    allow(true);
    const { result, unmount } = renderHook(() => useRecorder(tab, ON, recorderApi));
    await act(() => result.current.start());
    unmount();
    expect(port.disconnected).toBe(true);
  });

  it.each([
    ['the recorder is turned off or hidden', { enabled: false, scope: 'ws_1' }],
    ['another workspace is chosen', { enabled: true, scope: 'ws_2' }],
    ['the workspace is gone', { enabled: true, scope: undefined }],
  ] satisfies Array<[string, RecorderGate]>)('ends a running recording and drops its steps when %s', async (_why, next) => {
    const { port, recorderApi } = api();
    allow(true);
    const { result, rerender } = renderHook((gate: RecorderGate) => useRecorder(tab, gate, recorderApi), { initialProps: ON });
    await act(() => result.current.start());
    act(() => port.receive(CLICK));
    expect(result.current).toMatchObject({ phase: 'recording', steps: [CLICK.step] });

    rerender(next);
    expect(port.disconnected).toBe(true);
    // Nothing is left to review, so nothing recorded before the change can be saved after it.
    expect(result.current).toMatchObject({ phase: 'idle', origin: null, steps: [], skipped: 0, notice: null });
    act(() => port.receive(CLICK));
    expect(result.current.steps).toEqual([]);
  });

  it.each([
    ['the recorder is turned off or hidden', { enabled: false, scope: 'ws_1' }],
    ['another workspace is chosen', { enabled: true, scope: 'ws_2' }],
  ] satisfies Array<[string, RecorderGate]>)('forgets steps waiting for review when %s', async (_why, next) => {
    const { port, recorderApi } = api();
    allow(true);
    const { result, rerender } = renderHook((gate: RecorderGate) => useRecorder(tab, gate, recorderApi), { initialProps: ON });
    await act(() => result.current.start());
    act(() => port.receive(CLICK));
    act(() => result.current.stop());
    expect(result.current).toMatchObject({ phase: 'review', steps: [CLICK.step] });

    rerender(next);
    expect(result.current).toMatchObject({ phase: 'idle', origin: null, steps: [] });
  });

  it('asks for nothing and listens to nothing while it is turned off', async () => {
    const { inject, recorderApi } = api();
    const request = allow(true);
    const { result } = renderHook(() => useRecorder(tab, { enabled: false, scope: 'ws_1' }, recorderApi));
    await act(() => result.current.start());
    expect(request).not.toHaveBeenCalled();
    expect(inject).not.toHaveBeenCalled();
    expect(result.current.phase).toBe('idle');
  });

  it('keeps a recording started by the render that turned it on, before that render ran its effects', async () => {
    const { port, recorderApi } = api();
    allow(true);
    let starting: Promise<void> = Promise.resolve();
    // A layout effect runs after the commit and before the passive effects, the window a press
    // lands in when it comes as soon as the Record button exists.
    const { result, rerender } = renderHook(
      (gate: RecorderGate) => {
        const controls = useRecorder(tab, gate, recorderApi);
        const { start } = controls;
        useLayoutEffect(() => {
          if (gate.enabled) starting = start();
        }, [gate.enabled, start]);
        return controls;
      },
      { initialProps: { enabled: false, scope: 'ws_1' } as RecorderGate },
    );
    await act(async () => {
      rerender(ON);
      await starting;
    });
    expect(result.current).toMatchObject({ phase: 'recording', origin: ORIGIN });
    act(() => port.receive(CLICK));
    expect(result.current.steps).toEqual([CLICK.step]);
    expect(port.disconnected).toBe(false);
  });

  it.each([
    ['the recorder is turned off', { enabled: false, scope: 'ws_1' }],
    ['another workspace is chosen', { enabled: true, scope: 'ws_2' }],
  ] satisfies Array<[string, RecorderGate]>)('opens nothing when %s while Chrome is still asking for the site', async (_why, next) => {
    const { inject, recorderApi } = api();
    let answer: (granted: boolean) => void = () => undefined;
    fakeBrowser.permissions.request = vi.fn(() => new Promise<boolean>((resolve) => void (answer = resolve))) as unknown as typeof fakeBrowser.permissions.request;
    const { result, rerender } = renderHook((gate: RecorderGate) => useRecorder(tab, gate, recorderApi), { initialProps: ON });
    let starting: Promise<void> = Promise.resolve();
    act(() => void (starting = result.current.start()));
    rerender(next);
    await act(async () => {
      answer(true);
      await starting;
    });
    expect(inject).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({ phase: 'idle', steps: [], notice: null });
  });

  it('offers nothing on a page that is not a website', () => {
    const { recorderApi } = api();
    expect(renderHook(() => useRecorder({ id: 7, url: 'chrome://extensions' }, ON, recorderApi)).result.current.available).toBeNull();
    expect(renderHook(() => useRecorder({ id: 7 }, ON, recorderApi)).result.current.available).toBeNull();
    expect(renderHook(() => useRecorder(null, ON, recorderApi)).result.current.available).toBeNull();
  });
});

describe('Recipe Receipt card', () => {
  const approval: PanelState['approvals'][number] = {
    id: 'a1',
    agentName: 'Researcher',
    channel: '',
    action: 'recipe_run',
    domain: 'shop.example.test',
    target: 'Export invoices',
    submit: true,
    recipe: {
      name: 'Export invoices',
      origin: ORIGIN,
      steps: [
        { action: 'navigate' },
        { action: 'type', role: 'searchbox', name: 'Search <b>invoices</b>', param: 'query', preview: 'acme', submit: true },
        { action: 'click', role: 'button', name: 'Filter' },
        { action: 'press', key: 'Enter' },
        { action: 'wait' },
        { action: 'extract', role: 'link', name: 'Download' },
      ],
    },
  };

  it('lists every step of the recipe as plain text before anything is allowed', () => {
    const call = vi.fn(async () => ({ ok: true }) as never);
    render(<ApprovalCards approvals={[approval]} call={call} />);
    expect(screen.getByTestId('browser-approval').textContent).toContain('Researcher wants to run the recipe “Export invoices” on shop.example.test.');
    const receipt = screen.getByTestId('recipe-receipt');
    expect([...receipt.querySelectorAll('li')].map((item) => item.textContent)).toEqual([
      'Open another page of this site',
      'Type query into searchbox “Search <b>invoices</b>” and press Enter (starts with: acme)',
      'Click button “Filter”',
      'Press Enter',
      'Wait for the page',
      'Read link “Download”',
    ]);
    // Names are text, never markup.
    expect(receipt.querySelector('b')).toBeNull();
    expect(call).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(call).toHaveBeenCalledWith({ type: 'browser.approval', id: 'a1', approve: false });
  });

  it('is carried in the panel state within its limits, and an unnamed recipe is still described', () => {
    const parsed = panelStateSchema.shape.approvals.safeParse([approval]);
    expect(parsed.success).toBe(true);
    expect(panelStateSchema.shape.approvals.safeParse([{ ...approval, recipe: { ...approval.recipe, steps: Array.from({ length: 31 }, () => ({ action: 'wait' })) } }]).success).toBe(false);
    expect(panelStateSchema.shape.approvals.safeParse([{ ...approval, recipe: { ...approval.recipe, steps: [{ action: 'evaluate' }] } }]).success).toBe(false);
    render(<ApprovalCards approvals={[{ ...approval, target: '' }]} call={vi.fn()} />);
    expect(screen.getByTestId('browser-approval').textContent).toContain('wants to run the recipe “without a name”');
  });
});

describe('Composer shortcuts', () => {
  const shortcuts = [
    { shortcut: 'export-invoices', name: 'Export invoices' },
    { shortcut: 'new-ticket', name: 'New ticket' },
  ];
  const props = { agentName: 'Super Agent', busy: false, onStop: vi.fn() };

  it('lists the recipes of the site only while the message is a lone slash word, filtered as typed', () => {
    render(<Composer {...props} onSend={vi.fn()} shortcuts={shortcuts} />);
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(screen.queryByTestId('recipe-shortcuts')).toBeNull();
    fireEvent.change(input, { target: { value: '/' } });
    expect(within(screen.getByTestId('recipe-shortcuts')).getAllByRole('button')).toHaveLength(2);
    fireEvent.change(input, { target: { value: '/ex' } });
    expect(within(screen.getByTestId('recipe-shortcuts')).getAllByRole('button').map((button) => button.textContent)).toEqual(['/export-invoicesExport invoices']);
    fireEvent.change(input, { target: { value: '/ex and more' } });
    expect(screen.queryByTestId('recipe-shortcuts')).toBeNull();
    fireEvent.change(input, { target: { value: 'see /ex' } });
    expect(screen.queryByTestId('recipe-shortcuts')).toBeNull();
  });

  it('writes the chosen shortcut into the box and sends nothing', () => {
    const onSend = vi.fn();
    render(<Composer {...props} onSend={onSend} shortcuts={shortcuts} />);
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '/n' } });
    fireEvent.click(within(screen.getByTestId('recipe-shortcuts')).getByRole('button'));
    expect(input.value).toBe('/new-ticket ');
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByTestId('recipe-shortcuts')).toBeNull();
  });

  it('offers nothing without recipes, and only the recipes of the site in front', () => {
    render(<Composer {...props} onSend={vi.fn()} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '/' } });
    expect(screen.queryByTestId('recipe-shortcuts')).toBeNull();

    const recipes = [
      { id: 'a', name: 'Export invoices', shortcut: 'export-invoices', origin: ORIGIN, status: 'verified' },
      { id: 'b', name: 'New ticket', shortcut: 'new-ticket', origin: 'https://help.example.test', status: 'draft' },
    ];
    expect(shortcutsFor(recipes, ORIGIN)).toEqual([{ shortcut: 'export-invoices', name: 'Export invoices' }]);
    expect(shortcutsFor(recipes, null)).toEqual([]);
    expect(shortcutsFor(recipes, 'https://other.example.test')).toEqual([]);
  });
});
