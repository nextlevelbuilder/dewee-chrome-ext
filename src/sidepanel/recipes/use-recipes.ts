/**
 * The workspace's browser recipes, for the composer's `/` list. Loaded only from a server that
 * lists the recipe contract; the list is filtered by the front tab's site here, so asking for it
 * does not tell the server which page the person is on.
 */
import { useCallback, useEffect, useState } from 'react';
import type { DeweeClient } from '@/api/dewee-client';
import type { RecipeSummary } from '@/protocol/browser-recipes';

export interface RecipesState {
  recipes: RecipeSummary[];
  reload(): void;
}

export function useRecipes(client: DeweeClient, workspaceId: string | undefined, supported: boolean): RecipesState {
  const [loaded, setLoaded] = useState<{ scope: string; recipes: RecipeSummary[] } | null>(null);
  const [nonce, setNonce] = useState(0);
  const scope = supported && workspaceId ? workspaceId : '';
  useEffect(() => {
    if (!scope) return;
    let live = true;
    client.browserRecipes(scope).then(
      (recipes) => {
        if (live) setLoaded({ scope, recipes });
      },
      // The list is a convenience: without it the composer simply offers nothing.
      () => {
        if (live) setLoaded({ scope, recipes: [] });
      },
    );
    return () => {
      live = false;
    };
  }, [client, scope, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { recipes: scope && loaded?.scope === scope ? loaded.recipes : [], reload };
}

/** The recipes of one site, as the composer lists them. */
export function shortcutsFor(recipes: readonly RecipeSummary[], origin: string | null): Array<{ shortcut: string; name: string }> {
  if (!origin) return [];
  return recipes.filter((recipe) => recipe.origin === origin).map(({ shortcut, name }) => ({ shortcut, name }));
}
