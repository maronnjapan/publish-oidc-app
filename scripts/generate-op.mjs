#!/usr/bin/env node

import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { OP_ID_PATTERN, ROOT, choiceGroup, readChoiceCatalog, readExperimentalCatalog, readExtensionCatalog, readOptionalCatalog, supportedFeatures } from "./lib.mjs";

const execFile = promisify(execFileCallback);
const FEATURES = ["pkce", "refresh-token", "client-credentials", "introspection", "revocation", "request-object", "form-post-response-mode", "implicit-flow", "hybrid-flow", "oauth-authorization-server-metadata"];

/**
 * The scopes @maronn-openid-connect/core handles itself; anything else in config.scopes is
 * a custom scope the publisher declared (portal-choices.json's "scope" group only ever
 * offers these six, so the rest is by construction custom). Mirrors REQUIRED_SCOPE +
 * OPTIONAL_SCOPES in system/portal/src/shared/rules.ts and KNOWN_STANDARD_SCOPES in
 * scripts/check-package-updates.mjs; test/choices.test.mjs checks all three stay equal.
 */
const STANDARD_SCOPES = ["openid", "profile", "email", "address", "phone", "offline_access"];

function parseConfig(text, opId) {
  let config;
  try { config = JSON.parse(text); } catch { throw new Error("OP config is not valid JSON"); }
  if (config.op_id !== opId) throw new Error("OP config op_id does not match");
  if (!config.features || FEATURES.some((name) => typeof config.features[name] !== "boolean")) throw new Error("OP feature configuration is invalid");
  if (!Array.isArray(config.scopes) || config.scopes[0] !== "openid") throw new Error("OP scope configuration is invalid");
  return config;
}

/**
 * Validates an opt-in selection against its catalog. Unknown ids and options are rejected
 * rather than ignored so a stale portal cannot silently produce an OP whose advertised
 * feature set is not actually generated. `kind` only names the group in error messages;
 * the optional and experimental catalogs share this shape on purpose.
 */
export function parseFeatureSelection(value, catalog, kind) {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${kind} selection must be an object`);
  const supported = new Map(supportedFeatures(catalog).map((feature) => [feature.id, feature]));
  const selection = {};
  for (const [id, rawOptions] of Object.entries(value)) {
    const feature = supported.get(id);
    if (!feature) throw new Error(`${kind} feature ${JSON.stringify(id)} is not supported`);
    if (rawOptions !== undefined && rawOptions !== null && (typeof rawOptions !== "object" || Array.isArray(rawOptions))) throw new Error(`${kind} feature ${JSON.stringify(id)} options must be an object`);
    const declared = new Map((feature.options ?? []).map((option) => [option.id, option]));
    const options = {};
    for (const [optionId, optionValue] of Object.entries(rawOptions ?? {})) {
      const declaredOption = declared.get(optionId);
      const where = JSON.stringify(`${id}.${optionId}`);
      if (!declaredOption) throw new Error(`${kind} option ${where} is not supported`);
      if (declaredOption.type === "text") {
        if (typeof optionValue !== "string") throw new Error(`${kind} option ${where} must be a string`);
        if (!new RegExp(declaredOption.pattern).test(optionValue)) throw new Error(`${kind} option ${where} does not look like a valid ${declaredOption.label}`);
      } else if (typeof optionValue !== "boolean") {
        throw new Error(`${kind} option ${where} must be true or false`);
      }
      options[optionId] = optionValue;
    }
    for (const [optionId, declaredOption] of declared) {
      if (optionId in options) continue;
      // A text option has no sensible default: leaving it out would generate a feature that
      // cannot work, so selecting the feature without it is refused rather than guessed.
      if (declaredOption.type === "text") throw new Error(`${kind} option ${JSON.stringify(`${id}.${optionId}`)} is required`);
      options[optionId] = declaredOption.default === true;
    }
    selection[id] = options;
  }
  return selection;
}

export function parseExperimentalSelection(value, catalog) {
  return parseFeatureSelection(value, catalog, "experimental");
}

export function parseOptionalSelection(value, catalog) {
  return parseFeatureSelection(value, catalog, "optional");
}

export function parseExtensionSelection(value, catalog) {
  return parseFeatureSelection(value, catalog, "extension");
}

/**
 * Per-feature adjustments applied after the CLI has generated the feature itself. The
 * CLI owns the routes and the discovery metadata; only settings the publisher UI exposes
 * are patched here. An entry names the generated files its apply() rewrites in `reads`, so
 * generateOp() loads exactly those.
 */
export const EXPERIMENTAL_WIRING = {
  "token-exchange": {
    // RFC 8693 is generated whole by the CLI. allowedTargets stays empty (fail safe):
    // scope-narrowing and lifetime-shortening exchanges work, naming a target does not.
    apply() {},
  },
  "device-authorization-grant": {
    reads: ["features/device-authorization-grant/feature.ts", "features/device-authorization-grant/endpoints/device-authorization/steps/validate-request.ts"],
    apply(sources) {
      // The generated device authorization store is in-memory. Let the D1-backed one that
      // the Worker entrypoint passes to applyOidc() win (templates/cloudflare/index.ts). A
      // feature's context hook runs inside the generated app, so the preference has to be
      // written into the hook itself.
      sources["features/device-authorization-grant/feature.ts"] = replaceOnce(
        sources["features/device-authorization-grant/feature.ts"],
        "  context: { deviceAuthorizationStore },",
        "  context: ({ options }) => ({ deviceAuthorizationStore: (options as { deviceAuthorizationStore?: typeof deviceAuthorizationStore }).deviceAuthorizationStore ?? deviceAuthorizationStore }),",
        "generated features/device-authorization-grant/feature.ts",
      );
      // /device_authorization never goes through /authorize, so it has to enforce the
      // publisher's scope selection on its own — a client that asks for an unavailable
      // scope should learn about it at request time, same rationale as PAR below.
      // Since cli 0.17 the step receives the context, so the check lives in the step itself,
      // after the offline_access policy has been applied to the requested scope.
      const deviceValidate = "features/device-authorization-grant/endpoints/device-authorization/steps/validate-request.ts";
      sources[deviceValidate] = replaceOnce(
        sources[deviceValidate],
        "  const unsupportedScopes = findUnsupportedScopes(scope);\n",
        "  // Enforce the scopes selected in the publisher UI.\n  const allowedScopes = (deps.config as { allowedScopes?: string[] }).allowedScopes ?? ['openid'];\n  const disallowedScopes = scope.filter((value) => !allowedScopes.includes(value));\n  if (disallowedScopes.length > 0) {\n    throw new DeviceAuthorizationError('invalid_scope', 'Unsupported scope: ' + disallowedScopes.join(' '));\n  }\n\n  const unsupportedScopes = findUnsupportedScopes(scope);\n",
        "generated device-authorization validate-request.ts",
      );
    },
  },
  // ID-JAG (Cross-App Access) is generated whole by the CLI (features/id-jag/ and the token endpoint's grant hooks).
  // Both allowedAudiences (issuance) and trustedIdentityProviders (redemption) stay empty
  // (fail safe): every request is rejected until the generated OP's idJagConfig is hand-edited,
  // same rationale as token-exchange's allowedTargets. The portal only has to register the
  // token-exchange and jwt-bearer grants on the client, which clientGrantTypes() in
  // scripts/deploy-op.mjs does.
  "id-jag": {
    apply() {},
  },
  // Workload Authorization Grant (draft-carleton-workload-authz-grant-02) is generated whole by
  // the CLI (features/wag-draft-02/ and two dispatch blocks of the token endpoint). Its list of
  // trusted Workload Identity Providers stays empty (fail safe, like id-jag's
  // trustedIdentityProviders): every assertion is rejected with invalid_grant until the generated
  // OP's wagDraft02Config is hand-edited. The draft forbids registering a client per Agent (§5),
  // so clientGrantTypes() registers nothing for it. This grant never goes through /authorize, so
  // the publisher's scope selection is enforced here too, after the registration's policy has
  // narrowed the scope — same rationale as client-credentials, device and CIBA.
  "wag-draft-02": {
    reads: ["features/wag-draft-02/redemption.ts"],
    apply(sources) {
      const redemption = "features/wag-draft-02/redemption.ts";
      sources[redemption] = replaceOnce(
        sources[redemption],
        "      resolveWagDraft02Scope({ requested: wagRequest.scope, asserted: claims.scope, permitted: permissions.scopes }) ?? [];\n",
        "      resolveWagDraft02Scope({ requested: wagRequest.scope, asserted: claims.scope, permitted: permissions.scopes }) ?? [];\n\n    // Enforce the scopes selected in the publisher UI.\n    const allowedScopes = (config as { allowedScopes?: string[] }).allowedScopes ?? ['openid'];\n    const disallowedScopes = scope.filter((value) => !allowedScopes.includes(value));\n    if (disallowedScopes.length > 0) {\n      throw new WagDraft02Error('invalid_scope', 'administrator', 'Unsupported scope: ' + disallowedScopes.join(' '));\n    }\n",
        "generated wag-draft-02 redemption.ts",
      );
    },
  },
};

/**
 * Same contract as EXPERIMENTAL_WIRING, for the CLI's own opt-in features. These are
 * stable hardening the CLI generates itself, so an entry with an empty apply() is the
 * normal case; it exists so that offering a feature in the portal and knowing how to
 * generate it stay one decision (see docs/optional-features.md).
 */
export const OPTIONAL_WIRING = {
  // Empty on purpose: cli 0.11.0 promoted its only optional feature (transaction-binding)
  // to default behavior, so nothing is selectable right now. The table and the catalog stay
  // so that the next optional feature is data plus one entry here.
};

/**
 * The publisher's registered client is parsed from a Worker secret in the entrypoint
 * template. Client metadata that an extension feature reads (a logout URI, the
 * certificate-binding flag) is written next to it at generation time, like every other
 * opt-in setting: it decides how the deployed OP behaves, and a binding can be edited later.
 * The marker stays in place, so several features can each add their own line.
 */
const CLIENT_CONFIG_LINE = "  const client = JSON.parse(env.OIDC_CLIENT_CONFIG) as RuntimeClient;";

function addClientMetadata(source, metadata) {
  return replaceOnce(source, CLIENT_CONFIG_LINE, `${CLIENT_CONFIG_LINE}\n  Object.assign(client, ${JSON.stringify(metadata)});`, "Cloudflare entrypoint template");
}

/**
 * Same contract again for the CLI's "Extension features": stable opt-in features, generated
 * under features/<id>/ by the CLI alone or, for an integration such as google-login, with a
 * package of their own (docs/extension-features.md). Besides `reads` and `apply()` over the
 * generated sources, an entry may carry:
 *   files       generated-file name -> template path copied into the provider directory
 *   entrypoint  (source, options) => source, the Worker entrypoint's own wiring (the
 *               extension needs runtime configuration that only the entrypoint can supply)
 */
export const EXTENSION_WIRING = {
  // "Sign in with Google". The CLI generates the button, POST /login/google and the nonce
  // store (the JSON-backed one rides on the shared D1 like every other store). What this
  // repository supplies: the Google OAuth client ID the publisher typed in, a verifier that
  // loads on Workers (google-auth-library does not; see google-id-token-verifier.ts), and
  // D1 persistence for the users it provisions (linkFederatedIdentity in persistence.ts).
  "google-login": {
    files: { "google-id-token-verifier.ts": "templates/cloudflare/google-id-token-verifier.ts" },
    apply() {},
    entrypoint(source, options) {
      const googleLogin = { clientId: options.clientId, requireVerifiedEmail: options.requireVerifiedEmail === true };
      let patched = replaceOnce(
        source,
        "import { applyOidc } from './oidc-provider/apply.js';",
        "import { applyOidc } from './oidc-provider/apply.js';\nimport { createWorkersGoogleIdTokenVerifier } from './oidc-provider/google-id-token-verifier.js';",
        "Cloudflare entrypoint template",
      );
      patched = replaceOnce(
        patched,
        "    config: { issuer: env.OP_ISSUER, allowedScopes: scopes } as { issuer: string },",
        `    config: { issuer: env.OP_ISSUER, allowedScopes: scopes, googleLogin: ${JSON.stringify(googleLogin)} } as { issuer: string },\n    googleIdTokenVerifier: createWorkersGoogleIdTokenVerifier(),`,
        "Cloudflare entrypoint template",
      );
      return patched;
    },
  },
  // OAuth 2.0 DPoP (RFC 9449), generated whole by the CLI into features/dpop/ with no package
  // beside core (the catalog's `package` is null). Nothing here needs persisting on its own: the
  // proof `jti` replay check reuses clientAssertionJtiStore, which already lives in the shared
  // D1 like every other store, so a replayed proof is refused across isolates too. The nonce
  // policies (dpopNonceRequiredAt*) stay off, the CLI default, so no nonce secret is needed;
  // turning them on would need the same dpopNonceSecret in every isolate.
  dpop: {
    apply() {},
  },
  // OAuth 2.0 Mutual-TLS (RFC 8705), generated whole by the CLI into features/mtls/. The OP
  // does not terminate TLS: it reads the client certificate from the Client-Cert header
  // (RFC 9440) and trusts whatever put it there. A workers.dev Worker has no terminator that
  // sets or strips that header, so here the header is whatever the caller sent: the binding
  // shows the protocol (cnf x5t#S256, UserInfo demanding the same certificate) but proves no
  // possession of a private key. The catalog summary says so. Client authentication by
  // certificate stays out of reach as generated: the portal's client registers none of the
  // tls_client_auth methods, and dynamic-client-registration does not accept them until its
  // config is hand-edited. The one thing the portal offers is binding its own client's tokens.
  mtls: {
    apply() {},
    entrypoint(source, options) {
      return options.boundAccessTokens === true ? addClientMetadata(source, { tlsClientCertificateBoundAccessTokens: true }) : source;
    },
  },
  par: {
    reads: ["features/par/config.ts", "features/par/endpoints/par/steps/validate-request.ts"],
    apply(sources, options) {
      // The PAR store needs no patch since cli 0.21: features/par/feature.ts prefers
      // ProviderStores.parStore, which createD1ProviderStores() supplies (persistence.ts).
      //
      // /authorize enforces the publisher's scope selection too, but a client that pushes
      // an unavailable scope should learn about it at push time rather than one redirect
      // later (RFC 9126 §2.1 validates as the authorization endpoint would).
      sources["features/par/endpoints/par/steps/validate-request.ts"] = replaceOnce(
        sources["features/par/endpoints/par/steps/validate-request.ts"],
        "  await validatePushedAuthorizationParams(pushedParams, clientResolver, {",
        "  // Enforce the scopes selected in the publisher UI.\n  const allowedScopes = (deps.config as { allowedScopes?: string[] }).allowedScopes ?? ['openid'];\n  const unsupportedScopes = (pushedParams['scope'] ?? '').split(' ').filter((scope) => scope.length > 0 && !allowedScopes.includes(scope));\n  if (unsupportedScopes.length > 0) {\n    throw new ParError('invalid_scope', 'Unsupported scope: ' + unsupportedScopes.join(' '));\n  }\n\n  await validatePushedAuthorizationParams(pushedParams, clientResolver, {",
        "generated par validate-request.ts",
      );
      if (options.required) {
        sources["features/par/config.ts"] = replaceOnce(
          sources["features/par/config.ts"],
          "  requirePushedAuthorizationRequests: false,",
          "  requirePushedAuthorizationRequests: true,",
          "generated features/par/config.ts",
        );
      }
    },
  },
  jarm: {
    // JARM is generated whole by the CLI (features/jarm/ and the response-mode hooks of
    // /authorize and /consent). The scope enforcement patch below throws the same
    // AuthorizationError the CLI's own checks do, so the CLI turns it into the signed
    // response itself and nothing here needs to know about JARM.
    apply() {},
  },
  ciba: {
    reads: ["features/ciba/feature.ts", "features/ciba/endpoints/backchannel-authentication/pipeline.ts"],
    apply(sources) {
      // The generated CIBA stores are in-memory. Let the D1-backed ones that the Worker
      // entrypoint passes to applyOidc() win (templates/cloudflare/index.ts), same as the
      // device authorization grant above.
      sources["features/ciba/feature.ts"] = replaceOnce(
        sources["features/ciba/feature.ts"],
        "    cibaAuthenticationRequestStore,\n    cibaLoginTransactionStore,",
        "    cibaAuthenticationRequestStore: (options as { cibaAuthenticationRequestStore?: typeof cibaAuthenticationRequestStore }).cibaAuthenticationRequestStore ?? cibaAuthenticationRequestStore,\n    cibaLoginTransactionStore: (options as { cibaLoginTransactionStore?: typeof cibaLoginTransactionStore }).cibaLoginTransactionStore ?? cibaLoginTransactionStore,",
        "generated features/ciba/feature.ts",
      );
      // /backchannel_authentication never goes through /authorize, so it has to enforce
      // the publisher's scope selection on its own — a client that asks for an
      // unavailable scope should learn about it when it POSTs, not after the user
      // approves it on the authentication device UI. Mirrors PAR and device
      // authorization above. The CLI's own validateCibaClientScope() step only knows the
      // scopes the OP declares, and takes no deps, so the check sits right after its call.
      const cibaPipeline = "features/ciba/endpoints/backchannel-authentication/pipeline.ts";
      sources[cibaPipeline] = replaceOnce(
        sources[cibaPipeline],
        "import { Hono } from 'hono';\n",
        "import { Hono } from 'hono';\nimport { BackchannelAuthenticationError } from '../../errors.js';\n",
        "generated backchannel-authentication pipeline.ts",
      );
      sources[cibaPipeline] = replaceOnce(
        sources[cibaPipeline],
        "    validateCibaClientScope(params, client);",
        "    validateCibaClientScope(params, client);\n\n    // Enforce the scopes selected in the publisher UI.\n    const allowedScopes = (deps.config as { allowedScopes?: string[] }).allowedScopes ?? ['openid'];\n    const unsupportedScopes = (params['scope'] ?? '').split(' ').filter((scope) => scope.length > 0 && !allowedScopes.includes(scope));\n    if (unsupportedScopes.length > 0) {\n      throw new BackchannelAuthenticationError('invalid_scope', 'Unsupported scope: ' + unsupportedScopes.join(' '));\n    }",
        "generated backchannel-authentication pipeline.ts",
      );
    },
  },
  // RFC 9701 (JWT Response for OAuth Token Introspection) is generated whole by the CLI:
  // the alternate JWT response, its Accept-header negotiation (RFC 9701 §4/§8.2) and its
  // Discovery metadata all live in features/jwt-introspection-response/ with no
  // repository-owned knob to patch. It needs the standard introspection feature (the
  // catalog's `requires`).
  "jwt-introspection-response": {
    apply() {},
  },
  // RFC 7591 is generated whole by the CLI (POST /register, registration_endpoint in
  // Discovery). Since cli 0.21 its feature.ts prefers ProviderStores.dynamicClientStore for the
  // endpoint and for both resolver wrappers, so the D1-backed store of
  // createD1ProviderStores() (persistence.ts) is all it takes: no patch is left here.
  // initialAccessToken stays unset (open registration, the CLI default); the per-OP
  // maxRegisteredClients cap (100) bounds what one OP can store.
  "dynamic-client-registration": {
    apply() {},
  },
  // RP-Initiated Logout 1.0 is generated whole by the CLI (features/rp-initiated-logout/,
  // end_session_endpoint in Discovery). It needs no new persistence: the confirmation travels
  // in an HttpOnly cookie and the session it ends is the browser-session record the D1 store
  // already holds. rpInitiatedLogoutConfig's postLogoutRedirectUris stays empty (fail safe): a
  // logout always ends on the OP's own "Logged out" page and never redirects, until the
  // generated OP is hand-edited.
  "rp-initiated-logout": {
    apply() {},
  },
  // Back-Channel Logout 1.0: when /logout ends a browser session, the OP POSTs a Logout Token
  // to the backchannel_logout_uri of every client that logged in with it. Generated whole by
  // the CLI; the clients of a session are kept on the browser-session record (shared D1). The
  // CLI only sends to an https URL of a public host (the jwks_uri rule), without following
  // redirects and with a timeout. What the portal supplies is the URI of its own client.
  "backchannel-logout": {
    apply() {},
    entrypoint(source, options) {
      return addClientMetadata(source, { backchannelLogoutUri: options.logoutUri });
    },
  },
  // Front-Channel Logout 1.0: the logout page of /logout opens the frontchannel_logout_uri of
  // every client of the session in a hidden iframe, with iss and sid. Generated whole by the
  // CLI; the portal supplies the URI of its own client.
  "frontchannel-logout": {
    apply() {},
    entrypoint(source, options) {
      return addClientMetadata(source, { frontchannelLogoutUri: options.logoutUri });
    },
  },
  // Session Management 1.0: session_state on authorization responses and the
  // check_session_iframe at GET /session/check. Generated whole by the CLI. The iframe exists to
  // be embedded by the RP, and the CLI deliberately sends it without X-Frame-Options; the
  // entrypoint template adds `X-Frame-Options: DENY` to every response, so that one page is
  // exempted (and only it: /session/check/origin is fetched, not framed).
  "session-management": {
    apply() {},
    entrypoint(source) {
      return replaceOnce(
        source,
        "    c.header('X-Frame-Options', 'DENY');",
        "    // The check_session_iframe (Session Management 1.0 §3.2) is embedded by the RP.\n    if (c.req.path !== '/session/check') c.header('X-Frame-Options', 'DENY');",
        "Cloudflare entrypoint template",
      );
    },
  },
};

/**
 * A feature may need another one to be generated at all (the CLI refuses
 * `--enable backchannel-logout` without rp-initiated-logout, jwt-introspection-response
 * without the standard introspection feature, and hybrid-flow without implicit-flow). The catalogs declare that in `requires`; the
 * portal keeps the form from holding such a selection and the Worker rejects it, so reaching
 * this with one unmet means a stale or hand-written request. Named here rather than left to
 * the CLI's own error, which would surface as an opaque command failure.
 */
export function assertRequirementsMet(catalogs, selections, features, standardItems = []) {
  const enabled = new Set([
    ...FEATURES.filter((name) => features[name] === true),
    ...Object.values(selections).flatMap((selection) => Object.keys(selection)),
  ]);
  // Standard features declare theirs in portal-choices.json (hybrid-flow needs implicit-flow).
  for (const item of standardItems) {
    if (features[item.id] !== true) continue;
    const missing = (item.requires ?? []).find((id) => !enabled.has(id));
    if (missing !== undefined) throw new Error(`feature ${JSON.stringify(item.id)} requires ${JSON.stringify(missing)}`);
  }
  for (const [kind, catalog] of Object.entries(catalogs)) {
    for (const feature of supportedFeatures(catalog)) {
      if (!(feature.id in selections[kind])) continue;
      const missing = (feature.requires ?? []).find((id) => !enabled.has(id));
      if (missing !== undefined) throw new Error(`${kind} feature ${JSON.stringify(feature.id)} requires ${JSON.stringify(missing)}`);
    }
  }
}

const EXPERIMENTAL_CONFIG_LINE = "const EXPERIMENTAL_FEATURES: Record<string, Record<string, unknown>> = {};";
const OPTIONAL_CONFIG_LINE = "const OPTIONAL_FEATURES: Record<string, Record<string, unknown>> = {};";
const EXTENSION_CONFIG_LINE = "const EXTENSION_FEATURES: Record<string, Record<string, unknown>> = {};";

function replaceOnce(source, marker, replacement, description) {
  if (!source.includes(marker)) throw new Error(`${description} does not contain the expected marker`);
  return source.replace(marker, replacement);
}

/**
 * Adjustments to the CLI output that every generated OP needs, whatever it selected.
 * Each one asserts its marker so a CLI upgrade that moves the ground under us fails the
 * build instead of silently producing an OP that ignores the publisher's choices.
 */
function patchGeneratedSource(sources) {
  // cli 0.15 lays each endpoint out as endpoints/<name>/steps/*.ts, one exported function per
  // step. The publisher's scope selection is enforced inside validateAuthorizationRequestParams()
  // by throwing the same AuthorizationError its own scope checks throw.
  // authorizationErrorOutcome() then turns it into the redirectable error, including the signed
  // JARM response when --enable jarm is on, so this patch does not need to know about JARM.
  //
  // Named disallowedScopes rather than unsupportedScopes: with --scope declared (see
  // STANDARD_SCOPES above) the generated code already declares that name in this scope.
  sources["endpoints/authorize/steps/validate-request.ts"] = replaceOnce(
    sources["endpoints/authorize/steps/validate-request.ts"],
    "  validateClientScope(scope, client.scope, redirectUri, state);\n",
    "  validateClientScope(scope, client.scope, redirectUri, state);\n\n  // Enforce the scopes selected in the publisher UI.\n  const allowedScopes = (deps.config as { allowedScopes?: string[] }).allowedScopes ?? ['openid'];\n  const disallowedScopes = scope.filter((value) => !allowedScopes.includes(value));\n  if (disallowedScopes.length > 0) {\n    throw new AuthorizationError(AuthorizationErrorCode.InvalidScope, 'Unsupported scope: ' + disallowedScopes.join(' '), redirectUri, state);\n  }\n",
    "generated authorize validate-request.ts",
  );

  // The publisher's selection, not the CLI's static list, decides what this OP advertises.
  // The refresh-token feature merges offline_access into scopes_supported on its own, which
  // would advertise a scope the OP rejects when the publisher did not select it, so the
  // finished metadata gets the selection back.
  sources["endpoints/discovery/steps/build-metadata.ts"] = replaceOnce(
    sources["endpoints/discovery/steps/build-metadata.ts"],
    "  const merged = discoveryOf(\n    features,\n    { ...metadata, code_challenge_methods_supported: ['S256'] },\n    issuer,\n    config,\n  );\n",
    "  const merged: ReturnType<typeof discoveryOf> = {\n    ...discoveryOf(\n      features,\n      { ...metadata, code_challenge_methods_supported: ['S256'] },\n      issuer,\n      config,\n    ),\n    // The publisher's scope selection, not the CLI's static list.\n    scopes_supported: (config as { allowedScopes?: string[] }).allowedScopes ?? ['openid'],\n  };\n",
    "generated discovery build-metadata.ts",
  );
  // client_credentials (a standard feature since cli 0.17) never goes through /authorize, so
  // it enforces the publisher's scope selection on its own. The CLI's findUnsupportedScopes()
  // only knows what the OP declares (the six standard scopes plus --scope), which is wider
  // than what the publisher selected. Absent when the publisher switched the feature off.
  const clientCredentials = "features/client-credentials/steps/dispatch-client-credentials.ts";
  if (sources[clientCredentials] !== undefined) {
    sources[clientCredentials] = replaceOnce(
      sources[clientCredentials],
      "  const unsupportedScopes = findUnsupportedScopes(scope);\n",
      "  // Enforce the scopes selected in the publisher UI.\n  const allowedScopes = (deps.config as { allowedScopes?: string[] }).allowedScopes ?? ['openid'];\n  const disallowedScopes = scope.filter((value) => !allowedScopes.includes(value));\n  if (disallowedScopes.length > 0) {\n    throw new TokenError(TokenErrorCode.InvalidScope, 'Unsupported scope: ' + disallowedScopes.join(' '));\n  }\n\n  const unsupportedScopes = findUnsupportedScopes(scope);\n",
      "generated client-credentials dispatch-client-credentials.ts",
    );
  }
  // Since cli 0.17 the request-object feature also dereferences request_uri (OIDC Core 1.0
  // §6.2): /authorize fetches the URL it is handed. The CLI's default accepts any https URL,
  // which on a published OP would let anyone who knows the (public) client_id make the Worker
  // request an address of their choosing. Fail safe, like token-exchange's allowedTargets:
  // only a request_uri the client registered is fetched (OIDC Core 1.0 §6.2 / Registration
  // 1.0 §2 `request_uris`). The portal's own client registers none, so for it only the inline
  // `request` parameter works; a dynamically registered client can register its own.
  const requestObject = "features/request-object/feature.ts";
  if (sources[requestObject] !== undefined) {
    sources[requestObject] = replaceOnce(
      sources[requestObject],
      "    requireRequestUriRegistration: false,",
      "    requireRequestUriRegistration: true,",
      "generated features/request-object/feature.ts",
    );
  }

  // The CLI's development accounts (testuser / otheruser) live in development.ts and reach a
  // provider only when something registers them explicitly; the generated app never does,
  // and accounts here come from the shared D1 only (test/generator.test.mjs checks the login).
}

/**
 * Type-checks the D1 overlay against the store contract the CLI just generated, which is
 * how a breaking change to JsonStoreBackend / ProviderStores / UserStorage surfaces at
 * build time instead of as a runtime failure in a deployed OP.
 *
 * Only persistence.ts is listed, but since cli 0.21 the CLI generates core into the tree
 * (core/*.ts, no longer a package behind skipLibCheck), so the compiler follows the imports
 * through most of the generated provider. That code iterates URLSearchParams / FormData and
 * names WebCrypto types such as EcKeyAlgorithm, which @cloudflare/workers-types alone does not
 * declare; the DOM libs do, and with them the generated tree checks clean. D1Database and the
 * other bindings still come from @cloudflare/workers-types.
 */
const GENERATED_TSCONFIG = {
  compilerOptions: {
    target: "ES2022",
    module: "ESNext",
    moduleResolution: "Bundler",
    lib: ["ES2022", "DOM", "DOM.Iterable"],
    types: ["@cloudflare/workers-types"],
    // The CLI's pages and views are .tsx files marked `@jsxImportSource hono/jsx`; esbuild
    // only honours that pragma when the automatic runtime is selected, otherwise it
    // emits React.createElement and every page fails with "React is not defined".
    jsx: "react-jsx",
    jsxImportSource: "hono/jsx",
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  },
  include: ["src/oidc-provider/persistence.ts"],
};

export async function generateOp(opId, configPath) {
  if (!OP_ID_PATTERN.test(opId)) throw new Error("invalid op_id");
  const config = parseConfig(await readFile(configPath, "utf8"), opId);
  const appDirectory = path.join(ROOT, "apps", opId);
  const sourceDirectory = path.join(appDirectory, "src");
  const providerDirectory = path.join(sourceDirectory, "oidc-provider");
  // apps/<op_id>/ is this function's output and nothing else's. The CLI refuses to overwrite
  // files without --force, and the patches below assert markers that a previous run already
  // replaced, so a leftover directory (a re-run of `npm run check`, say) is cleared first.
  await rm(appDirectory, { recursive: true, force: true });
  await mkdir(providerDirectory, { recursive: true });

  const rootPackage = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8"));
  const cliPackage = rootPackage.config?.maronnOidcCli;
  if (typeof cliPackage !== "string" || !/^@maronn-openid-connect\/cli@\d+\.\d+\.\d+$/.test(cliPackage)) throw new Error("package.json config.maronnOidcCli must be an exact package version");
  const catalog = await readExperimentalCatalog();
  const experimental = parseExperimentalSelection(config.experimental, catalog);
  const experimentalIds = Object.keys(experimental);
  const optionalCatalog = await readOptionalCatalog();
  const optional = parseOptionalSelection(config.optional, optionalCatalog);
  const optionalIds = Object.keys(optional);
  const extensionCatalog = await readExtensionCatalog();
  const extension = parseExtensionSelection(config.extension, extensionCatalog);
  const extensionIds = Object.keys(extension);
  assertRequirementsMet(
    { optional: optionalCatalog, experimental: catalog, extension: extensionCatalog },
    { optional, experimental, extension },
    config.features,
    choiceGroup(await readChoiceCatalog(), "feature").items,
  );

  const disabled = FEATURES.filter((name) => config.features[name] === false);
  // Anything in config.scopes beyond the six standard scopes is a custom scope the
  // publisher declared (see docs/custom-scopes.md); the CLI needs to know about it at
  // generation time so it can advertise it and reject requests for anything else.
  const customScopeIds = config.scopes.filter((scope) => !STANDARD_SCOPES.includes(scope));
  const args = ["exec", "--yes", `--package=${cliPackage}`, "--", "maronn-oidc", "generate", "hono", "--db", "kv", "--output", providerDirectory];
  if (disabled.length > 0) args.push("--disable", disabled.join(","));
  if (customScopeIds.length > 0) args.push("--scope", customScopeIds.join(","));
  // All opt-in groups share one --enable list: the CLI namespaces its feature ids across
  // the groups, so the selection is what decides which is which.
  const enabledIds = [...optionalIds, ...experimentalIds, ...extensionIds];
  if (enabledIds.length > 0) args.push("--enable", enabledIds.join(","));
  await execFile("npm", args, { cwd: ROOT, maxBuffer: 10 * 1024 * 1024 });

  const wiringGroups = [
    [optionalIds, optional, OPTIONAL_WIRING, "optional", "docs/optional-features.md"],
    [experimentalIds, experimental, EXPERIMENTAL_WIRING, "experimental", "docs/experimental.md"],
    [extensionIds, extension, EXTENSION_WIRING, "extension", "docs/extension-features.md"],
  ];
  for (const [ids, , wiringTable, kind, guide] of wiringGroups) {
    for (const id of ids) {
      if (!wiringTable[id]) throw new Error(`${kind} feature ${JSON.stringify(id)} has no generator wiring; see ${guide}`);
    }
  }
  const patched = [
    "endpoints/authorize/steps/validate-request.ts",
    "endpoints/discovery/steps/build-metadata.ts",
    ...(config.features["request-object"] ? ["features/request-object/feature.ts"] : []),
    ...(config.features["client-credentials"] ? ["features/client-credentials/steps/dispatch-client-credentials.ts"] : []),
    ...wiringGroups.flatMap(([ids, , wiringTable]) => ids.flatMap((id) => wiringTable[id].reads ?? [])),
  ];
  const sources = Object.fromEntries(await Promise.all(
    patched.map(async (file) => [file, await readFile(path.join(providerDirectory, file), "utf8")]),
  ));
  patchGeneratedSource(sources);
  for (const [ids, selection, wiringTable] of wiringGroups) {
    for (const id of ids) wiringTable[id].apply(sources, selection[id]);
  }
  // Extension features may ship files of their own next to the generated sources.
  for (const id of extensionIds) {
    for (const [name, template] of Object.entries(EXTENSION_WIRING[id].files ?? {})) {
      sources[name] = await readFile(path.join(ROOT, template), "utf8");
    }
  }
  await Promise.all(Object.entries(sources).map(([file, content]) => writeFile(path.join(providerDirectory, file), content)));

  await cp(path.join(ROOT, "templates", "cloudflare", "persistence.ts"), path.join(providerDirectory, "persistence.ts"));
  // --db kv leaves db/instance.ts to the project: it is the one place the store is chosen.
  await cp(path.join(ROOT, "templates", "cloudflare", "db-instance.ts"), path.join(providerDirectory, "db", "instance.ts"));
  // Baked in rather than passed as Worker bindings: options like PAR's `required` decide
  // how strict the deployed OP is, and a binding can be edited or dropped after deployment.
  let entrypoint = await readFile(path.join(ROOT, "templates", "cloudflare", "index.ts"), "utf8");
  for (const [line, selection] of [[OPTIONAL_CONFIG_LINE, optional], [EXPERIMENTAL_CONFIG_LINE, experimental], [EXTENSION_CONFIG_LINE, extension]]) {
    entrypoint = replaceOnce(entrypoint, line, line.replace("= {};", `= ${JSON.stringify(selection)};`), "Cloudflare entrypoint template");
  }
  for (const id of extensionIds) {
    entrypoint = EXTENSION_WIRING[id].entrypoint?.(entrypoint, extension[id]) ?? entrypoint;
  }
  await writeFile(path.join(sourceDirectory, "index.ts"), entrypoint);
  // Files an extension ships next to the provider are held to the same contract.
  const extensionSources = extensionIds.flatMap((id) => Object.keys(EXTENSION_WIRING[id].files ?? {})).filter((name) => name.endsWith(".ts")).map((name) => `src/oidc-provider/${name}`);
  await writeFile(path.join(appDirectory, "tsconfig.json"), `${JSON.stringify({ ...GENERATED_TSCONFIG, include: [...GENERATED_TSCONFIG.include, ...extensionSources] }, null, 2)}\n`);

  const metadata = {
    op_id: opId,
    name: config.name,
    framework: "hono",
    generator: cliPackage,
    core: rootPackage.config.maronnOidcCore,
    redirect_url: config.redirect_url,
    client_type: config.client_type,
    client_id: config.client_id,
    scopes: config.scopes,
    features: config.features,
    optional,
    experimental,
    extension,
    ...(experimentalIds.length > 0 ? { experimental_package: rootPackage.config.maronnOidcExperimental } : {}),
    generated_at: new Date().toISOString(),
  };
  await writeFile(path.join(appDirectory, "op.json"), `${JSON.stringify(metadata, null, 2)}\n`);
  return { appDirectory, entryPoint: path.join(sourceDirectory, "index.ts"), config, cliPackage, experimental, optional, extension };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [opId, configPath] = process.argv.slice(2);
  if (!opId || !configPath) throw new Error("usage: node scripts/generate-op.mjs <op_id> <config.json>");
  generateOp(opId, path.resolve(configPath)).then(({ appDirectory }) => process.stdout.write(`${appDirectory}\n`)).catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
