/** The golden `quick/run` fixtures (tests/contract-fixtures/quick-run-v1), read as the client reads a stream. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RawSseFrame } from '../../../src/protocol/chat-events';
import { mapQuickFrame, type QuickRunEvent } from '../../../src/protocol/quick-run';
import { SseParser } from '../../../src/protocol/sse-reader';

const DIR = join(__dirname, '../../contract-fixtures/quick-run-v1');

/** The raw text of one recorded stream. */
export const streamText = (name: string): string => readFileSync(join(DIR, 'streams', `${name}.sse`), 'utf8');
export const streamFrames = (name: string): RawSseFrame[] => new SseParser().push(streamText(name));
/** The events the client yields for one recorded stream; frames outside the contract are gone. */
export const streamEvents = (name: string): QuickRunEvent[] => streamFrames(name).map(mapQuickFrame).filter((event): event is QuickRunEvent => event !== null);
export const requestFixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(DIR, 'requests', `${name}.json`), 'utf8')) as Record<string, unknown>;

export const STREAM_NAMES = [
  'generate',
  'generate-guard-suspicious',
  'generate-model-failed',
  'decision-slop-detect',
  'decision-partial',
  'decision-questions',
  'decision-unavailable',
  'memorize',
  'memorize-injection-stopped',
  'memorize-failed',
  'issue-shape-generate',
  'issue-shape-decision',
] as const;
