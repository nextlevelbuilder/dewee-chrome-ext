import { QUICK_ACTION_LIMITS as LIMITS } from '../../../src/protocol/quick-action-limits';
import {
  askMenuMessageSchema,
  askOpenOptionsSchema,
  askOpenSidePanelSchema,
  isQuickTerminal,
  parseQuickPortRequest,
  QUICK_MESSAGE_MAX,
  quickPortEventSchema,
  type QuickPortEvent,
} from '../../../src/protocol/quick-port';

const run = { type: 'run', runId: 'r1', actionId: 'preset.translate', context: { selection: 'Hello' } };

describe('parseQuickPortRequest', () => {
  it('accepts a run for a stored action or a typed prompt, and a stop', () => {
    expect(parseQuickPortRequest(run)).toEqual(run);
    expect(parseQuickPortRequest({ type: 'run', runId: 'r2', customPrompt: '  Shorten this  ', params: { lang: 'vi' }, context: {} })).toMatchObject({ customPrompt: 'Shorten this' });
    expect(parseQuickPortRequest({ type: 'stop', runId: 'r1' })).toEqual({ type: 'stop', runId: 'r1' });
  });

  it('needs exactly one of an action and a prompt', () => {
    expect(parseQuickPortRequest({ type: 'run', runId: 'r1', context: {} })).toBeNull();
    expect(parseQuickPortRequest({ ...run, customPrompt: 'Also this' })).toBeNull();
  });

  it('has no place for a credential, a server address, a workspace or a page address', () => {
    for (const extra of [{ token: 'x' }, { authorization: 'Bearer x' }, { baseUrl: 'https://evil.example' }, { workspaceId: 'w1' }, { agentKey: 'a' }, { url: 'https://evil.example' }]) {
      expect(parseQuickPortRequest({ ...run, ...extra })).toBeNull();
    }
    expect(parseQuickPortRequest({ ...run, context: { selection: 'x', page: { url: 'https://evil.example', title: 'T' } } })).toBeNull();
  });

  it('holds the context to the request limits', () => {
    expect(parseQuickPortRequest({ ...run, context: { selection: 'x'.repeat(LIMITS.selection) } })).not.toBeNull();
    expect(parseQuickPortRequest({ ...run, context: { selection: 'x'.repeat(LIMITS.selection + 1) } })).toBeNull();
    expect(parseQuickPortRequest({ ...run, context: { surroundingText: 'x'.repeat(LIMITS.surrounding + 1) } })).toBeNull();
    expect(parseQuickPortRequest({ ...run, context: { input: { value: 'x'.repeat(LIMITS.inputValue + 1) } } })).toBeNull();
    expect(parseQuickPortRequest({ ...run, context: { elementSummary: 'x'.repeat(LIMITS.elementSummary + 1) } })).toBeNull();
    expect(parseQuickPortRequest({ ...run, context: { mediaUrls: Array.from({ length: LIMITS.mediaUrls + 1 }, (_, i) => `https://cdn.example/${i}.png`) } })).toBeNull();
    expect(parseQuickPortRequest({ ...run, context: { mediaUrls: [`https://cdn.example/${'a'.repeat(LIMITS.url)}`] } })).toBeNull();
  });

  it('refuses malformed ids, parameter names and anything oversized or unreadable', () => {
    expect(parseQuickPortRequest({ ...run, runId: 'bad id' })).toBeNull();
    expect(parseQuickPortRequest({ ...run, actionId: '../x' })).toBeNull();
    expect(parseQuickPortRequest({ ...run, params: { 'Bad-Key': 'x' } })).toBeNull();
    expect(parseQuickPortRequest({ ...run, params: Object.fromEntries(Array.from({ length: LIMITS.params + 1 }, (_, i) => [`p${i}`, 'x'])) })).toBeNull();
    expect(parseQuickPortRequest({ type: 'stop', runId: 'r1', padding: 'x'.repeat(QUICK_MESSAGE_MAX) })).toBeNull();
    const loop: Record<string, unknown> = { type: 'stop', runId: 'r1' };
    loop.self = loop;
    expect(parseQuickPortRequest(loop)).toBeNull();
    for (const junk of [undefined, null, 'run', 7, []]) expect(parseQuickPortRequest(junk)).toBeNull();
  });
});

describe('quickPortEventSchema', () => {
  const events: QuickPortEvent[] = [
    { type: 'quick.started', runId: 'r1', mode: 'quick_generate', transport: 'chat_stream' },
    { type: 'quick.guard', runId: 'r1', status: 'suspicious', confidence: 0.7, confirmationRequired: true },
    { type: 'message.delta', runId: 'r1', delta: 'Hi' },
    { type: 'message.completed', runId: 'r1', text: 'Hi there' },
    {
      type: 'quick.verdict',
      runId: 'r1',
      ratioPercent: 62,
      verdict: { label: 'Likely AI Slop', icon: 'robot', tone: 'warning' },
      metricLabel: 'AI slop',
      confidence: 0.8,
      answeredRules: 2,
      totalRules: 3,
      breakdown: [{ id: 'q1', text: 'Uses filler phrases', weight: 'high', probabilityPercent: 80, matched: true }],
    },
    { type: 'quick.memorized', runId: 'r1' },
    { type: 'quick.stopped', runId: 'r1' },
    { type: 'quick.error', runId: 'r1', code: 'rate_limited', retryAfterSeconds: 12 },
  ];

  it('accepts every event of the contract and tells the last ones apart', () => {
    for (const event of events) expect(quickPortEventSchema.parse(event)).toEqual(event);
    expect(events.filter(isQuickTerminal).map((event) => event.type)).toEqual(['message.completed', 'quick.verdict', 'quick.memorized', 'quick.stopped', 'quick.error']);
  });

  it('refuses unknown events, error codes and extra fields', () => {
    expect(quickPortEventSchema.safeParse({ type: 'quick.token', runId: 'r1', token: 'x' }).success).toBe(false);
    expect(quickPortEventSchema.safeParse({ type: 'quick.error', runId: 'r1', code: 'made_up' }).success).toBe(false);
    expect(quickPortEventSchema.safeParse({ type: 'message.delta', runId: 'r1', delta: 'x', html: '<b>x</b>' }).success).toBe(false);
    expect(quickPortEventSchema.safeParse({ type: 'quick.verdict', runId: 'r1', ratioPercent: 120 }).success).toBe(false);
  });
});

describe('gesture and menu messages', () => {
  it('carry only what the contract names', () => {
    expect(askOpenOptionsSchema.safeParse({ type: 'ask.openOptions' }).success).toBe(true);
    expect(askOpenOptionsSchema.safeParse({ type: 'ask.openOptions', page: 'x' }).success).toBe(false);
    expect(askOpenSidePanelSchema.safeParse({ type: 'ask.openSidePanelWithContext' }).success).toBe(true);
    expect(askOpenSidePanelSchema.safeParse({ type: 'ask.openSidePanelWithContext', text: 'Quote' }).success).toBe(true);
    expect(askOpenSidePanelSchema.safeParse({ type: 'ask.openSidePanelWithContext', text: 'Quote', url: 'https://evil.example' }).success).toBe(false);
    expect(askMenuMessageSchema.safeParse({ type: 'ask.openAtContextTarget' }).success).toBe(true);
    expect(askMenuMessageSchema.safeParse({ type: 'ask.runAtContextTarget', actionId: 'preset.translate' }).success).toBe(true);
    expect(askMenuMessageSchema.safeParse({ type: 'ask.runAtContextTarget', actionId: 'a b' }).success).toBe(false);
  });
});
