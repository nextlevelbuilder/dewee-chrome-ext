/**
 * Whether a document offers WebMCP tools (`document.modelContext`). One rule for the WebMCP runner
 * (webmcp.ts) and for the page script that reports `webmcp_available` after `open` and `navigate`,
 * so the passive flag never disagrees with what `webmcp_discover` would then find. No imports: it
 * is bundled into both page scripts.
 */
export function hasModelContext(doc: Document): boolean {
  const context = (doc as Document & { modelContext?: { getTools?: unknown } }).modelContext;
  return Boolean(context && typeof context === 'object' && typeof context.getTools === 'function');
}
