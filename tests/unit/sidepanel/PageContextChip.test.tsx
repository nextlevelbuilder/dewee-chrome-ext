import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PageContextEnvelope } from '@/protocol/page-context';
import { PageContextChip } from '@/sidepanel/components/PageContextChip';
import type { PageContextControls, PageContextView } from '@/sidepanel/use-page-context';

const envelope: PageContextEnvelope = {
  version: 1,
  url: 'https://shop.example/products/blue-mug',
  title: 'Blue mug',
  description: 'Hand-made ceramic mug',
  selection: 'Ships in 3–5 days',
  content: { format: 'markdown', text: '# Blue mug\n\n<img src=x onerror="window.pwned = true"> **Price**: 12 USD', truncated: true },
};

function controls(view: PageContextView, overrides: Partial<PageContextControls> = {}): PageContextControls {
  return {
    view,
    take: vi.fn(),
    refresh: vi.fn(),
    arm: vi.fn(),
    choosePage: vi.fn(),
    setAttached: vi.fn(),
    allowSite: vi.fn(async () => true),
    forgetSite: vi.fn(),
    mayReattach: vi.fn(() => false),
    ...overrides,
  };
}

const readyView = (patch: Partial<Extract<PageContextView, { kind: 'ready' }>> = {}): PageContextView => ({
  kind: 'ready',
  host: 'shop.example',
  envelope,
  attached: true,
  siteAllowed: false,
  canAllowSite: true,
  ...patch,
});

const chip = () => screen.getByTestId('page-context');

describe('PageContextChip while the feature is off', () => {
  it('explains what would be read before anything is turned on, and turns on only on a click', () => {
    const onTurnOn = vi.fn();
    const c = controls({ kind: 'off' });
    render(<PageContextChip controls={c} onTurnOn={onTurnOn} />);
    expect(chip().dataset.state).toBe('off');
    expect(screen.queryByRole('button', { name: 'Turn on' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Attach the page you are viewing' }));
    expect(chip().textContent).toContain('Nothing is read from form fields, passwords or other tabs');
    expect(onTurnOn).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(c.arm).toHaveBeenCalledTimes(1);
    expect(onTurnOn).toHaveBeenCalledTimes(1);
  });
});

describe('PageContextChip states', () => {
  it.each([
    [{ kind: 'unsupported' } as PageContextView, 'does not accept page content yet'],
    [{ kind: 'checking' } as PageContextView, 'Reading this page'],
    [{ kind: 'blocked' } as PageContextView, 'never attached'],
    [{ kind: 'empty', host: 'shop.example' } as PageContextView, 'No readable text'],
    [{ kind: 'unreadable', host: 'shop.example' } as PageContextView, 'not a web document'],
  ])('says why nothing is attached: %j', (view, text) => {
    render(<PageContextChip controls={controls(view)} onTurnOn={vi.fn()} />);
    expect(chip().dataset.state).toBe(view.kind);
    expect(chip().getAttribute('role')).toBe('status');
    expect(chip().textContent).toContain(text);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each([{ kind: 'no_access' } as PageContextView, { kind: 'failed', host: 'shop.example' } as PageContextView])('offers to check again: %j', (view) => {
    const c = controls(view);
    render(<PageContextChip controls={c} onTurnOn={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(c.refresh).toHaveBeenCalledTimes(1);
  });

  it('asks before reading a page the person has not chosen', async () => {
    const c = controls({ kind: 'ask', host: 'docs.example', canAllowSite: true });
    render(<PageContextChip controls={c} onTurnOn={vi.fn()} />);
    expect(chip().textContent).toContain('Page not attached: docs.example');
    fireEvent.click(screen.getByRole('button', { name: 'Use this page' }));
    expect(c.choosePage).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Always on docs.example' }));
    await waitFor(() => expect(c.allowSite).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not offer "always" where Chrome cannot grant it', () => {
    render(<PageContextChip controls={controls({ kind: 'ask', host: 'intranet.example', canAllowSite: false })} onTurnOn={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /Always on/ })).toBeNull();
  });

  it('says so when Chrome did not grant the site', async () => {
    const c = controls({ kind: 'ask', host: 'docs.example', canAllowSite: true }, { allowSite: vi.fn(async () => false) });
    render(<PageContextChip controls={c} onTurnOn={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Always on docs.example' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Chrome did not grant access');
  });
});

describe('PageContextChip with a page attached', () => {
  it('names the page and says it was cut to fit', () => {
    render(<PageContextChip controls={controls(readyView())} onTurnOn={vi.fn()} />);
    expect(chip().dataset.state).toBe('ready');
    expect(chip().textContent).toContain('Page: Blue mug · shop.example');
    expect(chip().textContent).toContain('cut to fit');
    expect(screen.queryByText(/Price/)).toBeNull();
  });

  it('shows exactly what would be sent, as plain text and never as markup', () => {
    const { container } = render(<PageContextChip controls={controls(readyView())} onTurnOn={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    const preview = container.querySelector('#page-context-preview')!;
    for (const part of [envelope.url, 'Blue mug', 'Hand-made ceramic mug', 'Ships in 3–5 days', envelope.content!.text!, 'untrusted page content']) {
      expect(preview.textContent).toContain(part);
    }
    expect(preview.querySelector('img')).toBeNull();
    expect(preview.querySelector('strong, b, h1, a')).toBeNull();
    expect((globalThis as { pwned?: boolean }).pwned).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(container.querySelector('#page-context-preview')).toBeNull();
  });

  it('removes the page from the next message and puts it back', () => {
    const c = controls(readyView());
    const view = render(<PageContextChip controls={c} onTurnOn={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(c.setAttached).toHaveBeenCalledWith(false);

    const detached = controls(readyView({ attached: false }));
    view.rerender(<PageContextChip controls={detached} onTurnOn={vi.fn()} />);
    expect(chip().dataset.state).toBe('detached');
    expect(chip().textContent).toContain('Page not attached to this message');
    expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Attach' }));
    expect(detached.setAttached).toHaveBeenCalledWith(true);
  });

  it('offers to always attach on this site, or to stop, from the preview', async () => {
    const c = controls(readyView());
    const view = render(<PageContextChip controls={c} onTurnOn={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    fireEvent.click(screen.getByRole('button', { name: 'Always on shop.example' }));
    await waitFor(() => expect(c.allowSite).toHaveBeenCalledTimes(1));

    const allowed = controls(readyView({ siteAllowed: true }));
    view.rerender(<PageContextChip controls={allowed} onTurnOn={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Stop always attaching shop.example' }));
    expect(allowed.forgetSite).toHaveBeenCalledTimes(1);
  });

  it('falls back to the host when the page has no title', () => {
    const { title: _title, ...untitled } = envelope;
    render(<PageContextChip controls={controls(readyView({ envelope: untitled }))} onTurnOn={vi.fn()} />);
    expect(chip().textContent).toContain('Page: shop.example · shop.example');
  });
});
