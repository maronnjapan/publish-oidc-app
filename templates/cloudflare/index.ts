import { Hono } from 'hono';
// Since cli 0.21 the CLI generates core itself (oidc-provider/core/), so the types come from
// the generated tree: they are the ones applyOidc() is actually compiled against.
import type { ClientInfo, SigningKey, SigningKeyProvider, TokenClientInfo } from './oidc-provider/core/index.js';
import { applyOidc } from './oidc-provider/apply.js';
import { createD1CibaAuthenticationRequestStore, createD1CibaLoginTransactionStore, createD1DeviceAuthorizationStore, createD1ProviderStores } from './oidc-provider/persistence.js';

interface Env {
  DB: D1Database;
  OP_ID: string;
  OP_ISSUER: string;
  ALLOWED_SCOPES: string;
  OIDC_CLIENT_CONFIG: string;
  OIDC_SIGNING_JWK: string;
}

type RuntimeClient = ClientInfo & TokenClientInfo & { offlineAccessAllowed?: boolean };
type SigningJwk = JsonWebKey & { kid: string; n: string; e: string };

/**
 * Enabled @maronn-openid-connect/experimental features, keyed by feature id (see
 * experimental-features.json). Written by scripts/generate-op.mjs at generation time
 * rather than read from a Worker variable: options of these opt-in groups are security
 * decisions, and a mutable binding could silently downgrade a deployed OP.
 */
const EXPERIMENTAL_FEATURES: Record<string, Record<string, unknown>> = {};

/**
 * Enabled optional features of @maronn-openid-connect/cli, keyed by feature id (see
 * optional-features.json). Written at generation time for the same reason as
 * EXPERIMENTAL_FEATURES above: these are hardening choices, and a hardening choice that a
 * later binding edit can switch off is not one.
 */
const OPTIONAL_FEATURES: Record<string, Record<string, unknown>> = {};

/**
 * Enabled extension features of @maronn-openid-connect/cli (see extension-features.json),
 * with the values the publisher typed in (google-login's OAuth client ID). Written at
 * generation time like the two groups above; scripts/generate-op.mjs also wires the
 * runtime pieces an extension needs into createWorkerApp (EXTENSION_WIRING).
 */
const EXTENSION_FEATURES: Record<string, Record<string, unknown>> = {};

let cachedSigningKey: Promise<SigningKey> | undefined;

function signingKeyProvider(jwkText: string): SigningKeyProvider {
  return {
    async getSigningKey(): Promise<SigningKey> {
      cachedSigningKey ??= (async () => {
        const privateJwk = JSON.parse(jwkText) as SigningJwk;
        const privateKey = await crypto.subtle.importKey('jwk', privateJwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
        const publicJwk = { kty: privateJwk.kty, n: privateJwk.n, e: privateJwk.e, alg: 'RS256', use: 'sig', kid: privateJwk.kid } as JsonWebKey;
        return { privateKey, publicJwk, keyId: String(privateJwk.kid) };
      })();
      return cachedSigningKey;
    },
    // The generated app calls getSigningKeys() directly (core 0.6 / cli 0.11), so a
    // single-key provider has to answer it too.
    async getSigningKeys(): Promise<SigningKey[]> {
      return [await this.getSigningKey()];
    },
  };
}

function createWorkerApp(env: Env): Hono<{ Bindings: Env; Variables: Record<string, any> }> {
  const app = new Hono<{ Bindings: Env; Variables: Record<string, any> }>();
  const client = JSON.parse(env.OIDC_CLIENT_CONFIG) as RuntimeClient;
  const scopes = JSON.parse(env.ALLOWED_SCOPES) as string[];
  const clientResolver = { findClient: async (clientId: string) => clientId === client.clientId ? client : null };

  app.use('*', async (c, next) => {
    await next();
    // Set on the finished response, not before the handler: the generated endpoints build
    // their own Response (the login, consent and logout pages among them), and headers
    // prepared on the context beforehand are not copied onto a Response a handler returns.
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
  });

  // The generated in-memory device authorization / CIBA stores would forget everything on the
  // next isolate. A feature's context hook reads the applyOidc options, and
  // scripts/generate-op.mjs patches these two hooks to prefer the D1-backed store given here.
  // Harmless when the feature was not selected: no hook reads it. Spread in so the generated
  // ApplyOidcOptions type, which does not declare them, stays satisfied. (The PAR and dynamic
  // client stores need no patch since cli 0.21: they are members of ProviderStores, which
  // createD1ProviderStores() fills in.)
  const d1FeatureStores = {
    deviceAuthorizationStore: createD1DeviceAuthorizationStore(env.DB, env.OP_ID),
    cibaAuthenticationRequestStore: createD1CibaAuthenticationRequestStore(env.DB, env.OP_ID),
    cibaLoginTransactionStore: createD1CibaLoginTransactionStore(env.DB, env.OP_ID),
  };

  applyOidc(app, {
    // allowedScopes is not a CLI setting: createProviderConfig() keeps unknown keys, so the
    // publisher's scope selection reaches every step through deps.config, where the patches
    // of scripts/generate-op.mjs enforce it (and discovery advertises it).
    config: { issuer: env.OP_ISSUER, allowedScopes: scopes } as { issuer: string },
    ...d1FeatureStores,
    signingKeyProvider: signingKeyProvider(env.OIDC_SIGNING_JWK),
    clientResolver,
    tokenClientResolver: clientResolver,
    // Request-aware factory: the D1 binding only exists per request (env).
    storage: () => createD1ProviderStores(env.DB, env.OP_ID),
    corsOrigins: '*',
  });

  app.get('/', (c) => c.json({
    issuer: env.OP_ISSUER,
    client_id: client.clientId,
    client_type: client.clientType,
    scopes_supported: scopes,
    optional_features: Object.keys(OPTIONAL_FEATURES),
    extension_features: Object.keys(EXTENSION_FEATURES),
    experimental_features: Object.keys(EXPERIMENTAL_FEATURES),
    discovery: env.OP_ISSUER + '/.well-known/openid-configuration',
  }));
  return app;
}

export default {
  fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response> {
    return Promise.resolve(createWorkerApp(env).fetch(request, env, context));
  },
} satisfies ExportedHandler<Env>;

export { createWorkerApp };
