export type AuthzShape = { authorized?: boolean; allowAll?: boolean; allowlist?: ReadonlySet<string> };

const EMPTY_VISIBLE_MODELS: ReadonlySet<string> = new Set();
const allVisibleModelsByCatalog = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();
const visibleModelsByCatalogAndAllowlist = new WeakMap<ReadonlySet<string>, WeakMap<ReadonlySet<string>, ReadonlySet<string>>>();

export function filterVisibleModels(knownModels: ReadonlySet<string>, authz: AuthzShape): string[] {
  return [...getVisibleModelSet(knownModels, authz)];
}

export function getVisibleModelSet(knownModels: ReadonlySet<string>, authz: AuthzShape): ReadonlySet<string> {
  if (!knownModels || knownModels.size === 0 || !authz?.authorized) return EMPTY_VISIBLE_MODELS;
  if (authz.allowAll) {
    let visibleModels = allVisibleModelsByCatalog.get(knownModels);
    if (!visibleModels) {
      visibleModels = new Set([...knownModels].sort());
      allVisibleModelsByCatalog.set(knownModels, visibleModels);
    }
    return visibleModels;
  }
  const allowlist = authz.allowlist;
  if (!allowlist || allowlist.size === 0) return EMPTY_VISIBLE_MODELS;

  let visibleModelsByAllowlist = visibleModelsByCatalogAndAllowlist.get(knownModels);
  if (!visibleModelsByAllowlist) {
    visibleModelsByAllowlist = new WeakMap();
    visibleModelsByCatalogAndAllowlist.set(knownModels, visibleModelsByAllowlist);
  }
  const cachedVisibleModels = visibleModelsByAllowlist.get(allowlist);
  if (cachedVisibleModels) return cachedVisibleModels;

  const allowedModels = new Set([...allowlist].map((model) => model.toLowerCase()));
  const visibleModels = new Set([...knownModels].filter((model) => allowedModels.has(model.toLowerCase())).sort());
  visibleModelsByAllowlist.set(allowlist, visibleModels);
  return visibleModels;
}
