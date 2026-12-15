/**
 * Client-capability negotiation for request_spec actions (plan §7.1).
 *
 * The plugin advertises what it can execute on every catalog-type request
 * (X-Connect-Client-Capabilities). cws-connect hides actions whose
 * request_spec.requires is not covered, so an older plugin never sees them;
 * the local check below is the second line of defence against a stale cache
 * or a version skew.
 */
import { specError } from './errors.js';

/** Spec-version marker: the plugin understands request_spec version 1. */
export const REQUEST_SPEC_VERSION_CAPABILITY = 'request_spec.v1';

/**
 * The plugin signs multipart_form request_spec actions of a connection that
 * requires request signing (direct-exec.js sendSignedUpload). Optional in a
 * spec's `requires` (only with encoding multipart_form): a catalog lists it on
 * an upload action of a signing connector so cws-connect hides that action
 * from plugin builds that would refuse it (422 request_signing_unsupported_path).
 */
export const REQUEST_SIGNING_MULTIPART_CAPABILITY = 'request_signing_multipart';

/**
 * The plugin signs `media` (raw file bytes as the body) request_spec actions
 * of a connection that requires request signing (direct-exec.js
 * sendSignedUpload): /sign gets the URL + Content-Type and NO body, the
 * assembled bytes are sent unchanged. Optional in a spec's `requires` (only
 * with encoding media): a catalog lists it on a raw-bytes upload of a signing
 * connector (e.g. Xero attachments) so cws-connect hides that action from
 * plugin builds that would refuse it.
 */
export const REQUEST_SIGNING_MEDIA_CAPABILITY = 'request_signing_media';

/**
 * The plugin renders a {{expression}} in a multipart part `name`
 * (direct-exec.js; the header-safety check runs on the rendered value).
 * Derived from the spec: a part name holding an expression uses it. Xero Files
 * reads the uploaded file's name and extension from the form-data name of the
 * file part (cws-connect migration 000212 names it {{name}}); an older build
 * sent the name verbatim, so cws-connect hides such actions from it.
 */
export const MULTIPART_PART_NAME_TEMPLATE_CAPABILITY = 'multipart_part_name_template';

/** Feature capabilities a request_spec may list in `requires`. */
export const FEATURE_CAPABILITIES = Object.freeze([
  'body_template', 'prefetch', 'file_source', 'file_upload', 'resumable_upload', 'batch',
  REQUEST_SIGNING_MULTIPART_CAPABILITY, REQUEST_SIGNING_MEDIA_CAPABILITY, MULTIPART_PART_NAME_TEMPLATE_CAPABILITY,
]);

/** Everything this plugin build supports (spec marker + features). */
export const SUPPORTED_CAPABILITIES = Object.freeze([REQUEST_SPEC_VERSION_CAPABILITY, ...FEATURE_CAPABILITIES]);

export const CAPABILITIES_HEADER_NAME = 'X-Connect-Client-Capabilities';

/** Header value sent on catalog requests; also the local catalog cache signature. */
export const CAPABILITIES_HEADER_VALUE = SUPPORTED_CAPABILITIES.join(', ');

/** Request headers to attach to a catalog-type cws-core call. */
export function capabilityHeaders() {
  return { [CAPABILITIES_HEADER_NAME]: CAPABILITIES_HEADER_VALUE };
}

/**
 * Connection-level capability declared on Acquire (credential) requests: this
 * plugin signs every request of a connection whose credential carries
 * `request_signing` through cws-core's /sign endpoint (direct-exec.js). A
 * connection that requires signing is only handed to a client declaring it;
 * an older plugin gets CONNECT_CLIENT_UPGRADE_REQUIRED instead of a credential
 * it would use unsigned.
 *
 * Deliberately NOT part of CAPABILITIES_HEADER_VALUE: that value is also the
 * local catalog cache signature and is matched against request_spec
 * `requires`, neither of which this connection-level capability concerns.
 */
export const REQUEST_SIGNING_CAPABILITY = 'request_signing.v1';

/** Header value sent on Acquire: everything this build supports. */
export const ACQUIRE_CAPABILITIES_HEADER_VALUE = [...SUPPORTED_CAPABILITIES, REQUEST_SIGNING_CAPABILITY].join(', ');

/** Request headers to attach to an Acquire (POST …/credential) call. */
export function acquireCapabilityHeaders() {
  return { [CAPABILITIES_HEADER_NAME]: ACQUIRE_CAPABILITIES_HEADER_VALUE };
}

/**
 * Refuse (426) an action whose `requires` names a capability this plugin does
 * not implement. Runs before any network call.
 */
export function assertCapabilities(requires, supported = SUPPORTED_CAPABILITIES) {
  const have = new Set(supported);
  const missing = (Array.isArray(requires) ? requires : []).filter((c) => !have.has(c));
  if (missing.length) {
    throw specError(426, `action requires plugin capabilities [${missing.join(', ')}]; upgrade the openmax plugin`,
      { missing_capabilities: missing });
  }
}
