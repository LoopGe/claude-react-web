// Shared add-by-URL entry point for the App Plugin marketplace (REST route
// and CLI). The store owns the desired source, the shared bare cache and the
// per-host checkout/catalog; this wrapper keeps the historical call shape.

import type { AppPluginMarketplaceStore } from './marketplace-store.js'
import type { AppPluginMarketplaceRecord } from '../../shared/app-plugins/marketplace.js'

export async function addAppPluginMarketplaceByUrl(
  store: AppPluginMarketplaceStore,
  opts: { url: string; ref?: string; subdir?: string },
): Promise<{ record: AppPluginMarketplaceRecord }> {
  return store.addByUrl(opts)
}