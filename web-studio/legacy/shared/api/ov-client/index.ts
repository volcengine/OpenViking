export * from '#legacy/gen/ov-client'

export {
  createOvClient,
  getOvClient,
  ovClient,
} from '#legacy/shared/api/ov-client/client'
export {
  OvClientError,
  getOvResult,
  isOvClientError,
  normalizeOvClientError,
  unwrapOvResponse,
} from '#legacy/shared/api/ov-client/errors'
export {
  DEFAULT_API_KEY_STORAGE_KEY,
  type OvClientAdapter,
  type OvClientErrorOptions,
  type OvClientOptions,
  type OvConnectionState,
  type OvErrorEnvelope,
  type OvResponse,
  type OvSuccessEnvelope,
} from '#legacy/shared/api/ov-client/types'
