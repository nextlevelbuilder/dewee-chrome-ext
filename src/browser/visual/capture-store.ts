/**
 * The captures a box can still be resolved against: for each tab, the geometry of its latest
 * screenshot and what it was bound to (grant, agent, snapshot generation, origin). Held in the
 * service worker's memory only, so a restarted worker knows no capture and every old id fails.
 * No pixels, no page text and no element names are kept: the image itself is gone once it is sent.
 */
import type { ScreenshotGeometry } from '../adapters/page-driver';
import type { Capture } from '../protocol';

export interface CaptureRecord {
  id: string;
  tabId: number;
  grantId: string;
  agentId: string;
  generation: number;
  origin: string;
  /** When it was taken, in milliseconds. */
  capturedAt: number;
  geometry: Omit<ScreenshotGeometry, 'digest' | 'refs'>;
}

export class CaptureStore {
  private readonly byTab = new Map<number, CaptureRecord>();

  /** A new capture of a tab replaces the one before: only the latest picture can be resolved against. */
  put(record: CaptureRecord): void {
    this.byTab.set(record.tabId, record);
  }

  get(tabId: number): CaptureRecord | undefined {
    return this.byTab.get(tabId);
  }

  /** The tab navigated, closed or left its grant. */
  drop(tabId: number): void {
    this.byTab.delete(tabId);
  }

  /** Pause, Stop, a dropped connection or another profile: nothing captured before applies after. */
  clear(): void {
    this.byTab.clear();
  }
}

/** The capture as the screenshot result carries it (see `captureSchema`). */
export function captureResult(record: CaptureRecord, geometry: ScreenshotGeometry): Capture {
  const { source, image, view, pixelRatio, masks, refs } = geometry;
  return {
    id: record.id,
    digest: geometry.digest,
    captured_at: new Date(record.capturedAt).toISOString(),
    grant_id: record.grantId,
    generation: record.generation,
    origin: record.origin,
    source,
    image,
    scale: { x: image.width / source.width, y: image.height / source.height },
    viewport: { width: view.width, height: view.height },
    scroll: { x: view.scrollX, y: view.scrollY },
    pixel_ratio: pixelRatio,
    ...(view.pageScale !== undefined ? { page_scale: view.pageScale } : {}),
    ...(view.zoom !== undefined ? { zoom: view.zoom } : {}),
    masks,
    ...(refs ? { refs } : {}),
  };
}
