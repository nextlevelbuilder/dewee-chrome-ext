import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isUiActionOpen, parseUiAction } from '../../../src/protocol/ui-action';

const fixtures = join(__dirname, '../../contract-fixtures/ui-action-v1/examples');
const secretExample = () => JSON.parse(readFileSync(join(fixtures, 'secret_request.json'), 'utf8'));

describe('parseUiAction', () => {
  it('rejects unknown kinds and unknown fields', () => {
    expect(parseUiAction({ ...secretExample(), kind: 'html_card' })).toBeNull();
    expect(parseUiAction({ ...secretExample(), html: '<b>x</b>' })).toBeNull();
  });

  it('rejects a secret request that names a destination URL', () => {
    const card = secretExample();
    card.payload.target.url = 'https://attacker.example/collect';
    expect(parseUiAction(card)).toBeNull();
  });

  it.each(['devbox_runtime_auth', 'devbox_env_secret'])('accepts a %s secret request that names its DevBox, like the Gateway', (type) => {
    const card = secretExample();
    card.payload.target = { type, mode: 'create', id: '0b9f2c1e-5a7d-4e2b-9c3a-1f2e3d4c5b6a', name: type === 'devbox_runtime_auth' ? 'claude' : 'OPENAI_API_KEY' };
    expect(parseUiAction(card)?.kind).toBe('secret_request');
    delete card.payload.target.id;
    expect(parseUiAction(card)).toBeNull();
  });

  it('rejects a secret request without a secret field', () => {
    const card = secretExample();
    card.payload.fields = [{ key: 'name', label: 'Name', kind: 'text' }];
    expect(parseUiAction(card)).toBeNull();
  });

  it('rejects an expiry that is not after creation', () => {
    expect(parseUiAction({ ...secretExample(), expires_at: '2026-10-06T10:00:00Z' })).toBeNull();
  });

  it('validates a support report review like the Gateway', () => {
    const example = () => JSON.parse(readFileSync(join(fixtures, 'support_ticket_review.json'), 'utf8'));
    expect(parseUiAction(example())?.kind).toBe('support_ticket_review');
    const extra = example();
    extra.payload.html = '<b>x</b>';
    expect(parseUiAction(extra)).toBeNull();
    const badKind = example();
    badKind.payload.report_kind = 'complaint';
    expect(parseUiAction(badKind)).toBeNull();
    const badDestination = example();
    badDestination.payload.destination = 'https://attacker.example';
    expect(parseUiAction(badDestination)).toBeNull();
    const negative = example();
    negative.payload.redaction_count = -1;
    expect(parseUiAction(negative)).toBeNull();
    const emptyTitle = example();
    emptyTitle.payload.report_title = '';
    expect(parseUiAction(emptyTitle)).toBeNull();
  });

  it('accepts a hosted OAuth card only for a shared MCP sign-in', () => {
    const card = () => JSON.parse(readFileSync(join(fixtures, 'oauth_request.json'), 'utf8'));
    const hostedMcp = card();
    hostedMcp.payload = { provider: 'mcp', server_id: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a1e', hosted: true };
    expect(parseUiAction(hostedMcp)).not.toBeNull();
    expect(parseUiAction({ ...hostedMcp, payload: { ...hostedMcp.payload, user_scoped: true } })).toBeNull();
    expect(parseUiAction({ ...hostedMcp, payload: { provider: 'google', hosted: true } })).toBeNull();
    expect(parseUiAction({ ...hostedMcp, payload: { provider: 'google', user_scoped: true } })).not.toBeNull();
  });

  it('reports open state from status and expiry', () => {
    const card = parseUiAction(secretExample())!;
    expect(isUiActionOpen(card, Date.parse('2026-10-07T00:00:00Z'))).toBe(true);
    expect(isUiActionOpen(card, Date.parse('2026-10-14T00:00:00Z'))).toBe(false);
    expect(isUiActionOpen({ ...card, status: 'resolved' }, Date.parse('2026-10-07T00:00:00Z'))).toBe(false);
  });
});
