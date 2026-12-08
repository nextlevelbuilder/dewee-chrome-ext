/**
 * Builds the `observe` result in the service worker: binds what the page adapter returned to the
 * command (device, grant, agent, tab), names the engine and generation its refs belong to, and
 * hashes the observed state.
 *
 * The hash covers exactly what is sent (so only redacted, bounded data) without refs or
 * generation: the same page observed again hashes the same, even after its refs were renewed. It
 * tells the Gateway whether anything observable changed. It is never read here: every action
 * checks the live grant, origin, generation and element again.
 */
import type { ObservedElements } from './observation';
import { OBSERVATION_SCHEMA, type ActionResult, type BrowserCommand } from './protocol';

export type ObservationEngine = 'standard' | 'advanced';
type ObserveCommand = Extract<BrowserCommand, { action: 'observe' }>;

export interface ObservedPage extends ObservedElements {
  url: string;
  title: string;
}

export async function stateHash(engine: ObservationEngine, page: ObservedPage): Promise<string> {
  const state = [
    OBSERVATION_SCHEMA,
    engine,
    page.url,
    page.title,
    page.truncated,
    page.elements.map((el) => [el.role, el.name, el.enabled, el.editable, el.sensitive, el.value ?? null, el.checked ?? null, el.group ?? null, el.frame ?? null, el.hints ?? []]),
  ];
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(state)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function buildObservation(input: { command: ObserveCommand; tab: string; generation: number; origin: string; engine: ObservationEngine; page: ObservedPage }): Promise<ActionResult['observe']> {
  const { command, page } = input;
  return {
    schema: OBSERVATION_SCHEMA,
    binding: { device_id: command.device_id, grant_id: command.grant_id, agent_id: command.agent_id, tab: input.tab },
    tab: input.tab,
    url: page.url,
    origin: input.origin,
    title: page.title,
    generation: input.generation,
    engine: input.engine,
    state_hash: await stateHash(input.engine, page),
    elements: page.elements,
    truncated: page.truncated,
    frames: page.frames,
  };
}
