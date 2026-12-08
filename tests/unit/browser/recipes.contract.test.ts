/**
 * The recipe contract (recipe_run, drift, the draft a recording saves) as this extension
 * implements it, against the fixture in `tests/contract-fixtures/browser-recipes-proposed`.
 * dewee#3765 fixes no JSON yet, so the fixture is this extension's proposal (see its SOURCE.json).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentsResponse } from '@/api/schemas';
import {
  ACTION_CLASS,
  ACTIONS,
  EXTENSION_ACTIONS,
  actionResultSchemas,
  DRIFT_REASONS,
  LOCATOR_NAME_MAX,
  MAX_DRIFT_CANDIDATES,
  methodParamsSchemas,
  methodResultSchemas,
  parseCommand,
  RECIPE_CONTRACT,
  RECIPE_MAX_PARAMS,
  RECIPE_MAX_STEPS,
  RECIPE_NAME_MAX,
  RECIPE_STEP_ACTIONS,
  RELAY_V2_ACTIONS,
  VISUAL_ACTIONS,
} from '@/browser/protocol';
import { CANDIDATE_HINT_MAX, CANDIDATE_NAME_MAX, MAX_CANDIDATES } from '@/browser/recipes/locator';
import { BROWSER_RECIPE_VERSIONS_FIELD, recipeDraftSchema, recipeSavedResponse, recipesResponse, supportsBrowserRecipes } from '@/protocol/browser-recipes';
import { payload } from './fixtures';

type Action = (typeof ACTIONS)[number];
interface RecipeContract {
  recipe_contract: number;
  attach: { field: string; request: Record<string, unknown>; field_order: string[]; unknown_field_rejection: { message: string }; result_echo: Record<string, unknown> };
  actions: Record<string, { class: string; capability: string }>;
  step_actions: string[];
  drift_reasons: string[];
  statuses: string[];
  limits: Record<string, number>;
  examples: {
    commands: Array<{ action: Action; params: Record<string, unknown> }>;
    rejected_commands: Array<{ action: Action; params: Record<string, unknown> }>;
    results: Array<{ action: Action; result: Record<string, unknown> }>;
    rejected_results: Array<{ action: Action; result: Record<string, unknown> }>;
  };
  rest: {
    versions_field: string;
    agents_response: unknown;
    list_response: unknown;
    draft_request: unknown;
    rejected_draft_requests: unknown[];
    draft_response: unknown;
  };
}

const dir = join(__dirname, '../../contract-fixtures');
const contract = JSON.parse(readFileSync(join(dir, 'browser-recipes-proposed/contract.json'), 'utf8')) as RecipeContract;
const relay = JSON.parse(readFileSync(join(dir, 'connected-browser-relay-v1/contract.json'), 'utf8')) as { actions: Record<string, unknown> };

describe('Recipe contract (proposed for dewee#3765)', () => {
  it('adds exactly the listed actions to the relay contract, as interact actions', () => {
    // `resolve_visual` belongs to the visual contract, negotiated in its own field (visual.contract.test.ts).
    // The contract 2 primitives belong to relay contract 2 (relay-v2-primitives.contract.test.ts).
    // Observations and batches are relay extensions negotiated in their own fields (relay-extensions.contract.test.ts).
    const added = ACTIONS.filter((action) => !EXTENSION_ACTIONS.includes(action) && !(action in relay.actions) && !VISUAL_ACTIONS.includes(action) && !RELAY_V2_ACTIONS.includes(action));
    expect([...added].sort()).toEqual(Object.keys(contract.actions).sort());
    for (const action of added) expect({ action, class: ACTION_CLASS[action] }).toEqual({ action, class: contract.actions[action]?.class });
  });

  it('offers the contract at attach in its own field, after every field an older Gateway knows', () => {
    expect(RECIPE_CONTRACT).toBe(contract.recipe_contract);
    const attach = methodParamsSchemas['browser.device.attach'];
    expect(attach.safeParse(contract.attach.request).success).toBe(true);
    expect(attach.safeParse({ ...contract.attach.request, recipe_contract: 2 }).success).toBe(false);
    const { recipe_contract: _left, ...withoutField } = contract.attach.request;
    expect(attach.safeParse(withoutField).success).toBe(true);
    expect(contract.attach.field_order.at(-1)).toBe(contract.attach.field);
    expect(contract.attach.unknown_field_rejection.message).toContain(`"${contract.attach.field}"`);
    expect(methodResultSchemas['browser.device.attach'].safeParse(contract.attach.result_echo).success).toBe(true);
  });

  it('agrees on the step allowlist, the drift reasons and the limits', () => {
    expect([...RECIPE_STEP_ACTIONS]).toEqual(contract.step_actions);
    expect([...DRIFT_REASONS]).toEqual(contract.drift_reasons);
    expect(contract.limits).toEqual({
      steps: RECIPE_MAX_STEPS,
      params: RECIPE_MAX_PARAMS,
      name_chars: RECIPE_NAME_MAX,
      locator_name_chars: LOCATOR_NAME_MAX,
      drift_candidates: MAX_DRIFT_CANDIDATES,
      candidate_name_chars: CANDIDATE_NAME_MAX,
      candidate_hint_chars: CANDIDATE_HINT_MAX,
    });
    expect(MAX_CANDIDATES).toBe(MAX_DRIFT_CANDIDATES);
  });

  it('accepts every example command and refuses selectors, scripts, inline values and unknown fields', () => {
    for (const example of contract.examples.commands) {
      const parsed = parseCommand(payload(example.action, example.params));
      expect({ example, ok: parsed.ok }).toEqual({ example, ok: true });
    }
    for (const example of contract.examples.rejected_commands) {
      const parsed = parseCommand(payload(example.action, example.params));
      expect({ example, ok: parsed.ok }).toEqual({ example, ok: false });
    }
  });

  it('reports exactly the example result shapes: no value and no selector ever rides in a candidate', () => {
    for (const example of contract.examples.results) {
      expect({ example, ok: actionResultSchemas[example.action].safeParse(example.result).success }).toEqual({ example, ok: true });
    }
    for (const example of contract.examples.rejected_results) {
      expect({ example, ok: actionResultSchemas[example.action].safeParse(example.result).success }).toEqual({ example, ok: false });
    }
    const statuses = (actionResultSchemas.recipe_run.shape.status as unknown as { options: string[] }).options;
    expect(statuses).toEqual(contract.statuses);
  });

  it('reads the versions field leniently and asks for nothing unless version 1 is listed', () => {
    expect(BROWSER_RECIPE_VERSIONS_FIELD).toBe(contract.rest.versions_field);
    const listed = agentsResponse.parse(contract.rest.agents_response);
    expect(supportsBrowserRecipes(listed.browser_recipe_versions)).toBe(true);
    const older = agentsResponse.parse({ agents: [] });
    expect(older.browser_recipe_versions).toEqual([]);
    expect(supportsBrowserRecipes(older.browser_recipe_versions)).toBe(false);
    expect(supportsBrowserRecipes(agentsResponse.parse({ agents: [], browser_recipe_versions: 'yes' }).browser_recipe_versions)).toBe(false);
    expect(supportsBrowserRecipes(agentsResponse.parse({ agents: [], browser_recipe_versions: [2] }).browser_recipe_versions)).toBe(false);
  });

  it('reads the recipe list, dropping an entry it cannot read instead of the whole list', () => {
    expect(recipesResponse.parse(contract.rest.list_response).recipes.map((recipe) => recipe.shortcut)).toEqual(['export-invoices', 'new-ticket']);
    const mixed = recipesResponse.parse({ recipes: [{ id: 'a', name: 'A', shortcut: 'a', origin: 'https://a.example.test' }, { id: 'b', name: 'B', shortcut: 'Has Space', origin: 'https://a.example.test' }, { id: 'c', name: 'C', shortcut: 'c', origin: 'https://*.example.test' }, 7] });
    expect(mixed.recipes).toEqual([{ id: 'a', name: 'A', shortcut: 'a', origin: 'https://a.example.test', status: '' }]);
  });

  it('saves a draft that names parameters and never carries a value', () => {
    expect(recipeDraftSchema.safeParse(contract.rest.draft_request).success).toBe(true);
    for (const rejected of contract.rest.rejected_draft_requests) expect({ rejected, ok: recipeDraftSchema.safeParse(rejected).success }).toEqual({ rejected, ok: false });
    expect(recipeSavedResponse.parse(contract.rest.draft_response).recipe).toEqual({ id: 'rcp_export_invoices', status: 'draft' });
  });
});
