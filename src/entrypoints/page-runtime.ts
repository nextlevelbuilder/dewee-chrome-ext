import { registerRuntime } from '@/browser/page-runtime';
import { pageRun, type PageRequest } from '@/browser/snapshot';

// Loaded on demand by the service worker (never listed in the manifest, not web accessible).
export default defineUnlistedScript(() => {
  registerRuntime<PageRequest>('page', pageRun);
});
