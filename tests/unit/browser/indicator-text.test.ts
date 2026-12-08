import { actionTarget, actionText, buildView, stoppedText, type IndicatorPrefs } from '@/browser/indicator/indicator-text';
import { actionParamsSchemas } from '@/browser/protocol';

const prefs: IndicatorPrefs = { mode: 'watch', cursor: true, highlightMs: 600, theme: 'system' };

describe('indicator copy', () => {
  it('names every action an agent can run, in both languages', () => {
    for (const action of Object.keys(actionParamsSchemas)) {
      if (action === 'close') continue;
      expect(actionText(action, undefined, false), action).toBeTruthy();
      expect(actionText(action, undefined, true), action).toBeTruthy();
    }
    expect(actionText('close', undefined, false)).toBeUndefined();
    expect(actionText('something_new', 'x', false)).toBeUndefined();
  });

  it('puts a target only on click, type and select', () => {
    expect(actionText('click', 'Send', false)).toBe('Clicking “Send”');
    expect(actionText('select', 'Country', false)).toBe('Choosing in “Country”');
    expect(actionText('hover', 'Help', false)).toBe('Pointing at an element');
    expect(actionText('type', 'Email', true)).toBe('Đang nhập vào “Email”');
    expect(actionText('scroll', 'Send', false)).toBe('Scrolling the page');
    expect(actionText('press', 'Send', true)).toBe('Đang nhấn phím');
  });

  it('never names a sensitive field, an unnamed element or a non-control, and clips a long name', () => {
    expect(actionTarget({ role: 'button', name: '  Send \n now ', sensitive: false })).toBe('Send now');
    expect(actionTarget({ role: 'textbox', name: 'Card number', sensitive: true })).toBeUndefined();
    expect(actionTarget({ role: 'button', name: '', sensitive: false })).toBeUndefined();
    expect(actionTarget({ role: 'generic', name: 'A paragraph of the page', sensitive: false })).toBeUndefined();
    expect(actionTarget({ role: '', name: 'x', sensitive: false })).toBeUndefined();
    const long = actionTarget({ role: 'link', name: '😀'.repeat(80), sensitive: false }) as string;
    expect(Array.from(long)).toHaveLength(40);
    expect(long.endsWith('…')).toBe(true);
  });

  it('builds the three states the person can tell apart', () => {
    const active = buildView({ agentName: 'Researcher', control: 'active', takeover: false, action: { name: 'type', target: 'Email' }, prefs, vi: false });
    expect(active).toEqual({ state: 'active', mode: 'watch', theme: 'system', title: 'Dewee · AI is controlling this tab', agent: 'Researcher', status: 'Active', action: 'Typing into “Email”', pause: 'Pause', stop: 'Stop', cursor: true, cursorLabel: 'AI' });
    const paused = buildView({ agentName: 'Researcher', control: 'paused', takeover: false, action: { name: 'type', target: 'Email' }, prefs, vi: false });
    expect(paused).toEqual({ state: 'paused', mode: 'watch', theme: 'system', title: 'Dewee · AI is controlling this tab', agent: 'Researcher', status: 'Paused', hint: 'Resume in the Dewee side panel', stop: 'Stop', cursor: false, cursorLabel: 'AI' });
    const takeover = buildView({ agentName: '', control: 'paused', takeover: true, prefs, vi: true });
    expect(takeover).toMatchObject({ state: 'takeover', agent: 'Một agent', status: 'Bạn đã tiếp quản', hint: 'AI đã tạm dừng. Tiếp tục trong side panel Dewee', stop: 'Dừng' });
    // "Took over" only describes a pause.
    expect(buildView({ agentName: 'A', control: 'active', takeover: true, prefs, vi: false }).state).toBe('active');
  });

  it('says the AI stopped in both languages', () => {
    expect(stoppedText(false)).toContain('Stopped');
    expect(stoppedText(true)).toContain('Đã dừng');
  });
});
