import { overlayRun } from '@/browser/indicator/overlay';
import { registerRuntime } from '@/browser/page-runtime';

// Loaded on demand by the service worker (never listed in the manifest, not web accessible).
export default defineUnlistedScript(() => {
  registerRuntime('overlay', overlayRun);
});
