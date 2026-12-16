import type { AuthzShape } from '../../../src/config/model-visibility.ts';

export { filterVisibleModels, getVisibleModelSet } from '../../../src/config/model-visibility.ts';

const CONTEXT_LENGTH_SUFFIX = /\[[0-9]+m\]$/;
const modelsByLowercaseByCatalog = new WeakMap<ReadonlySet<string>, ReadonlyMap<string, string>>();

function clientModelCore(model: string): string {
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
