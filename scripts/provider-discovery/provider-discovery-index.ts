export {
  PROTOCOLS,
  SURFACES_BY_PROTOCOL,
  EVIDENCE_LEVELS,
  RUNTIME_NODE_SURFACES,
  SUPPORT_TRUE,
  SUPPORT_FALSE,
  SUPPORT_NULL,
  CATALOG_SCHEMA_VERSION,
  CAPABILITY_ENTRY_FIELDS,
  isProtocol,
  isSurfaceFor,
  isEvidence,
  isSupportTriState,
  validateCapabilityEntry,
  validateCatalog,
  loadCatalogFile,
} from './provider-catalog-schema.ts';

export {
  normalizeCatalog,
  normalizeProvider,
  normalizeCapabilityEntry,
  normalizeRuntimeView,
  canonicalizeBaseUrl,
} from './provider-catalog-normalize.ts';

export {
  diffCatalogs,
  summarizeBySeverity,
  hasProtocolDowngrade,
} from './provider-catalog-diff.ts';

export {
  checkRuntimeAgainstCatalog,
  summarizeWarnings,
  aggregateCatalogCapabilities,
} from './provider-runtime-check.ts';

export {
  formatChangesMarkdown,
  formatActionSummary,
  formatJsonReport,
} from './provider-discovery-report.ts';

export {
  loadSnapshotFromFile,
  loadRuntimeViewFromFile,
} from './provider-catalog-snapshot.ts';

export {
  isDangerousHost,
  isSafeDiscoveryUrl,
  isSafeDiscoveryTarget,
  redirectTargetIsSafe,
  readBoundedResponseText,
  enforceMaxModelCount,
  DISCOVERY_LIMITS,
} from './provider-ssrf-guard.ts';

export {
  collectDiscoveryNodes,
  scanDiscoveryNode,
  scanDiscoveryEnv,
  diffModelSnapshots,
  formatDiscoveryMarkdown,
} from '../model-discovery/model-discovery-live.ts';
