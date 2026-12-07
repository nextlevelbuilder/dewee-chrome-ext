import { registerRuntime } from '@/browser/page-runtime';
import { webmcpRun } from '@/browser/webmcp';

// Loaded on demand by the service worker (never listed in the manifest, not web accessible).
export default defineUnlistedScript(() => {
  registerRuntime('webmcp', webmcpRun);
});
