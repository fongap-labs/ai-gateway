type AuthzShape = { authorized?: boolean; allowAll?: boolean; allowlist?: ReadonlySet<string> };

const CONTEXT_LENGTH_SUFFIX = /\[[0-9]+m\]$/;
const EMPTY_VISIBLE_MODELS: ReadonlySet<string> = new Set();
const allVisibleModelsByCatalog = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();
const visibleModelsByCatalogAndAllowlist = new WeakMap<ReadonlySet<string>, WeakMap<ReadonlySet<string>, ReadonlySet<string>>>();

export function clientModelCore(model: string): string {
  return model.replace(CONTEXT_LENGTH_SUFFIX, '').trim();
}

export function resolveClientModel(model: string, knownModels: ReadonlySet<string>): string {
  const core = clientModelCore(model);
  if (knownModels.has(core)) return core;
  const lower = core.toLowerCase();
  for (const entry of knownModels) {
    if (entry.toLowerCase() === lower) return entry;
  }
  return core;
}

function catalogHas(models: ReadonlySet<string>, value: string): boolean {
  if (models.has(value)) return true;
  const lower = value.toLowerCase();
  for (const model of models) {
    if (model.toLowerCase() === lower) return true;
  }
  return false;
}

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

export function authorizeModel(
  requestedModel: string,
  knownModels: ReadonlySet<string>,
  authz: AuthzShape,
): { allowed: true } | { allowed: false; status: 401 | 403 | 404 } {
  if (!authz?.authorized) return { allowed: false, status: 401 };
  if (!knownModels || knownModels.size === 0) return { allowed: false, status: 404 };
  if (authz.allowAll) {
    return catalogHas(knownModels, requestedModel) ? { allowed: true } : { allowed: false, status: 404 };
  }
  const inAllowlist = authz.allowlist ? catalogHas(authz.allowlist, requestedModel) : false;
  if (!inAllowlist) {
    return { allowed: false, status: 403 };
  }
  if (!catalogHas(knownModels, requestedModel)) {
    return { allowed: false, status: 404 };
  }
  return { allowed: true };
}
