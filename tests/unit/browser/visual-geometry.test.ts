import { fitScreenshotStep, quadsToRects, scaledRects, scaledSize, sha256Hex, type ImageCodec } from '@/browser/adapters/cdp/screenshot';
import type { ScreenshotGeometry } from '@/browser/adapters/page-driver';
import { actionResultSchemas } from '@/browser/protocol';
import { CaptureStore, captureResult, type CaptureRecord } from '@/browser/visual/capture-store';
import {
  clipBox,
  cssToNormalized,
  imageToCss,
  iou,
  isNormalizedBox,
  isPlainViewport,
  measurePixelRatio,
  pickTarget,
  quadsBounds,
  sameViewport,
  toImagePixels,
  touchesMask,
  VISUAL_MIN_IOU,
  VISUAL_MIN_MARGIN,
  type EdgeBox,
  type ViewportMetrics,
} from '@/browser/visual/geometry';
import { AGENT_ID, GRANT_ID, NOW, ORIGIN } from './fixtures';

const view = (overrides: Partial<ViewportMetrics> = {}): ViewportMetrics => ({ width: 800, height: 600, scrollX: 0, scrollY: 0, ...overrides });
const box = (left: number, top: number, right: number, bottom: number): EdgeBox => ({ left, top, right, bottom });

describe('visual geometry: the box that arrives', () => {
  it('accepts a box inside the image with ordered edges', () => {
    expect(isNormalizedBox(box(0, 0, 1, 1))).toBe(true);
    expect(isNormalizedBox(box(0.1, 0.2, 0.3, 0.4))).toBe(true);
  });

  it.each([
    ['NaN', box(Number.NaN, 0, 1, 1)],
    ['Infinity', box(0, 0, Number.POSITIVE_INFINITY, 1)],
    ['negative', box(-0.1, 0, 1, 1)],
    ['past the image', box(0, 0, 1.01, 1)],
    ['inverted', box(0.6, 0.2, 0.4, 0.8)],
    ['upside down', box(0.2, 0.8, 0.4, 0.6)],
    ['no width', box(0.5, 0.2, 0.5, 0.8)],
    ['no height', box(0.2, 0.5, 0.8, 0.5)],
  ])('refuses a %s box', (_name, bad) => {
    expect(isNormalizedBox(bad)).toBe(false);
  });

  it('refuses edges that are not numbers', () => {
    expect(isNormalizedBox({ left: '0', top: 0, right: 1, bottom: 1 } as unknown as EdgeBox)).toBe(false);
    expect(isNormalizedBox({ left: 0, top: 0, right: 1 } as unknown as EdgeBox)).toBe(false);
  });
});

describe('visual geometry: pixel ratio', () => {
  it('measures it from the device viewport at density 1 and 2', () => {
    expect(measurePixelRatio({ width: 800, height: 600 }, view({ deviceWidth: 800, deviceHeight: 600 }))).toEqual({ x: 1, y: 1 });
    expect(measurePixelRatio({ width: 1600, height: 1200 }, view({ deviceWidth: 1600, deviceHeight: 1200 }))).toEqual({ x: 2, y: 2 });
  });

  it('measures browser zoom: 125% on a density 1 screen shows fewer CSS pixels in the same image', () => {
    expect(measurePixelRatio({ width: 800, height: 600 }, view({ width: 640, height: 480, zoom: 1.25, deviceWidth: 800, deviceHeight: 600 }))).toEqual({ x: 1.25, y: 1.25 });
  });

  it('does not take a scrollbar in the picture for more pixels per CSS pixel', () => {
    // 15 CSS px of scrollbar at density 2: the image is 30 px wider than the viewport Chrome reports.
    expect(measurePixelRatio({ width: 1600, height: 1200 }, view({ width: 785, deviceWidth: 1570, deviceHeight: 1200 }))).toEqual({ x: 2, y: 2 });
  });

  it('falls back to the image when Chrome reports no device viewport, and only when both axes agree', () => {
    expect(measurePixelRatio({ width: 1600, height: 1200 }, view())).toEqual({ x: 2, y: 2 });
    // A scrollbar makes the axes disagree: nothing is assumed.
    expect(measurePixelRatio({ width: 1600, height: 1200 }, view({ width: 785 }))).toBeNull();
  });

  it('measures nothing when the image is not the viewport Chrome reports', () => {
    expect(measurePixelRatio({ width: 3000, height: 1200 }, view({ deviceWidth: 1600, deviceHeight: 1200 }))).toBeNull();
    expect(measurePixelRatio({ width: 1400, height: 1200 }, view({ deviceWidth: 1600, deviceHeight: 1200 }))).toBeNull();
    expect(measurePixelRatio({ width: 0, height: 0 }, view())).toBeNull();
    expect(measurePixelRatio({ width: 1600, height: 1200 }, view({ width: 0 }))).toBeNull();
    expect(measurePixelRatio({ width: 1600, height: 1200 }, view({ deviceWidth: Number.NaN, deviceHeight: 1200 }))).toBeNull();
  });
});

describe('visual geometry: viewports', () => {
  it('carries geometry only without pinch zoom', () => {
    expect(isPlainViewport(view())).toBe(true);
    expect(isPlainViewport(view({ pageScale: 1, zoom: 1.5 }))).toBe(true);
    expect(isPlainViewport(view({ pageScale: 1.4 }))).toBe(false);
    expect(isPlainViewport(view({ width: 0 }))).toBe(false);
    expect(isPlainViewport(view({ scrollY: Number.NaN }))).toBe(false);
  });

  it.each([
    ['scrolled', { scrollY: 40 }],
    ['scrolled sideways', { scrollX: 1 }],
    ['resized', { width: 801 }],
    ['pinch-zoomed', { pageScale: 1.2 }],
    ['zoomed', { zoom: 1.1 }],
  ] as const)('tells a %s viewport from the captured one', (_name, change) => {
    const captured = view({ pageScale: 1, zoom: 1 });
    expect(sameViewport(captured, { ...captured })).toBe(true);
    expect(sameViewport(captured, { ...captured, ...change })).toBe(false);
  });
});

describe('visual geometry: between image, source and CSS pixels', () => {
  it('maps a box of a full-size capture at density 2', () => {
    const image = { width: 1600, height: 1200 };
    const pixels = toImagePixels(box(0.25, 0.5, 0.5, 0.75), image);
    expect(pixels).toEqual(box(400, 600, 800, 900));
    expect(imageToCss(pixels, image, image, { x: 2, y: 2 })).toEqual(box(200, 300, 400, 450));
  });

  it('undoes a downscale: the same fractions name the same CSS pixels', () => {
    const source = { width: 1600, height: 1200 };
    const image = { width: 800, height: 600 };
    expect(imageToCss(toImagePixels(box(0.25, 0.5, 0.5, 0.75), image), image, source, { x: 2, y: 2 })).toEqual(box(200, 300, 400, 450));
  });

  it('maps under browser zoom', () => {
    const image = { width: 800, height: 600 };
    expect(imageToCss(toImagePixels(box(0.5, 0.5, 1, 1), image), image, image, { x: 1.25, y: 1.25 })).toEqual(box(320, 240, 640, 480));
  });

  it('goes back from CSS pixels to fractions, clipped to the image', () => {
    const source = { width: 1600, height: 1200 };
    expect(cssToNormalized(box(200, 300, 400, 450), source, { x: 2, y: 2 })).toEqual(box(0.25, 0.5, 0.5, 0.75));
    expect(cssToNormalized(box(-50, -50, 400, 300), source, { x: 2, y: 2 })).toEqual(box(0, 0, 0.5, 0.5));
    expect(cssToNormalized(box(900, 100, 950, 200), source, { x: 2, y: 2 })).toBeNull();
  });

  it('round-trips a box through both directions', () => {
    const source = { width: 1570, height: 1200 };
    const ratio = { x: 2, y: 2 };
    const css = box(10, 140, 110, 150);
    const normalized = cssToNormalized(css, source, ratio) as EdgeBox;
    const back = imageToCss(toImagePixels(normalized, source), source, source, ratio);
    for (const edge of ['left', 'top', 'right', 'bottom'] as const) expect(back[edge]).toBeCloseTo(css[edge], 0);
  });
});

describe('visual geometry: element boxes', () => {
  it('bounds the quads of a node and ignores what is not a quad', () => {
    expect(quadsBounds([[10, 140, 110, 140, 110, 150, 10, 150]])).toEqual(box(10, 140, 110, 150));
    expect(
      quadsBounds([
        [10, 10, 20, 10, 20, 20, 10, 20],
        [30, 5, 60, 5, 60, 40, 30, 40],
      ]),
    ).toEqual(box(10, 5, 60, 40));
    expect(quadsBounds([[1, 2, 3]])).toBeNull();
    expect(quadsBounds([])).toBeNull();
    expect(quadsBounds([[5, 5, 5, 5, 5, 5, 5, 5]])).toBeNull();
    expect(quadsBounds([[Number.NaN, 0, 10, 0, 10, 10, 0, 10]])).toBeNull();
  });

  it('keeps the part of a box on screen', () => {
    expect(clipBox(box(-10, 590, 100, 700), { width: 800, height: 600 })).toEqual(box(0, 590, 100, 600));
    expect(clipBox(box(10, 700, 100, 720), { width: 800, height: 600 })).toBeNull();
  });

  it('scores overlap as intersection over union', () => {
    expect(iou(box(0, 0, 10, 10), box(0, 0, 10, 10))).toBe(1);
    expect(iou(box(0, 0, 10, 10), box(20, 20, 30, 30))).toBe(0);
    expect(iou(box(0, 0, 10, 10), box(5, 0, 15, 10))).toBeCloseTo(1 / 3);
    expect(iou(box(0, 0, 0, 0), box(0, 0, 0, 0))).toBe(0);
  });

  it('finds a box on a blacked-out rectangle, and one only next to it', () => {
    const masks = [{ x: 16, y: 236, width: 208, height: 28 }];
    expect(touchesMask(box(200, 250, 300, 260), masks)).toBe(true);
    expect(touchesMask(box(224, 236, 300, 264), masks)).toBe(false);
    expect(touchesMask(box(16, 264, 224, 300), masks)).toBe(false);
    expect(touchesMask(box(0, 0, 10, 10), [])).toBe(false);
  });
});

describe('visual geometry: which element a box names', () => {
  const next = { ref: 'e3', box: box(10, 140, 110, 150) };
  const email = { ref: 'e1', box: box(10, 100, 110, 110) };

  it('names the one element the box fits', () => {
    expect(pickTarget(box(12, 141, 108, 150), [email, next])).toEqual({ outcome: 'resolved', ref: 'e3' });
  });

  it('names nothing for a box over empty space or one that only grazes an element', () => {
    expect(pickTarget(box(300, 300, 400, 320), [email, next])).toEqual({ outcome: 'no_target' });
    expect(pickTarget(box(100, 140, 200, 150), [email, next])).toEqual({ outcome: 'no_target' });
    expect(pickTarget(box(10, 140, 110, 150), [])).toEqual({ outcome: 'no_target' });
  });

  it('is ambiguous between two elements in about the same place', () => {
    const overlay = { ref: 'e9', box: box(10, 140, 110, 151) };
    expect(pickTarget(box(10, 140, 110, 150), [next, overlay])).toEqual({ outcome: 'ambiguous' });
  });

  it('holds the thresholds: just enough overlap and lead resolve, just short of either does not', () => {
    // Same height, the box shifted right: IoU = (100 - d) / (100 + d).
    const shifted = (d: number) => box(10 + d, 140, 110 + d, 150);
    expect(iou(shifted(33), next.box)).toBeGreaterThan(VISUAL_MIN_IOU);
    expect(pickTarget(shifted(33), [next])).toEqual({ outcome: 'resolved', ref: 'e3' });
    expect(iou(shifted(34), next.box)).toBeLessThan(VISUAL_MIN_IOU);
    expect(pickTarget(shifted(34), [next])).toEqual({ outcome: 'no_target' });

    const hint = box(10, 140, 110, 150);
    // A neighbour whose overlap trails by less than the margin makes the hint ambiguous.
    const near = { ref: 'e8', box: box(10, 140, 110, 152) };
    expect(1 - iou(hint, near.box)).toBeLessThan(VISUAL_MIN_MARGIN);
    expect(pickTarget(hint, [next, near])).toEqual({ outcome: 'ambiguous' });
    const far = { ref: 'e8', box: box(10, 140, 110, 160) };
    expect(1 - iou(hint, far.box)).toBeGreaterThan(VISUAL_MIN_MARGIN);
    expect(pickTarget(hint, [next, far])).toEqual({ outcome: 'resolved', ref: 'e3' });
  });
});

describe('screenshot helpers for geometry', () => {
  const codec = (size: (scale: number) => number): ImageCodec => ({
    decode: async () => ({ width: 1601, height: 1199 }),
    encode: async (_image, { scale }) => new Uint8Array(size(scale)),
  });

  it('reports the step that fitted and the size of the encoded image', async () => {
    const image = { width: 1601, height: 1199 };
    await expect(fitScreenshotStep(codec(() => 100), image, [], 1000)).resolves.toMatchObject({ scale: 1, quality: 0.8, width: 1601, height: 1199 });
    // Too large until it is halved: the size is rounded as the codec rounds its canvas.
    const half = await fitScreenshotStep(codec((scale) => (scale > 0.5 ? 2000 : 100)), image, [], 1000);
    expect(half).toMatchObject({ scale: 0.5, quality: 0.6, ...scaledSize(image, 0.5) });
    expect(scaledSize(image, 0.5)).toEqual({ width: 801, height: 600 });
    await expect(fitScreenshotStep(codec(() => 2000), image, [], 1000)).resolves.toBeNull();
    expect(scaledSize({ width: 1, height: 1 }, 0.25)).toEqual({ width: 1, height: 1 });
  });

  it('places the black boxes with one ratio per axis', () => {
    expect(quadsToRects([[10, 10, 50, 10, 50, 30, 10, 30]], { x: 2, y: 2 }, { width: 1000, height: 1000 })).toEqual([{ x: 16, y: 16, width: 88, height: 48 }]);
    expect(quadsToRects([[10, 10, 50, 10, 50, 30, 10, 30]], { x: 1.25, y: 1.25 }, { width: 1000, height: 1000 })).toEqual([{ x: 10, y: 10, width: 55, height: 30 }]);
  });

  it('reports the black boxes in pixels of the encoded image, never smaller than what was filled', () => {
    const size = { width: 800, height: 600 };
    expect(scaledRects([{ x: 16, y: 236, width: 208, height: 28 }], 1, { width: 1600, height: 1200 })).toEqual([{ x: 16, y: 236, width: 208, height: 28 }]);
    expect(scaledRects([{ x: 16, y: 236, width: 208, height: 28 }], 0.5, size)).toEqual([{ x: 8, y: 118, width: 104, height: 14 }]);
    // Odd edges grow outward to whole pixels.
    expect(scaledRects([{ x: 15, y: 235, width: 207, height: 27 }], 0.5, size)).toEqual([{ x: 7, y: 117, width: 105, height: 15 }]);
    // Clipped to the image; one that leaves it is dropped.
    expect(scaledRects([{ x: 1500, y: 1100, width: 200, height: 200 }], 0.5, size)).toEqual([{ x: 750, y: 550, width: 50, height: 50 }]);
    expect(scaledRects([{ x: 1700, y: 0, width: 10, height: 10 }], 0.5, size)).toEqual([]);
  });

  it('names the exact bytes by their SHA-256', async () => {
    await expect(sha256Hex(new TextEncoder().encode('abc'))).resolves.toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    await expect(sha256Hex(new Uint8Array())).resolves.toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

describe('capture store', () => {
  const geometry: ScreenshotGeometry = {
    digest: 'a'.repeat(64),
    source: { width: 1600, height: 1200 },
    image: { width: 800, height: 600 },
    view: view({ scrollY: 120, pageScale: 1, zoom: 1, deviceWidth: 1600, deviceHeight: 1200 }),
    pixelRatio: { x: 2, y: 2 },
    masks: [{ x: 8, y: 118, width: 104, height: 14 }],
    refs: [{ ref: 'e3', box: box(0.0125, 0.2333, 0.1375, 0.25) }],
  };
  const record = (overrides: Partial<CaptureRecord> = {}): CaptureRecord => {
    const { source, image, view: at, pixelRatio, masks } = geometry;
    return { id: '66666666-6666-4666-8666-666666666666', tabId: 7, grantId: GRANT_ID, agentId: AGENT_ID, generation: 3, origin: ORIGIN, capturedAt: NOW, geometry: { source, image, view: at, pixelRatio, masks }, ...overrides };
  };

  it('keeps only the latest capture of a tab, and forgets on drop and clear', () => {
    const store = new CaptureStore();
    const first = record();
    const second = record({ id: '77777777-7777-4777-8777-777777777777' });
    store.put(first);
    store.put(second);
    store.put(record({ tabId: 8 }));
    expect(store.get(7)).toBe(second);
    store.drop(7);
    expect(store.get(7)).toBeUndefined();
    expect(store.get(8)).toBeDefined();
    store.clear();
    expect(store.get(8)).toBeUndefined();
  });

  it('holds measurements only: no digest, no ref boxes, nothing of the page', () => {
    expect(Object.keys(record().geometry).sort()).toEqual(['image', 'masks', 'pixelRatio', 'source', 'view']);
  });

  it('writes the capture the screenshot result carries', () => {
    const capture = captureResult(record(), geometry);
    expect(capture).toEqual({
      id: '66666666-6666-4666-8666-666666666666',
      digest: 'a'.repeat(64),
      captured_at: new Date(NOW).toISOString(),
      grant_id: GRANT_ID,
      generation: 3,
      origin: ORIGIN,
      source: { width: 1600, height: 1200 },
      image: { width: 800, height: 600 },
      scale: { x: 0.5, y: 0.5 },
      viewport: { width: 800, height: 600 },
      scroll: { x: 0, y: 120 },
      pixel_ratio: { x: 2, y: 2 },
      page_scale: 1,
      zoom: 1,
      masks: [{ x: 8, y: 118, width: 104, height: 14 }],
      refs: [{ ref: 'e3', box: box(0.0125, 0.2333, 0.1375, 0.25) }],
    });
    const result = { tab: 't1', url: `${ORIGIN}/cart`, mime: 'image/jpeg', data_base64: '/9j/AAAA', capture };
    expect(actionResultSchemas.screenshot.safeParse(result).success).toBe(true);
  });

  it('leaves out what Chrome did not report', () => {
    const { refs: _refs, ...bare } = geometry;
    const capture = captureResult(record(), { ...bare, view: view() });
    expect(capture).not.toHaveProperty('refs');
    expect(capture).not.toHaveProperty('page_scale');
    expect(capture).not.toHaveProperty('zoom');
  });
});
