import { QUICK_ACTION_LIMITS } from '../../../src/protocol/quick-action-limits';
import { isQuickRunTerminal, mapQuickFrame, QUICK_RUN_EVENTS, quickRunRequestSchema } from '../../../src/protocol/quick-run';
import { requestFixture, STREAM_NAMES, streamEvents, streamFrames } from './quick-run-fixtures';

const frame = (event: string, data: unknown) => ({ event, data: typeof data === 'string' ? data : JSON.stringify(data) });

describe('the golden streams', () => {
  it.each(STREAM_NAMES)('%s: every frame is in the contract and the stream ends with one terminal frame', (name) => {
    const frames = streamFrames(name);
    const events = streamEvents(name);
    expect(frames.length).toBeGreaterThan(1);
    expect(events).toHaveLength(frames.length);
    expect(events[0]!.type).toBe('quick.started');
    expect(events.filter(isQuickRunTerminal)).toEqual([events.at(-1)]);
  });

  it('reads a generate run: started, the guard, the text as it streams and the whole answer', () => {
    expect(streamEvents('generate')).toEqual([
      { type: 'quick.started', mode: 'quick_generate', requestId: 'req_01JQUICKRUN', agentKey: 'writer' },
      { type: 'quick.guard', status: 'clean', confidence: 0.97, enforced: true, confirmationRequired: false },
      { type: 'message.delta', delta: 'Xin ' },
      { type: 'message.delta', delta: 'chào' },
      { type: 'message.completed', text: 'Xin chào' },
    ]);
  });

  it('reads a batch decision: a probability per yes/no question and the overall score with its confidence', () => {
    const decision = streamEvents('decision-slop-detect').at(-1);
    if (decision?.type !== 'quick.decision') throw new Error('not a decision');
    expect(Object.keys(decision.answers)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'overall']);
    expect(decision.answers.r1).toEqual({ type: 'noul', probability: 0.91 });
    expect(decision.answers.overall).toEqual({
      type: 'score',
      score: 2.6,
      confidence: 0.84,
      probabilities: { 0: 0.02, 1: 0.08, 2: 0.18, 3: 0.72 },
      legend: { 0: 'Clean / Human', 1: 'Mildly AI-assisted', 2: 'Likely AI Slop', 3: 'Pure AI Slop' },
    });
    expect(decision).toMatchObject({ model: 'system-one', unanswered: [] });
  });

  it('reads a choice answer with its option, confidence and distribution', () => {
    const decision = streamEvents('decision-questions').at(-1);
    if (decision?.type !== 'quick.decision') throw new Error('not a decision');
    expect(decision.answers.tone).toEqual({ type: 'choice', option: 'o2', confidence: 0.77, probabilities: { o1: 0.13, o2: 0.77, o3: 0.1 } });
  });

  it('keeps the good answers of a decision and lists a malformed one as unanswered', () => {
    const decision = streamEvents('decision-partial').at(-1);
    if (decision?.type !== 'quick.decision') throw new Error('not a decision');
    expect(Object.keys(decision.answers)).toEqual(['r1', 'overall']);
    expect(decision.unanswered).toEqual(['r2', 'r3']);
  });

  it('reads the guard that stops a memory write, and the stop that follows', () => {
    expect(streamEvents('memorize-injection-stopped').slice(1)).toEqual([
      { type: 'quick.guard', status: 'malicious', confidence: 0.93, enforced: true, confirmationRequired: true },
      { type: 'quick.stopped', reason: 'injection_confirmation_required' },
    ]);
  });

  it('reads a saved memory entry', () => {
    expect(streamEvents('memorize').at(-1)).toEqual({ type: 'quick.memorized', id: '5d2c1f0a-7f0e-4a52-9d59-3d3f7c1c2a10', agentKey: 'writer', path: 'memory/extension/2026-12-07-5d2c1f0a.md' });
  });

  it('reads error frames with their code, reason, cause and retry hint, and never their message', () => {
    expect(streamEvents('decision-unavailable').at(-1)).toEqual({ type: 'quick.error', code: 'decision_unavailable', reason: 'no_egress_consent' });
    expect(streamEvents('generate-model-failed').at(-1)).toEqual({ type: 'quick.error', code: 'model_failed', cause: 'provider_rate_limited', retryAfterSeconds: 9 });
    expect(streamEvents('memorize-failed').at(-1)).toEqual({ type: 'quick.error', code: 'memory_failed' });
  });

  it('reads the field names of the issue text too (run_id, text, per-type answers, unanswered)', () => {
    expect(streamEvents('issue-shape-generate')).toEqual([
      { type: 'quick.started', mode: 'quick_generate', requestId: 'qr_01', model: 'fast-model' },
      { type: 'quick.guard', status: 'clean', confidence: 0.95, confirmationRequired: false },
      { type: 'message.delta', delta: 'Hi' },
      { type: 'message.completed', text: 'Hi' },
    ]);
    const decision = streamEvents('issue-shape-decision').at(-1);
    if (decision?.type !== 'quick.decision') throw new Error('not a decision');
    expect(decision.answers.r1).toEqual({ type: 'noul', probability: 0.8 });
    expect(decision.answers.tone).toMatchObject({ type: 'choice', option: 'o1', confidence: 0.7 });
    expect(decision.answers.overall).toMatchObject({ type: 'score', score: 2, confidence: 0.9 });
    expect(decision.unanswered).toEqual(['r2']);
  });
});

describe('mapQuickFrame', () => {
  it('drops an event it does not know, including the chat stream’s own', () => {
    for (const event of ['chat.started', 'tool.call.started', 'thinking.delta', 'quick.unknown', '']) expect(mapQuickFrame(frame(event, {}))).toBeNull();
    expect(QUICK_RUN_EVENTS).toHaveLength(8);
  });

  it('drops a frame whose data is not JSON or not the documented shape', () => {
    const bad: Array<[string, unknown]> = [
      ['quick.started', '{not json'],
      ['quick.started', { mode: 'agent' }],
      ['quick.started', []],
      ['quick.guard', { status: 'clean' }],
      ['quick.guard', { status: 'fine', confirmation_required: false }],
      ['quick.guard', { status: 'malicious', confirmation_required: 'yes' }],
      ['message.delta', { delta: 7 }],
      ['message.delta', 'null'],
      ['quick.decision', { answers: [] }],
      ['quick.decision', { model: 'm' }],
      ['quick.error', { message: 'no code' }],
      ['quick.error', { code: '' }],
      ['quick.memorized', 'null'],
      ['quick.stopped', '7'],
    ];
    for (const [event, data] of bad) expect(mapQuickFrame(frame(event, data)), `${event} ${JSON.stringify(data)}`).toBeNull();
  });

  it('keeps a frame whose optional fields are malformed, without them', () => {
    expect(mapQuickFrame(frame('quick.guard', { status: 'suspicious', confidence: 7, enforced: 'yes', reason: 4, confirmation_required: false }))).toEqual({ type: 'quick.guard', status: 'suspicious', confirmationRequired: false });
    expect(mapQuickFrame(frame('quick.error', { code: 'rate_limited', retry_after_seconds: -3 }))).toEqual({ type: 'quick.error', code: 'rate_limited' });
    expect(mapQuickFrame(frame('message.completed', {}))).toEqual({ type: 'message.completed', text: '' });
  });

  it('refuses a decision with more answers than one batch can ask', () => {
    const answers = (count: number) => Object.fromEntries(Array.from({ length: count }, (_unused, index) => [`r${index + 1}`, { type: 'noul', value: 0.5 }]));
    const full = mapQuickFrame(frame('quick.decision', { answers: answers(QUICK_ACTION_LIMITS.questions) }));
    expect(full?.type === 'quick.decision' && Object.keys(full.answers)).toHaveLength(16);
    expect(mapQuickFrame(frame('quick.decision', { answers: answers(QUICK_ACTION_LIMITS.questions + 1) }))).toBeNull();
  });

  it('treats an answer out of range or of the wrong kind as unanswered', () => {
    const decision = mapQuickFrame(
      frame('quick.decision', {
        answers: {
          a: { type: 'noul', value: -0.1 },
          b: { type: 'score', value: Number.MAX_VALUE },
          c: { type: 'choice', value: 3 },
          d: { type: 'essay', value: 'long' },
          e: { type: 'score', value: 1, confidence: 4 },
        },
      }),
    );
    expect(decision).toEqual({ type: 'quick.decision', answers: { e: { type: 'score', score: 1 } }, unanswered: ['a', 'b', 'c', 'd'] });
  });
});

describe('quickRunRequestSchema', () => {
  it.each(['quick-generate', 'decision-slop-detect', 'memorize', 'memorize-confirmed'])('accepts the golden %s request unchanged', (name) => {
    const body = requestFixture(name);
    expect(quickRunRequestSchema.parse(body)).toEqual(body);
  });

  it('takes 1 to 16 questions in one decision', () => {
    const question = { type: 'noul', instructions: 'Is it an ad?', criteria: { true: 'It is.', false: 'It is not.' } };
    const body = (count: number) => ({ mode: 'decision', context: { selection: 'x' }, decision_questions: Object.fromEntries(Array.from({ length: count }, (_unused, index) => [`q${index + 1}`, question])) });
    expect(quickRunRequestSchema.safeParse(body(1)).success).toBe(true);
    expect(quickRunRequestSchema.safeParse(body(16)).success).toBe(true);
    expect(quickRunRequestSchema.safeParse(body(0)).success).toBe(false);
    expect(quickRunRequestSchema.safeParse(body(17)).success).toBe(false);
    expect(quickRunRequestSchema.safeParse({ mode: 'decision', context: {} }).success).toBe(false);
  });

  it('refuses a field that belongs to another mode, an unknown key and an oversized value', () => {
    const generate = requestFixture('quick-generate');
    const decision = requestFixture('decision-slop-detect');
    const memorize = requestFixture('memorize');
    const refused = [
      { ...generate, instruction: undefined },
      { ...generate, decision_questions: decision.decision_questions },
      { ...generate, confirmed_injection_override: true },
      { ...generate, session_key: 'sess_1' },
      { ...generate, context: { selection: 'x', html: '<b>x</b>' } },
      { ...generate, context: { selection: 'x'.repeat(QUICK_ACTION_LIMITS.selection + 1) } },
      { ...generate, model_tier: 'best' },
      { ...decision, model_tier: 'fast' },
      { ...decision, agent_key: 'writer' },
      { ...decision, confirmed_injection_override: true },
      { ...memorize, decision_questions: decision.decision_questions },
      { ...memorize, confirmed_injection_override: false },
      { ...memorize, mode: 'agent' },
    ];
    for (const body of refused) expect(quickRunRequestSchema.safeParse(body).success, JSON.stringify(body).slice(0, 120)).toBe(false);
  });
});
