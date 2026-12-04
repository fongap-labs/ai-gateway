type AuthzShape = { authorized?: boolean; allowAll?: boolean; allowlist?: ReadonlySet<string> };

const CONTEXT_LENGTH_SUFFIX = /\[[0-9]+m\]$/;
const EMPTY_VISIBLE_MODELS: ReadonlySet<string> = new Set();
const modelsByLowercaseByCatalog = new WeakMap<ReadonlySet<string>, ReadonlyMap<string, string>>();
const allVisibleModelsByCatalog = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();
const visibleModelsByCatalogAndAllowlist = new WeakMap<ReadonlySet<string>, WeakMap<ReadonlySet<string>, ReadonlySet<string>>>();

export function clientModelCore(model: string): string {
  return model.replace(CONTEXT_LENGTH_SUFFIX, '').trim();
}

export function resolveClientModel(model: string, knownModels: ReadonlySet<string>): string {
  const core = clientModelCore(model);
  return findCatalogModel(knownModels, core) ?? core;
}

function findCatalogModel(models: ReadonlySet<string>, value: string): string | undefined {
  if (models.has(value)) return value;

  let modelsByLowercase = modelsByLowercaseByCatalog.get(models);
  if (!modelsByLowercase) {
    const modelIndex = new Map<string, string>();
    for (const model of models) {
      const lowercaseModel = model.toLowerCase();
      if (!modelIndex.has(lowercaseModel)) modelIndex.set(lowercaseModel, model);
    }
    modelsByLowercase = modelIndex;
    modelsByLowercaseByCatalog.set(models, modelsByLowercase);
  }

  return modelsByLowercase.get(value.toLowerCase());
}

function catalogHas(models: ReadonlySet<string>, value: string): boolean {
  return findCatalogModel(models, value) !== undefined;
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
