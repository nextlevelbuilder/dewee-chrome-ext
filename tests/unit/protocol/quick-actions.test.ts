import { QUICK_ACTION_LIMITS, clip } from '../../../src/protocol/quick-action-limits';
import {
  customActionSchema,
  decisionQuestionsSchema,
  hostMatches,
  isHostPattern,
  normalizeHostPattern,
  quickActionListSchema,
  siteAllows,
  templateParamKeys,
  type CustomActionInput,
} from '../../../src/protocol/quick-actions';

const generate = (patch: Partial<CustomActionInput> = {}): CustomActionInput => ({
  id: 'qa_1',
  name: 'Shorten',
  triggers: ['selection'],
  execution: { kind: 'quick_generate', promptTemplate: 'Shorten the text.' },
  output: 'popover',
  ...patch,
});

const policy = (patch: Record<string, unknown> = {}): CustomActionInput =>
  generate({
    output: 'badge',
    execution: { kind: 'policy_decision', rules: [{ id: 'r1', text: 'Mentions a price.' }], metricLabel: 'Sales pitch', ...patch } as CustomActionInput['execution'],
  });

const noul = { type: 'noul', instructions: 'Is it spam?', criteria: { true: 'It is spam.', false: 'It is not spam.' } };
const questions = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`q${index + 1}`, noul]));
const decision = (value: unknown): CustomActionInput => generate({ output: 'badge', execution: { kind: 'decision', questions: value } as CustomActionInput['execution'] });

const issues = (input: unknown): string[] => {
  const parsed = customActionSchema.safeParse(input);
  return parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join('.')}:${issue.message}`);
};

describe('customActionSchema', () => {
  it('fills the defaults of a minimal action', () => {
    expect(customActionSchema.parse(generate())).toEqual({
      id: 'qa_1',
      name: 'Shorten',
      icon: 'sparkle',
      pinned: false,
      enabled: true,
      order: 0,
      triggers: ['selection'],
      siteFilter: { mode: 'all', hosts: [] },
      context: {},
      execution: { kind: 'quick_generate', promptTemplate: 'Shorten the text.', modelTier: 'fast', params: [] },
      output: 'popover',
      autoReplace: false,
    });
  });

  it('accepts every execution kind and the badge output', () => {
    const kinds: CustomActionInput['execution'][] = [
      { kind: 'quick_generate', promptTemplate: 'To {{param.lang}}', systemHint: 'Be brief.', modelTier: 'balanced', params: [{ key: 'lang', label: 'Language', options: ['English', 'Vietnamese'], default: 'English' }] },
      { kind: 'policy_decision', policyText: '- Mentions a price\n- Uses urgency', metricLabel: 'Sales pitch' },
      { kind: 'decision', questions: { spam: noul, tone: { type: 'choice', instructions: 'Which tone?', criteria: ['calm', 'angry'] }, quality: { type: 'score', instructions: 'How good?', criteria: ['poor', 'fine', 'great'] } } } as CustomActionInput['execution'],
      { kind: 'memorize', agentKey: 'super-agent' },
      { kind: 'agent', promptTemplate: '', openSidePanel: true },
    ];
    for (const execution of kinds) expect(issues(generate({ execution, output: 'badge' }))).toEqual([]);
  });

  it('refuses unknown fields anywhere, so an action cannot carry code or a credential', () => {
    expect(customActionSchema.safeParse({ ...generate(), script: 'alert(1)' }).success).toBe(false);
    expect(customActionSchema.safeParse(generate({ execution: { kind: 'quick_generate', promptTemplate: 'x', apiKey: 'k' } as never })).success).toBe(false);
    expect(customActionSchema.safeParse(generate({ siteFilter: { mode: 'all', hosts: [], regex: '.*' } as never })).success).toBe(false);
    expect(customActionSchema.safeParse(generate({ context: { cookies: true } as never })).success).toBe(false);
  });

  it('checks the name, triggers, output and icon', () => {
    expect(customActionSchema.safeParse(generate({ name: ' ' })).success).toBe(false);
    expect(customActionSchema.safeParse(generate({ name: 'n'.repeat(61) })).success).toBe(false);
    expect(customActionSchema.safeParse(generate({ triggers: [] })).success).toBe(false);
    expect(customActionSchema.safeParse(generate({ triggers: ['hover' as never] })).success).toBe(false);
    expect(issues(generate({ triggers: ['selection', 'selection'] }))).toContain('triggers:duplicate_trigger');
    expect(customActionSchema.safeParse(generate({ output: 'alert' as never })).success).toBe(false);
    expect(customActionSchema.safeParse(generate({ icon: '<svg onload=x>' as never })).success).toBe(false);
    expect(customActionSchema.safeParse(generate({ id: '__proto__' })).success).toBe(false);
  });

  it('allows auto-replace only with a replacing output', () => {
    expect(issues(generate({ autoReplace: true }))).toEqual(['autoReplace:auto_replace_output']);
    expect(issues(generate({ autoReplace: true, output: 'insert_after' }))).toEqual(['autoReplace:auto_replace_output']);
    expect(issues(generate({ autoReplace: true, output: 'replace_selection' }))).toEqual([]);
    expect(issues(generate({ autoReplace: true, output: 'replace_input' }))).toEqual([]);
  });

  it('checks parameters against the template', () => {
    const withParams = (promptTemplate: string, params: unknown[]) => generate({ execution: { kind: 'quick_generate', promptTemplate, params } as never });
    expect(issues(withParams('To {{param.lang}}', []))).toEqual(['execution.promptTemplate:unknown_param']);
    expect(issues(withParams('To {{ param.Lang }}', [{ key: 'lang', label: 'Language' }]))).toEqual(['execution.promptTemplate:unknown_param']);
    expect(issues(withParams('x', [{ key: 'a', label: 'A' }, { key: 'a', label: 'B' }]))).toEqual(['execution.params:duplicate_param']);
    expect(issues(withParams('x', [{ key: 'a', label: 'A', options: ['one', 'two'], default: 'three' }]))).toEqual(['execution.params.0.default:default_not_an_option']);
    expect(customActionSchema.safeParse(withParams('x', [{ key: 'Bad Key', label: 'A' }])).success).toBe(false);
    expect(issues(generate({ execution: { kind: 'agent', promptTemplate: 'Use {{param.x}}' } }))).toEqual(['execution.promptTemplate:unknown_param']);
    expect(templateParamKeys('{{param.a}} {{ param.b }} {{param.a}} {{selection}}')).toEqual(['a', 'b']);
  });

  it('checks a policy: rules, thresholds and limits', () => {
    expect(issues(policy())).toEqual([]);
    expect(issues(policy({ rules: undefined, policyText: '# Heading only\n\n' }))).toEqual(['execution.rules:no_rules']);
    expect(issues(policy({ rules: undefined }))).toEqual(['execution.rules:no_rules']);
    expect(issues(policy({ rules: [{ id: 'r1', text: 'A' }, { id: 'r1', text: 'B' }] }))).toEqual(['execution.rules:duplicate_rule']);
    expect(customActionSchema.safeParse(policy({ rules: Array.from({ length: 16 }, (_, index) => ({ id: `r${index}`, text: 'A' })) })).success).toBe(false);
    expect(customActionSchema.safeParse(policy({ rules: [{ id: 'r1', text: 'x'.repeat(301) }] })).success).toBe(false);
    expect(customActionSchema.safeParse(policy({ rules: [{ id: 'r1', text: 'A', weight: 'huge' }] })).success).toBe(false);
    expect(customActionSchema.safeParse(policy({ policyText: 'x'.repeat(4001) })).success).toBe(false);
    expect(customActionSchema.safeParse(policy({ scoreRubric: ['only one'] })).success).toBe(false);

    const verdict = (maxPercent: number) => ({ maxPercent, label: 'L', icon: 'check', tone: 'success' });
    expect(issues(policy({ verdicts: [verdict(30), verdict(100)] }))).toEqual([]);
    expect(issues(policy({ verdicts: [verdict(30), verdict(90)] }))).toEqual(['execution.verdicts:verdict_thresholds']);
    expect(issues(policy({ verdicts: [verdict(60), verdict(30), verdict(100)] }))).toEqual(['execution.verdicts:verdict_thresholds']);
    expect(issues(policy({ verdicts: [verdict(50), verdict(50), verdict(100)] }))).toEqual(['execution.verdicts:verdict_thresholds']);
    expect(customActionSchema.safeParse(policy({ verdicts: [{ ...verdict(100), tone: 'purple' }] })).success).toBe(false);
    expect(customActionSchema.safeParse(policy({ verdicts: [{ ...verdict(100), icon: 'skull' }] })).success).toBe(false);
    expect(customActionSchema.safeParse(policy({ verdicts: [verdict(100.5)] })).success).toBe(false);
  });

  it('checks a direct decision: 1 to 16 complete questions', () => {
    expect(issues(decision(questions(16)))).toEqual([]);
    expect(customActionSchema.safeParse(decision(questions(17))).success).toBe(false);
    expect(customActionSchema.safeParse(decision({})).success).toBe(false);
    expect(customActionSchema.safeParse(decision({ q: { type: 'noul', instructions: 'Spam?', criteria: { true: 'Yes.' } } })).success).toBe(false);
    expect(customActionSchema.safeParse(decision({ q: { type: 'noul', instructions: 'Spam?' } })).success).toBe(false);
    expect(customActionSchema.safeParse(decision({ q: { type: 'choice', instructions: 'Tone?', criteria: ['only'] } })).success).toBe(false);
    expect(customActionSchema.safeParse(decision({ q: { type: 'score', instructions: 'Good?', criteria: ['same', 'same'] } })).success).toBe(false);
    expect(customActionSchema.safeParse(decision({ q: { type: 'noul', instructions: 'x'.repeat(501), criteria: noul.criteria } })).success).toBe(false);
    expect(customActionSchema.safeParse(decision({ q: { ...noul, code: 'x' } })).success).toBe(false);
    expect(customActionSchema.safeParse(decision({ 'bad id': noul })).success).toBe(false);
    expect(customActionSchema.safeParse(decision({ constructor: noul })).success).toBe(false);
    expect(decisionQuestionsSchema.safeParse(JSON.parse('{"__proto__":{"type":"noul","instructions":"x","criteria":{"true":"a","false":"b"}}}')).success).toBe(false);
  });
});

describe('site filters', () => {
  it('accepts plain host names and one leading wildcard, nothing else', () => {
    for (const ok of ['example.com', 'sub.example.com', '*.example.com', 'localhost', 'xn--mnchen-3ya.de', 'a-b.example']) expect(isHostPattern(ok)).toBe(true);
    for (const bad of ['', '*', '*.', 'Example.com', 'example.com/path', 'https://example.com', 'exa mple.com', 'a..b', '-a.com', 'a-.com', '*.*.com', 'ex*mple.com', '(a+)+$', 'a.com:8080', `${'a'.repeat(64)}.com`]) expect(isHostPattern(bad)).toBe(false);
  });

  it('refuses a site filter with a bad host or none at all', () => {
    expect(customActionSchema.safeParse(generate({ siteFilter: { mode: 'only', hosts: ['(a+)+$'] } })).success).toBe(false);
    expect(issues(generate({ siteFilter: { mode: 'only', hosts: [] } }))).toEqual(['siteFilter.hosts:no_hosts']);
    expect(customActionSchema.safeParse(generate({ siteFilter: { mode: 'only', hosts: Array.from({ length: 51 }, (_, index) => `h${index}.com`) } })).success).toBe(false);
  });

  it('stays fast on a hostile host pattern', () => {
    const hostile = `${'a'.repeat(200)}${'!'.repeat(50_000)}`;
    const started = performance.now();
    expect(customActionSchema.safeParse(generate({ siteFilter: { mode: 'only', hosts: [hostile] } })).success).toBe(false);
    expect(customActionSchema.safeParse(generate({ id: `${'a-'.repeat(50_000)}!` })).success).toBe(false);
    expect(customActionSchema.safeParse(generate({ execution: { kind: 'quick_generate', promptTemplate: '{{ param.'.repeat(400) } })).success).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('turns what a person types into a host pattern', () => {
    expect(normalizeHostPattern('  Example.COM ')).toBe('example.com');
    expect(normalizeHostPattern('https://www.example.com:8443/feed?x=1')).toBe('www.example.com');
    expect(normalizeHostPattern('*.Example.com/')).toBe('*.example.com');
    expect(normalizeHostPattern('münchen.de')).toBe('xn--mnchen-3ya.de');
    expect(normalizeHostPattern('')).toBe('');
    expect(isHostPattern(normalizeHostPattern('not a host!'))).toBe(false);
  });

  it('matches exact hosts and wildcard subdomains', () => {
    expect(hostMatches(['example.com'], 'Example.com')).toBe(true);
    expect(hostMatches(['example.com'], 'www.example.com')).toBe(false);
    expect(hostMatches(['*.example.com'], 'www.example.com')).toBe(true);
    expect(hostMatches(['*.example.com'], 'example.com')).toBe(true);
    expect(hostMatches(['*.example.com'], 'notexample.com')).toBe(false);
    expect(hostMatches(['*.example.com'], 'example.com.evil.net')).toBe(false);
  });

  it('applies the mode, and treats an unknown host as not listed', () => {
    expect(siteAllows({ mode: 'all', hosts: [] }, undefined)).toBe(true);
    expect(siteAllows({ mode: 'only', hosts: ['a.com'] }, 'a.com')).toBe(true);
    expect(siteAllows({ mode: 'only', hosts: ['a.com'] }, 'b.com')).toBe(false);
    expect(siteAllows({ mode: 'only', hosts: ['a.com'] }, undefined)).toBe(false);
    expect(siteAllows({ mode: 'exclude', hosts: ['a.com'] }, 'a.com')).toBe(false);
    expect(siteAllows({ mode: 'exclude', hosts: ['a.com'] }, 'b.com')).toBe(true);
  });
});

describe('quickActionListSchema', () => {
  it('holds at most 50 actions with distinct ids', () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => generate({ id: `qa_${index}` }));
    expect(quickActionListSchema.safeParse(many(QUICK_ACTION_LIMITS.actions)).success).toBe(true);
    expect(quickActionListSchema.safeParse(many(QUICK_ACTION_LIMITS.actions + 1)).success).toBe(false);
    expect(quickActionListSchema.safeParse([generate(), generate()]).success).toBe(false);
  });
});

describe('clip', () => {
  it('cuts by character, never through an emoji', () => {
    expect(clip('abc', 5)).toBe('abc');
    expect(clip('abcdef', 3)).toBe('abc');
    expect(clip('🚀🚀🚀', 2)).toBe('🚀🚀');
    expect(clip('a🚀b', 2)).toBe('a🚀');
  });
});
