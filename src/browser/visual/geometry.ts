/**
 * The geometry of one screenshot capture, as pure arithmetic: how the pixels of the image the
 * Gateway gets relate to the pixels Chrome captured and to the CSS pixels of the viewport, and how
 * a box somebody drew on that image is matched against the elements a snapshot already named.
 *
 * Three coordinate spaces, all with their origin at the top left of the visible viewport:
 *
 * - image: the JPEG that is sent (it may be a downscaled copy);
 * - source: the PNG Chrome captured, `image / scale`;
 * - CSS: what `DOM.getContentQuads` and the hit test use, `source / pixelRatio`.
 *
 * A box that arrives over the wire is untrusted: it is checked here and only ever compared with
 * boxes measured locally. It never becomes a coordinate that is clicked.
 */

export interface Size {
  width: number;
  height: number;
}

/** Edges of a rectangle. As fractions of an image: 0 is its left or top edge, 1 its right or bottom edge. */
export interface EdgeBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** A rectangle in whole pixels. */
export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The visible viewport at one moment, in CSS pixels, as Chrome reports it. */
export interface ViewportMetrics {
  width: number;
  height: number;
  /** How far the page is scrolled. */
  scrollX: number;
  scrollY: number;
  /** Pinch zoom; absent when Chrome did not say. */
  pageScale?: number;
  /** Browser zoom of the tab (1.25 at 125%); absent when Chrome did not say. */
  zoom?: number;
  /** The same viewport in device pixels; absent when Chrome did not say. */
  deviceWidth?: number;
  deviceHeight?: number;
}

/** A box must overlap one element at least this much (intersection over union) to name it. */
export const VISUAL_MIN_IOU = 0.5;
/** ...and overlap it this much more than any other element, or the hint is ambiguous. */
export const VISUAL_MIN_MARGIN = 0.2;
/** How long a capture can be resolved against. */
export const CAPTURE_TTL_MS = 60_000;
/** The widest scrollbar, in CSS pixels, the captured image may show next to the viewport. */
const SCROLLBAR_MAX = 32;
/** How far the two axes of a ratio may differ (the viewport sizes they come from are whole numbers). */
const RATIO_TOLERANCE = 0.01;

const positive = (value: number | undefined): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Finite, inside the image and ordered: left of right, top above bottom. */
export function isNormalizedBox(box: EdgeBox): boolean {
  const edges = [box.left, box.top, box.right, box.bottom];
  return edges.every((edge) => typeof edge === 'number' && Number.isFinite(edge) && edge >= 0 && edge <= 1) && box.left < box.right && box.top < box.bottom;
}

function axisRatio(source: number, css: number, device: number | undefined): number | null {
  if (!positive(source) || !positive(css)) return null;
  if (device === undefined) return source / css;
  if (!positive(device)) return null;
  const ratio = device / css;
  // The image shows the viewport and, at most, a scrollbar next to it.
  const extra = source - device;
  return extra >= -1 && extra <= SCROLLBAR_MAX * ratio + 1 ? ratio : null;
}

/**
 * Captured pixels per CSS pixel, measured: from the viewport Chrome reports in device pixels,
 * cross-checked against the captured image, or from the image alone when Chrome reports no device
 * size (then both axes must agree, which they do not once a scrollbar is in the picture). Null when
 * it cannot be measured; nothing is assumed in that case.
 */
export function measurePixelRatio(source: Size, view: ViewportMetrics): { x: number; y: number } | null {
  const x = axisRatio(source.width, view.width, view.deviceWidth);
  const y = axisRatio(source.height, view.height, view.deviceHeight);
  if (x === null || y === null) return null;
  return Math.abs(x - y) <= RATIO_TOLERANCE * Math.max(x, y) ? { x, y } : null;
}

/** The viewport can carry a capture's geometry: it has a size and is not pinch-zoomed. */
export function isPlainViewport(view: ViewportMetrics): boolean {
  return positive(view.width) && positive(view.height) && Number.isFinite(view.scrollX) && Number.isFinite(view.scrollY) && (view.pageScale === undefined || view.pageScale === 1);
}

/** Nothing about the viewport moved: same size, scroll position, pinch zoom and browser zoom. */
export function sameViewport(a: ViewportMetrics, b: ViewportMetrics): boolean {
  return a.width === b.width && a.height === b.height && a.scrollX === b.scrollX && a.scrollY === b.scrollY && a.pageScale === b.pageScale && a.zoom === b.zoom;
}

/** A box given as fractions of the image, in pixels of that image. */
export function toImagePixels(box: EdgeBox, image: Size): EdgeBox {
  return { left: box.left * image.width, top: box.top * image.height, right: box.right * image.width, bottom: box.bottom * image.height };
}

/** Image pixels to CSS pixels of the viewport: undo the downscale, then the pixel ratio. */
export function imageToCss(box: EdgeBox, image: Size, source: Size, pixelRatio: { x: number; y: number }): EdgeBox {
  const scaleX = image.width / source.width;
  const scaleY = image.height / source.height;
  return {
    left: box.left / scaleX / pixelRatio.x,
    top: box.top / scaleY / pixelRatio.y,
    right: box.right / scaleX / pixelRatio.x,
    bottom: box.bottom / scaleY / pixelRatio.y,
  };
}

/** CSS pixels of the viewport as fractions of the image, clipped to it. Null when nothing of the box is in the image. */
export function cssToNormalized(box: EdgeBox, source: Size, pixelRatio: { x: number; y: number }): EdgeBox | null {
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  const round = (value: number) => Math.round(value * 10_000) / 10_000;
  const normalized = {
    left: round(clamp((box.left * pixelRatio.x) / source.width)),
    top: round(clamp((box.top * pixelRatio.y) / source.height)),
    right: round(clamp((box.right * pixelRatio.x) / source.width)),
    bottom: round(clamp((box.bottom * pixelRatio.y) / source.height)),
  };
  return normalized.left < normalized.right && normalized.top < normalized.bottom ? normalized : null;
}

/** The box around a node's quads (`DOM.getContentQuads`, CSS pixels). Null when it has no area. */
export function quadsBounds(quads: number[][]): EdgeBox | null {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const quad of quads) {
    if (quad.length < 8) continue;
    xs.push(quad[0] as number, quad[2] as number, quad[4] as number, quad[6] as number);
    ys.push(quad[1] as number, quad[3] as number, quad[5] as number, quad[7] as number);
  }
  if (xs.length === 0 || ![...xs, ...ys].every(Number.isFinite)) return null;
  const box = { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
  return box.right > box.left && box.bottom > box.top ? box : null;
}

/** The part of a box inside a viewport of this size. Null when none of it is. */
export function clipBox(box: EdgeBox, size: Size): EdgeBox | null {
  const clipped = { left: Math.max(0, box.left), top: Math.max(0, box.top), right: Math.min(size.width, box.right), bottom: Math.min(size.height, box.bottom) };
  return clipped.right > clipped.left && clipped.bottom > clipped.top ? clipped : null;
}

const area = (box: EdgeBox): number => Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);

function overlap(a: EdgeBox, b: EdgeBox): number {
  return area({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
}

/** Intersection over union of two boxes in the same space: 1 for the same box, 0 for boxes apart. */
export function iou(a: EdgeBox, b: EdgeBox): number {
  const shared = overlap(a, b);
  const union = area(a) + area(b) - shared;
  return union > 0 ? shared / union : 0;
}

/** The box touches one of the blacked-out rectangles (both in image pixels). */
export function touchesMask(box: EdgeBox, masks: readonly PixelRect[]): boolean {
  return masks.some((mask) => overlap(box, { left: mask.x, top: mask.y, right: mask.x + mask.width, bottom: mask.y + mask.height }) > 0);
}

export type TargetPick = { outcome: 'resolved'; ref: string } | { outcome: 'no_target' | 'ambiguous' };

/**
 * The one element a box names, among elements that already have a ref: it must overlap the box by
 * at least `VISUAL_MIN_IOU` and lead every other element by `VISUAL_MIN_MARGIN`. A box that fits
 * nothing well enough names nothing; one that fits two elements about equally is ambiguous. There
 * is no "closest" answer.
 */
export function pickTarget(box: EdgeBox, candidates: ReadonlyArray<{ ref: string; box: EdgeBox }>): TargetPick {
  const scored = candidates.map((candidate) => ({ ref: candidate.ref, score: iou(box, candidate.box) })).sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best || best.score < VISUAL_MIN_IOU) return { outcome: 'no_target' };
  const runnerUp = scored[1];
  if (runnerUp && best.score - runnerUp.score < VISUAL_MIN_MARGIN) return { outcome: 'ambiguous' };
  return { outcome: 'resolved', ref: best.ref };
}
