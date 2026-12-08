import { installRecorder } from '@/browser/recipes/recorder-page';

// Loaded on demand by the side panel when the person presses Record (never listed in the manifest, not web accessible).
export default defineUnlistedScript(() => {
  installRecorder();
});
