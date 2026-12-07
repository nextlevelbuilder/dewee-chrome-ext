import { registerRuntime } from '@/browser/page-runtime';
import { pageContextRun } from '@/page-context/extract';

// Loaded on demand by the side panel into the tab in front (never listed in the manifest, not web accessible).
export default defineUnlistedScript(() => {
  registerRuntime('context', pageContextRun);
});
