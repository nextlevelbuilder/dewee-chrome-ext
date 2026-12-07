import { showToast, UNDO_TOAST_MS } from '@/ask/ask-toast';
import { buttonNamed, byPerson, personClick, trackShadowRoots } from './ask-test-helpers';

describe('toast', () => {
  let shadows: ReturnType<typeof trackShadowRoots>;
  beforeEach(() => {
    vi.useFakeTimers();
    shadows = trackShadowRoots();
  });
  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    shadows.restore();
  });

  it('shows a notice as text in a closed shadow root and goes away by itself', () => {
    showToast(document, '<b>Saved</b> to memory.');
    const root = shadows.root('dewee-ask-toast');
    expect(shadows.modes).toEqual(['closed']);
    expect(root.querySelector('b')).toBeNull();
    expect(root.querySelector('[role="status"]')!.textContent).toBe('<b>Saved</b> to memory.');
    vi.advanceTimersByTime(4100);
    expect(document.querySelector('dewee-ask-toast')).toBeNull();
  });

  it('keeps Undo on offer for eight seconds and runs it once, on a real press', () => {
    const undo = vi.fn();
    showToast(document, 'Text replaced.', { action: { label: 'Undo', run: undo }, byPerson });
    const root = shadows.root('dewee-ask-toast');
    vi.advanceTimersByTime(UNDO_TOAST_MS - 100);
    expect(document.querySelector('dewee-ask-toast')).not.toBeNull();
    buttonNamed(root, 'Undo').click();
    expect(undo).not.toHaveBeenCalled();
    personClick(buttonNamed(root, 'Undo'));
    personClick(buttonNamed(root, 'Undo'));
    expect(undo).toHaveBeenCalledTimes(1);
    expect(document.querySelector('dewee-ask-toast')).toBeNull();
  });

  it('drops the Undo offer when the time is up', () => {
    showToast(document, 'Text replaced.', { action: { label: 'Undo', run: vi.fn() }, byPerson });
    vi.advanceTimersByTime(UNDO_TOAST_MS + 1);
    expect(document.querySelector('dewee-ask-toast')).toBeNull();
  });

  it('shows one at a time and can be removed early', () => {
    showToast(document, 'First');
    const dismiss = showToast(document, 'Second');
    expect(document.querySelectorAll('dewee-ask-toast')).toHaveLength(1);
    expect(shadows.root('dewee-ask-toast').querySelector('[role="status"]')!.textContent).toBe('Second');
    dismiss();
    dismiss();
    expect(document.querySelector('dewee-ask-toast')).toBeNull();
  });
});
