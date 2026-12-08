/**
 * The workflow recorder as the side panel shows it: idle, recording one tab, or reviewing what was
 * recorded. Everything lives in this hook's memory; closing the panel, turning the recorder off or
 * choosing another workspace discards it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { browser } from 'wxt/browser';
import type { RecordedStep } from '@/protocol/browser-recipes';
import { originPermissionPattern } from '@/shared/origin';
import { shareableOrigin, type ActiveTab } from '../browser/use-active-tab';
import { withStep } from './recorded-steps';
import { RecorderSession, type RecorderApi, type RecorderEnd } from './recorder-session';

export type RecorderPhase = 'idle' | 'recording' | 'review';

export interface RecorderState {
  phase: RecorderPhase;
  /** The origin being recorded or reviewed. */
  origin: string | null;
  steps: RecordedStep[];
  /** How many uses were left out because the field was sensitive or the control had no name. */
  skipped: number;
  /** Why the last recording ended or did not start, when it was not the person's Stop. */
  notice: Exclude<RecorderEnd, 'stopped'> | 'denied' | 'full' | null;
}

export interface RecorderControls extends RecorderState {
  /** The origin of the tab in front when it can be recorded. */
  available: string | null;
  start(): Promise<void>;
  stop(): void;
  remove(index: number): void;
  rename(index: number, param: string): void;
  discard(): void;
}

/** When the recorder may run at all, and what a recording belongs to. */
export interface RecorderGate {
  /** The same condition that shows the recorder, with its Stop button, in the panel. */
  enabled: boolean;
  /** The workspace a recording is made for; its steps are never carried to another one. */
  scope: string | undefined;
}

const IDLE: RecorderState = { phase: 'idle', origin: null, steps: [], skipped: 0, notice: null };

export function useRecorder(tab: ActiveTab | null, gate: RecorderGate, api?: RecorderApi): RecorderControls {
  const [state, setState] = useState<RecorderState>(IDLE);
  const session = useRef<RecorderSession | null>(null);
  /** Counts the times the recorder was shut; a start that began before the last one opens nothing. */
  const shuts = useRef(0);
  const available = shareableOrigin(tab);
  const owner = gate.enabled && gate.scope ? gate.scope : null;

  // A recording never outlives its Stop button or its workspace: the recorder being turned off or
  // hidden, another workspace being chosen, and the panel closing each end it and drop its steps.
  // Leaving no owner ends nothing: there was no recording then, and a Record pressed after the
  // render that gave an owner but before its effects ran belongs to that owner.
  useEffect(() => {
    if (!owner) return;
    return () => {
      shuts.current += 1;
      session.current?.stop();
      session.current = null;
      setState(IDLE);
    };
  }, [owner]);

  const start = useCallback(async () => {
    if (!owner || !tab || !available || session.current) return;
    const shutsAtStart = shuts.current;
    // First await in the click: Chrome shows its site access prompt only during a user gesture.
    const granted = await browser.permissions.request({ origins: [originPermissionPattern(available)] }).catch(() => false);
    // Turned off, or another workspace, while Chrome was asking: nothing is listened to.
    if (shuts.current !== shutsAtStart) return;
    if (!granted) return setState({ ...IDLE, notice: 'denied' });
    const recording = new RecorderSession(
      tab.id,
      available,
      {
        step: (step) =>
          setState((current) => {
            if (current.phase !== 'recording') return current;
            const steps = withStep(current.steps, step);
            if (steps) return { ...current, steps };
            // Full: what was recorded so far is kept for review.
            queueMicrotask(() => recording.stop());
            return { ...current, notice: 'full' };
          }),
        skipped: () => setState((current) => (current.phase === 'recording' ? { ...current, skipped: current.skipped + 1 } : current)),
        ended: (reason) => {
          if (session.current === recording) session.current = null;
          setState((current) => {
            if (current.phase !== 'recording') return current;
            const notice = reason === 'stopped' ? current.notice : reason;
            return current.steps.length ? { ...current, phase: 'review', notice } : { ...IDLE, notice };
          });
        },
      },
      api,
    );
    session.current = recording;
    setState({ phase: 'recording', origin: available, steps: [], skipped: 0, notice: null });
    await recording.start();
  }, [owner, tab, available, api]);

  const stop = useCallback(() => session.current?.stop(), []);
  const remove = useCallback((index: number) => setState((current) => ({ ...current, steps: current.steps.filter((_, at) => at !== index) })), []);
  const rename = useCallback(
    (index: number, param: string) => setState((current) => ({ ...current, steps: current.steps.map((step, at) => (at === index && step.action !== 'click' ? { ...step, param } : step)) })),
    [],
  );
  const discard = useCallback(() => {
    session.current?.stop();
    session.current = null;
    setState(IDLE);
  }, []);

  return { ...state, available, start, stop, remove, rename, discard };
}
