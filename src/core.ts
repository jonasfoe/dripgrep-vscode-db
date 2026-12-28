export {
  parseConnectionUri,
  type ParsedConnectionUri,
} from "./connectionUri";
export {
  CONNECTIONS_KEY,
  ConnectionStore,
  SHARED_CONNECTIONS_SECRET_KEY,
  type ConnectionStoreContext,
  type DisposableLike,
  type MementoLike,
  type SecretStorageLike,
} from "./connectionStore";
export {
  buildWherePredicate,
  classifyMysqlType,
  classifyPostgresType,
  columnAllowed,
  escapeRegex,
  findUtf8Spans,
  formatDripDbUri,
  globToRegExp,
  globToSqlLike,
  isBroadWildcardGlob,
  matchesGlob,
  matchesWhereCaseSensitive,
  parseDripDbUri,
  quoteMysqlIdent,
  quotePostgresIdent,
  quotePostgresTable,
} from "./glob";
export {
  DEFAULT_TRUSTED_CREDENTIAL_EXTENSIONS,
  deliverCredentialsToRecipient,
  isTrustedCredentialRecipient,
} from "./credentialHandoff";
export {
  DRIPVIEW_EXTENSION_ID,
  DRIPVIEW_OPEN_AT_COMMAND,
  openInDripView,
} from "./dripViewDeepLink";
export {
  buildTimedSelectSql,
  isMariaDbVersion,
  isReadOnlySql,
  MysqlEngine,
} from "./mysqlEngine";
export { PostgresEngine } from "./postgresEngine";
export {
  buildMysqlTlsOptions,
  buildPostgresTlsConfig,
  computeCertFingerprint256,
  formatCertificateInfo,
  normalizeCertFingerprint256,
  PinnedPostgresTlsStream,
  probeServerCertificate,
  verifyPeerCertificatePin,
} from "./tls";
