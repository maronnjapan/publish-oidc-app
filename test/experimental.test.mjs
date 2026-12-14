import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EXPERIMENTAL_WIRING, generateOp, parseExperimentalSelection } from "../scripts/generate-op.mjs";
import { bundle, readExperimentalCatalog, supportedFeatures } from "../scripts/lib.mjs";
import { importOpWorker } from "./support/build.mjs";
import { transactionFields, withCookieJar } from "./support/cookie-jar.mjs";
import { MemoryD1, base64Url, signingEnvironment } from "./support/d1-mock.mjs";

const config = {
  name: "Experimental OP",
  redirect_url: "https://client.example/callback",
  client_type: "confidential",
  client_id: "client_exp123456789",
  client_secret: "experimental-secret-long-enough-for-testing",
  scopes: ["openid", "profile", "email"],
  features: { pkce: true, "refresh-token": true, "client-credentials": false, introspection: true, revocation: true, "request-object": true, "form-post-response-mode": false, "implicit-flow": false, "hybrid-flow": false, "oauth-authorization-server-metadata": true },
};

const temporary = await mkdtemp(path.join(os.tmpdir(), "oidc-experimental-test-"));

/** The experimental selection is baked into the generated code, so each mode is its own OP. */
async function buildWorker(opId, experimental, prepare) {
  const configPath = path.join(temporary, `${opId}.json`);
  await writeFile(configPath, JSON.stringify({ ...config, op_id: opId, experimental }));
  const generated = await generateOp(opId, configPath);
  // A hand edit of the generated OP (what a publisher does to a fail-safe default), applied
  // before bundling so a test can reach the code behind that default.
  await prepare?.(generated);
  const workerPath = path.join(temporary, `${opId}.mjs`);
  await writeFile(workerPath, await bundle(generated.entryPoint, { absWorkingDir: generated.appDirectory }));
  const worker = await importOpWorker(workerPath);
  const issuer = `https://${opId}.example.workers.dev`;
  const context = { waitUntil() {}, passThroughOnException() {} };
  return {
    generated,
    issuer,
    async client() {
      const DB = new MemoryD1();
      await DB.addUser(opId, "alice", "password-123");
      const runtimeEnv = await signingEnvironment(issuer, opId, { ...config, op_id: opId }, DB, experimental);
      return { DB, fetch: withCookieJar((request) => worker.default.fetch(request, runtimeEnv, context)) };
    },
  };
}

const required = await buildWorker("maronn-op-parreq12345", { par: { required: true } });
const optional = await buildWorker("maronn-op-paropt12345", { par: {} });
const exchange = await buildWorker("maronn-op-exch12345678", { "token-exchange": {} });
const jarm = await buildWorker("maronn-op-jarm12345678", { jarm: {} });
const device = await buildWorker("maronn-op-device1234567", { "device-authorization-grant": {} });
const idJag = await buildWorker("maronn-op-idjag12345678", { "id-jag": {} });
const ciba = await buildWorker("maronn-op-ciba12345678", { ciba: {} });
const jwtIntrospection = await buildWorker("maronn-op-jwtintro123", { "jwt-introspection-response": {} });
const logout = await buildWorker("maronn-op-logout1234567", { "rp-initiated-logout": {} });
const registration = await buildWorker("maronn-op-dcr12345678901", { "dynamic-client-registration": {} });
const wag = await buildWorker("maronn-op-wag1234567890", { "wag-draft-02": {} });

/** The Workload Identity Provider the trusted WAG OP below registers by hand. */
const WAG_IDP = "https://workload-idp.example";
const wagIdpKeys = await webcrypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const wagIdpJwk = { ...(await webcrypto.subtle.exportKey("jwk", wagIdpKeys.publicKey)), alg: "RS256", use: "sig", kid: "wag-idp" };
const wagTrusted = await buildWorker("maronn-op-wagtrust12345", { "wag-draft-02": {} }, async (generated) => {
  const file = path.join(generated.appDirectory, "src/oidc-provider/features/wag-draft-02/config.ts");
  const source = await readFile(file, "utf8");
  const marker = "registrations: [] as WagDraft02RegistrationConfig[],";
  assert.ok(source.includes(marker), "the generated wagDraft02Config moved; update this test");
  // The policy grants `phone`, which the OP knows but the publisher did not select.
  const registration = `{ id: "idp", issuer: ${JSON.stringify(WAG_IDP)}, jwks: { keys: [${JSON.stringify(wagIdpJwk)}] }, permissions: () => ({ scopes: ["profile", "phone"], resources: ["https://api.example"] }) }`;
  await writeFile(file, source.replace(marker, `registrations: [${registration}] as WagDraft02RegistrationConfig[],`));
});

/** Decodes a JWT's payload without verifying the signature (RS256 signing is CLI/package-owned and covered by its own conformance suite; this repository's wiring is what these tests exercise). */
function decodeJwtPayload(jwt) {
  const [, payload] = jwt.split(".");
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

/** The "name=value" pair of a Set-Cookie response header, dropping its attributes. */
function cookiePair(response) {
  return (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function pushAuthorizationRequest(fetchWorker, issuer, overrides = {}) {
  const verifier = "a".repeat(64);
  const challenge = base64Url(new Uint8Array(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const body = new URLSearchParams({
    response_type: "code",
    client_id: config.client_id,
    client_secret: config.client_secret,
    redirect_uri: config.redirect_url,
    scope: "openid profile email",
    state: "par-state",
    nonce: "par-nonce",
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...overrides,
  });
  const response = await fetchWorker(new Request(`${issuer}/par`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body }));
  return { response, verifier };
}

/** Drives login + consent for an authorization request that already reached /login. */
async function completeLogin(fetchWorker, issuer, location) {
  const loginUrl = new URL(location, issuer);
  const csrfToken = (await (await fetchWorker(new Request(loginUrl))).text()).match(/name="csrf_token" value="([^"]+)"/)?.[1];
  const login = await fetchWorker(new Request(loginUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...transactionFields(loginUrl), csrf_token: csrfToken, username: "alice", password: "password-123" }) }));
  const consentUrl = new URL(login.headers.get("location"), issuer);
  const consent = await fetchWorker(new Request(consentUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...transactionFields(consentUrl), csrf_token: csrfToken, action: "approve" }) }));
  return new URL(consent.headers.get("location"));
}

test("the catalog only advertises features the CLI and the generator both know", async () => {
  const catalog = await readExperimentalCatalog();
  const supported = supportedFeatures(catalog);
  assert.deepEqual(supported.map((feature) => feature.id).sort(), ["ciba", "device-authorization-grant", "dynamic-client-registration", "id-jag", "jarm", "jwt-introspection-response", "par", "rp-initiated-logout", "token-exchange", "wag-draft-02"]);
  const cliHelp = await readFile("node_modules/@maronn-openid-connect/cli/dist/registry.js", "utf8");
  for (const feature of supported) {
    assert.match(feature.subpath, /^@maronn-openid-connect\/experimental\//);
    // The portal offers whatever is `supported`. Without matching wiring — and without
    // the CLI knowing the id — the request would pass validation, burn the caller's
    // daily quota, and only then fail in CI.
    assert.ok(Object.prototype.hasOwnProperty.call(EXPERIMENTAL_WIRING, feature.id), `${feature.id} has no EXPERIMENTAL_WIRING entry (docs/experimental.md)`);
    assert.match(cliHelp, new RegExp(`'${feature.id}'`), `${feature.id} is not in the pinned CLI's EXPERIMENTAL_FEATURES`);
  }
});

test("experimental option defaults are applied consistently by the generator", async () => {
  const catalog = await readExperimentalCatalog();
  assert.deepEqual(parseExperimentalSelection({ par: {} }, catalog), { par: { required: false } });
  assert.deepEqual(parseExperimentalSelection({ par: null }, catalog), { par: { required: false } });
  assert.deepEqual(parseExperimentalSelection({ "token-exchange": {} }, catalog), { "token-exchange": {} });
  assert.deepEqual(parseExperimentalSelection(undefined, catalog), {});
  assert.throws(() => parseExperimentalSelection({ dpop: {} }, catalog), /is not supported/);
  assert.throws(() => parseExperimentalSelection({ par: { nope: true } }, catalog), /is not supported/);
});

test("an OP without experimental features generates neither the routes nor the metadata", async () => {
  const plain = await buildWorker("maronn-op-plain1234567", {});
  const { fetch: fetchWorker } = await plain.client();
  const metadata = await (await fetchWorker(new Request(`${plain.issuer}/.well-known/openid-configuration`))).json();
  assert.equal("pushed_authorization_request_endpoint" in metadata, false);
  assert.ok(!metadata.grant_types_supported.includes("urn:ietf:params:oauth:grant-type:token-exchange"));
  assert.equal((await fetchWorker(new Request(`${plain.issuer}/par`, { method: "POST" }))).status, 404);
  assert.deepEqual(JSON.parse(await readFile(path.join(plain.generated.appDirectory, "op.json"), "utf8")).experimental, {});
});

test("discovery advertises the pushed authorization request endpoint", async () => {
  const { fetch: fetchWorker } = await required.client();
  const metadata = await (await fetchWorker(new Request(`${required.issuer}/.well-known/openid-configuration`))).json();
  assert.equal(metadata.pushed_authorization_request_endpoint, `${required.issuer}/par`);
  assert.equal(metadata.require_pushed_authorization_requests, true);
  assert.deepEqual(metadata.scopes_supported, config.scopes);

  const optionalMetadata = await (await (await optional.client()).fetch(new Request(`${optional.issuer}/.well-known/openid-configuration`))).json();
  assert.notEqual(optionalMetadata.require_pushed_authorization_requests, true);
});

test("a pushed request_uri drives the authorization code flow to a token", async () => {
  const { DB, fetch: fetchWorker } = await required.client();
  const { response: pushed, verifier } = await pushAuthorizationRequest(fetchWorker, required.issuer);
  assert.equal(pushed.status, 201, await pushed.clone().text());
  assert.match(pushed.headers.get("cache-control"), /no-store/);
  const pushedBody = await pushed.json();
  assert.match(pushedBody.request_uri, /^urn:ietf:params:oauth:request_uri:/);
  assert.ok(pushedBody.expires_in > 0);
  // The pushed request is persisted to the shared D1, not to worker memory.
  assert.ok(DB.kindsInUse().includes("par-request:"));
  // Client credentials must never be stored alongside the pushed parameters.
  assert.ok([...DB.records.values()].every((row) => !row.value_json.includes(config.client_secret)));

  const authorizeUrl = new URL(`${required.issuer}/authorize`);
  authorizeUrl.searchParams.set("client_id", config.client_id);
  authorizeUrl.searchParams.set("request_uri", pushedBody.request_uri);
  const authorize = await fetchWorker(new Request(authorizeUrl));
  assert.equal(authorize.status, 302, await authorize.clone().text());

  const callback = await completeLogin(fetchWorker, required.issuer, authorize.headers.get("location"));
  assert.equal(callback.searchParams.get("state"), "par-state");
  const code = callback.searchParams.get("code");
  assert.ok(code);

  const tokenResponse = await fetchWorker(new Request(`${required.issuer}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: config.redirect_url, client_id: config.client_id, client_secret: config.client_secret, code_verifier: verifier }) }));
  assert.equal(tokenResponse.status, 200, await tokenResponse.clone().text());
  assert.ok((await tokenResponse.json()).access_token);
});

test("a request_uri is single use, including under concurrency", async () => {
  const { fetch: fetchWorker } = await required.client();
  const { response: pushed } = await pushAuthorizationRequest(fetchWorker, required.issuer);
  const authorizeUrl = new URL(`${required.issuer}/authorize`);
  authorizeUrl.searchParams.set("client_id", config.client_id);
  authorizeUrl.searchParams.set("request_uri", (await pushed.json()).request_uri);
  assert.equal((await fetchWorker(new Request(authorizeUrl))).status, 302);
  assert.equal((await fetchWorker(new Request(authorizeUrl))).status, 400);

  const { fetch: raceFetch } = await required.client();
  const { response: racePushed } = await pushAuthorizationRequest(raceFetch, required.issuer);
  const raceUrl = new URL(`${required.issuer}/authorize`);
  raceUrl.searchParams.set("client_id", config.client_id);
  raceUrl.searchParams.set("request_uri", (await racePushed.json()).request_uri);
  const raced = await Promise.all([raceFetch(new Request(raceUrl)), raceFetch(new Request(raceUrl))]);
  assert.deepEqual(raced.map((response) => response.status).sort(), [302, 400], "only one racing request may spend the pushed reference");
});

test("required mode rejects an authorization request without a pushed request_uri", async () => {
  const { fetch: fetchWorker } = await required.client();
  const authorizeUrl = new URL(`${required.issuer}/authorize`);
  for (const [name, value] of Object.entries({ response_type: "code", client_id: config.client_id, redirect_uri: config.redirect_url, scope: "openid", state: "s", code_challenge: "x".repeat(43), code_challenge_method: "S256" })) authorizeUrl.searchParams.set(name, value);
  assert.equal((await fetchWorker(new Request(authorizeUrl))).status, 400);
});

test("optional mode still accepts a plain authorization request", async () => {
  const { fetch: fetchWorker } = await optional.client();
  const authorizeUrl = new URL(`${optional.issuer}/authorize`);
  for (const [name, value] of Object.entries({ response_type: "code", client_id: config.client_id, redirect_uri: config.redirect_url, scope: "openid", state: "plain", code_challenge: "x".repeat(43), code_challenge_method: "S256" })) authorizeUrl.searchParams.set(name, value);
  const response = await fetchWorker(new Request(authorizeUrl));
  assert.equal(response.status, 302);
  assert.match(response.headers.get("location"), /\/login(\?|$)/);
});

test("the pushed endpoint authenticates the client and enforces the selected scopes", async () => {
  const { fetch: fetchWorker } = await required.client();

  const wrongSecret = await pushAuthorizationRequest(fetchWorker, required.issuer, { client_secret: "not-the-registered-secret-value" });
  assert.equal(wrongSecret.response.status, 401);
  assert.equal((await wrongSecret.response.json()).error, "invalid_client");

  const unsupportedScope = await pushAuthorizationRequest(fetchWorker, required.issuer, { scope: "openid address" });
  assert.equal(unsupportedScope.response.status, 400);
  assert.equal((await unsupportedScope.response.json()).error, "invalid_scope");

  const nested = await pushAuthorizationRequest(fetchWorker, required.issuer, { request_uri: "urn:ietf:params:oauth:request_uri:forged" });
  assert.equal(nested.response.status, 400);
});

test("a request_uri cannot be redeemed by a different client id", async () => {
  const { fetch: fetchWorker } = await required.client();
  const { response: pushed } = await pushAuthorizationRequest(fetchWorker, required.issuer);
  const authorizeUrl = new URL(`${required.issuer}/authorize`);
  authorizeUrl.searchParams.set("client_id", "client_someoneelse12");
  authorizeUrl.searchParams.set("request_uri", (await pushed.json()).request_uri);
  assert.equal((await fetchWorker(new Request(authorizeUrl))).status, 400);
});

/** Runs a full authorization-code flow and returns the issued token response. */
async function issueAccessToken(fetchWorker, issuer) {
  const verifier = "a".repeat(64);
  const challenge = base64Url(new Uint8Array(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const authorizeUrl = new URL(`${issuer}/authorize`);
  for (const [name, value] of Object.entries({ response_type: "code", client_id: config.client_id, redirect_uri: config.redirect_url, scope: "openid profile email", state: "x", nonce: "n", code_challenge: challenge, code_challenge_method: "S256" })) authorizeUrl.searchParams.set(name, value);
  const authorize = await fetchWorker(new Request(authorizeUrl));
  const callback = await completeLogin(fetchWorker, issuer, authorize.headers.get("location"));
  const response = await fetchWorker(new Request(`${issuer}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: callback.searchParams.get("code"), redirect_uri: config.redirect_url, client_id: config.client_id, client_secret: config.client_secret, code_verifier: verifier }) }));
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

test("token exchange narrows an issued access token", async () => {
  const { fetch: fetchWorker } = await exchange.client();
  const metadata = await (await fetchWorker(new Request(`${exchange.issuer}/.well-known/openid-configuration`))).json();
  assert.ok(metadata.grant_types_supported.includes("urn:ietf:params:oauth:grant-type:token-exchange"));

  const tokens = await issueAccessToken(fetchWorker, exchange.issuer);
  assert.ok(tokens.access_token);

  const exchanged = await fetchWorker(new Request(`${exchange.issuer}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: tokens.access_token,
      subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
      scope: "openid profile",
      client_id: config.client_id,
      client_secret: config.client_secret,
    }),
  }));
  assert.equal(exchanged.status, 200, await exchanged.clone().text());
  const result = await exchanged.json();
  assert.ok(result.access_token);
  assert.equal(result.issued_token_type, "urn:ietf:params:oauth:token-type:access_token");
  assert.equal(result.scope, "openid profile", "the exchanged token must carry only the narrowed scopes");
  assert.notEqual(result.access_token, tokens.access_token);
});

test("token exchange rejects a target that is not on the allow list", async () => {
  const { fetch: fetchWorker } = await exchange.client();
  const tokens = await issueAccessToken(fetchWorker, exchange.issuer);
  const response = await fetchWorker(new Request(`${exchange.issuer}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: tokens.access_token,
      subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
      audience: "https://downstream.example",
      client_id: config.client_id,
      client_secret: config.client_secret,
    }),
  }));
  assert.equal(response.status, 400, await response.clone().text());
  // allowedTargets is empty by default, so naming any downstream service is rejected
  // rather than silently honoured (fail safe, see docs/experimental.md).
  assert.equal((await response.json()).error, "invalid_target");
});

test("token exchange rejects an unknown subject token", async () => {
  const { fetch: fetchWorker } = await exchange.client();
  const response = await fetchWorker(new Request(`${exchange.issuer}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: "not-a-real-token",
      subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
      client_id: config.client_id,
      client_secret: config.client_secret,
    }),
  }));
  assert.equal(response.status, 400);
});

test("jarm: discovery advertises the JWT response modes only when jarm is enabled", async () => {
  const { fetch: fetchWorker } = await jarm.client();
  const metadata = await (await fetchWorker(new Request(`${jarm.issuer}/.well-known/openid-configuration`))).json();
  assert.deepEqual(metadata.response_modes_supported, ["query", "query.jwt", "jwt"]);
  assert.deepEqual(metadata.authorization_signing_alg_values_supported, ["RS256"]);

  const { fetch: plainFetch } = await exchange.client();
  const plainMetadata = await (await plainFetch(new Request(`${exchange.issuer}/.well-known/openid-configuration`))).json();
  assert.deepEqual(plainMetadata.response_modes_supported, ["query"]);
  assert.equal("authorization_signing_alg_values_supported" in plainMetadata, false);
});

test("jarm: an authorization request outside the selected scopes gets its invalid_scope error as a signed JWT", async () => {
  const { fetch: fetchWorker } = await jarm.client();
  const authorizeUrl = new URL(`${jarm.issuer}/authorize`);
  for (const [name, value] of Object.entries({ response_type: "code", client_id: config.client_id, redirect_uri: config.redirect_url, scope: "openid address", state: "jarm-scope-error", response_mode: "query.jwt", code_challenge: "x".repeat(43), code_challenge_method: "S256" })) authorizeUrl.searchParams.set(name, value);
  const response = await fetchWorker(new Request(authorizeUrl));
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get("location"));
  // JARM Section 2.1: no plain error / error_description / state parameter is added
  // alongside the signed response.
  assert.deepEqual([...location.searchParams.keys()], ["response"]);
  const payload = decodeJwtPayload(location.searchParams.get("response"));
  assert.equal(payload.error, "invalid_scope");
  assert.equal(payload.state, "jarm-scope-error");
});

test("jarm: response_mode=jwt drives the full flow to a token via the signed response", async () => {
  const { fetch: fetchWorker } = await jarm.client();
  const verifier = "a".repeat(64);
  const challenge = base64Url(new Uint8Array(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const authorizeUrl = new URL(`${jarm.issuer}/authorize`);
  for (const [name, value] of Object.entries({ response_type: "code", client_id: config.client_id, redirect_uri: config.redirect_url, scope: "openid profile email", state: "jarm-state", nonce: "jarm-nonce", response_mode: "jwt", code_challenge: challenge, code_challenge_method: "S256" })) authorizeUrl.searchParams.set(name, value);
  const authorize = await fetchWorker(new Request(authorizeUrl));
  assert.equal(authorize.status, 302, await authorize.clone().text());

  // The redirect to /login is unaffected by JARM; only the final authorization response is
  // signed, so the shared completeLogin() helper drives it exactly like the other tests.
  const callback = await completeLogin(fetchWorker, jarm.issuer, authorize.headers.get("location"));
  assert.deepEqual([...callback.searchParams.keys()], ["response"]);
  const payload = decodeJwtPayload(callback.searchParams.get("response"));
  assert.equal(payload.iss, jarm.issuer);
  assert.equal(payload.aud, config.client_id);
  assert.equal(payload.state, "jarm-state");
  assert.ok(payload.code);

  const tokenResponse = await fetchWorker(new Request(`${jarm.issuer}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: payload.code, redirect_uri: config.redirect_url, client_id: config.client_id, client_secret: config.client_secret, code_verifier: verifier }) }));
  assert.equal(tokenResponse.status, 200, await tokenResponse.clone().text());
  assert.ok((await tokenResponse.json()).access_token);
});

async function requestDeviceAuthorization(fetchWorker, issuer, overrides = {}) {
  const body = new URLSearchParams({
    client_id: config.client_id,
    client_secret: config.client_secret,
    scope: "openid profile email",
    ...overrides,
  });
  return fetchWorker(new Request(`${issuer}/device_authorization`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body }));
}

/** Drives the /device verification UI (code entry -> login -> approve) to completion. */
async function completeDeviceApproval(fetchWorker, issuer, userCode) {
  const entry = await fetchWorker(new Request(`${issuer}/device`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ user_code: userCode }) }));
  assert.equal(entry.status, 200, await entry.clone().text());
  const bindingCookie = cookiePair(entry);
  const loginCsrf = (await entry.clone().text()).match(/name="csrf_token" value="([^"]+)"/)?.[1];

  const login = await fetchWorker(new Request(`${issuer}/device/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: bindingCookie },
    body: new URLSearchParams({ user_code: userCode, csrf_token: loginCsrf, username: "alice", password: "password-123" }),
  }));
  assert.equal(login.status, 200, await login.clone().text());
  const sessionCookie = cookiePair(login);
  const approveCsrf = (await login.clone().text()).match(/name="csrf_token" value="([^"]+)"/)?.[1];

  const approve = await fetchWorker(new Request(`${issuer}/device/approve`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: `${bindingCookie}; ${sessionCookie}` },
    body: new URLSearchParams({ user_code: userCode, csrf_token: approveCsrf, decision: "approve" }),
  }));
  assert.equal(approve.status, 200, await approve.clone().text());
}

test("device: discovery advertises the device endpoint and grant only when enabled", async () => {
  const { fetch: fetchWorker } = await device.client();
  const metadata = await (await fetchWorker(new Request(`${device.issuer}/.well-known/openid-configuration`))).json();
  assert.equal(metadata.device_authorization_endpoint, `${device.issuer}/device_authorization`);
  assert.ok(metadata.grant_types_supported.includes("urn:ietf:params:oauth:grant-type:device_code"));

  const { fetch: plainFetch } = await exchange.client();
  const plainMetadata = await (await plainFetch(new Request(`${exchange.issuer}/.well-known/openid-configuration`))).json();
  assert.equal("device_authorization_endpoint" in plainMetadata, false);
  assert.ok(!plainMetadata.grant_types_supported.includes("urn:ietf:params:oauth:grant-type:device_code"));
});

test("device: /device_authorization enforces the selected scopes and persists to the shared D1", async () => {
  const { DB, fetch: fetchWorker } = await device.client();
  const unsupported = await requestDeviceAuthorization(fetchWorker, device.issuer, { scope: "openid address" });
  assert.equal(unsupported.status, 400);
  assert.equal((await unsupported.json()).error, "invalid_scope");

  const response = await requestDeviceAuthorization(fetchWorker, device.issuer);
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json();
  assert.ok(body.device_code);
  assert.ok(body.user_code);
  assert.equal(body.verification_uri, `${device.issuer}/device`);
  assert.ok(DB.kindsInUse().includes("device-authorization:"));
  assert.ok(DB.kindsInUse().includes("device-authorization-user-code:"));
  // The record_key is a SHA-256 digest, not the raw device_code/user_code (same guarantee
  // the PAR store's own test above checks): only the value stored under it may name them.
  assert.equal([...DB.records.keys()].some((key) => key.includes(body.device_code) || key.includes(body.user_code)), false);
});

test("device: polling before approval answers authorization_pending", async () => {
  const { fetch: fetchWorker } = await device.client();
  const { device_code } = await (await requestDeviceAuthorization(fetchWorker, device.issuer)).json();
  const poll = await fetchWorker(new Request(`${device.issuer}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code, client_id: config.client_id, client_secret: config.client_secret }) }));
  assert.equal(poll.status, 400);
  assert.equal((await poll.json()).error, "authorization_pending");
});

test("device: approving the verification UI lets the polling client redeem tokens, once", async () => {
  const { fetch: fetchWorker } = await device.client();
  const { device_code, user_code } = await (await requestDeviceAuthorization(fetchWorker, device.issuer)).json();
  await completeDeviceApproval(fetchWorker, device.issuer, user_code);

  const poll = await fetchWorker(new Request(`${device.issuer}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code, client_id: config.client_id, client_secret: config.client_secret }) }));
  assert.equal(poll.status, 200, await poll.clone().text());
  const tokens = await poll.json();
  assert.ok(tokens.access_token);
  assert.ok(tokens.id_token);

  // RFC 8628 §3.5: single use. A second poll for the same device_code must fail.
  const replay = await fetchWorker(new Request(`${device.issuer}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code, client_id: config.client_id, client_secret: config.client_secret }) }));
  assert.equal(replay.status, 400);
});

/** A syntactically valid but never-trusted ID-JAG-shaped assertion, for the redemption test below. */
function fakeIdJagAssertion(issuer) {
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "oauth-id-jag+jwt", kid: "fake" }));
  const payload = base64Url(JSON.stringify({ iss: issuer, aud: idJag.issuer, sub: "someone", exp: Math.floor(Date.now() / 1000) + 300, iat: Math.floor(Date.now() / 1000) }));
  return `${header}.${payload}.${base64Url("not-a-real-signature")}`;
}

test("id-jag: discovery advertises the identity-chaining metadata and both grants only when enabled", async () => {
  const metadata = await (await (await idJag.client()).fetch(new Request(`${idJag.issuer}/.well-known/openid-configuration`))).json();
  assert.ok(metadata.grant_types_supported.includes("urn:ietf:params:oauth:grant-type:token-exchange"));
  assert.ok(metadata.grant_types_supported.includes("urn:ietf:params:oauth:grant-type:jwt-bearer"));
  assert.deepEqual(metadata.identity_chaining_requested_token_types_supported, ["urn:ietf:params:oauth:token-type:id-jag"]);
  assert.deepEqual(metadata.authorization_grant_profiles_supported, ["urn:ietf:params:oauth:grant-profile:id-jag"]);

  const { fetch: plainFetch } = await device.client();
  const plainMetadata = await (await plainFetch(new Request(`${device.issuer}/.well-known/openid-configuration`))).json();
  assert.equal("identity_chaining_requested_token_types_supported" in plainMetadata, false);
  assert.ok(!plainMetadata.grant_types_supported.includes("urn:ietf:params:oauth:grant-type:jwt-bearer"));
});

test("id-jag: issuance is registered on the client but fails safe with an empty allow list", async () => {
  const { fetch: fetchWorker } = await idJag.client();
  const tokens = await issueAccessToken(fetchWorker, idJag.issuer);
  assert.ok(tokens.id_token, "the openid-scoped flow must issue an ID Token to use as the subject_token");

  const response = await fetchWorker(new Request(`${idJag.issuer}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      requested_token_type: "urn:ietf:params:oauth:token-type:id-jag",
      subject_token: tokens.id_token,
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
      audience: "https://resource-as.example",
      client_id: config.client_id,
      client_secret: config.client_secret,
    }),
  }));
  assert.equal(response.status, 400, await response.clone().text());
  // allowedAudiences is empty by default (fail safe, see docs/experimental.md), so the
  // request is rejected on the audience check rather than on client authorization — proof
  // that the token-exchange grant was actually registered on the client (clientGrantTypes).
  assert.equal((await response.json()).error, "invalid_target");
});

test("id-jag: redemption is registered on the client but fails safe with no trusted identity provider", async () => {
  const { fetch: fetchWorker } = await idJag.client();
  const response = await fetchWorker(new Request(`${idJag.issuer}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: fakeIdJagAssertion("https://untrusted-idp.example"),
      client_id: config.client_id,
      client_secret: config.client_secret,
    }),
  }));
  assert.equal(response.status, 400, await response.clone().text());
  // trustedIdentityProviders is empty by default (fail safe), so the request is rejected as
  // an untrusted assertion rather than on client authorization — proof that the jwt-bearer
  // grant was actually registered on the client (clientGrantTypes).
  assert.equal((await response.json()).error, "invalid_grant");
});

/** The named Set-Cookie value among possibly several on one response (fetch's getSetCookie()). */
function namedCookie(response, name) {
  const cookies = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get("set-cookie") ?? ""];
  return (cookies.find((cookie) => cookie.startsWith(`${name}=`)) ?? "").split(";")[0];
}

async function requestBackchannelAuthentication(fetchWorker, issuer, overrides = {}) {
  const body = new URLSearchParams({
    client_id: config.client_id,
    client_secret: config.client_secret,
    scope: "openid profile",
    login_hint: "alice",
    ...overrides,
  });
  return fetchWorker(new Request(`${issuer}/backchannel_authentication`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body }));
}

/** Drives the /ciba authentication device UI (sign in -> approve) to completion. */
async function completeCibaApproval(fetchWorker, issuer) {
  const entry = await fetchWorker(new Request(`${issuer}/ciba`));
  assert.equal(entry.status, 200, await entry.clone().text());
  const bindingCookie = cookiePair(entry);
  const entryHtml = await entry.clone().text();
  const loginTransactionId = entryHtml.match(/name="login_transaction_id" value="([^"]+)"/)?.[1];
  const loginCsrf = entryHtml.match(/name="csrf_token" value="([^"]+)"/)?.[1];
  assert.ok(loginTransactionId && loginCsrf);

  const login = await fetchWorker(new Request(`${issuer}/ciba/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: bindingCookie },
    body: new URLSearchParams({ login_transaction_id: loginTransactionId, csrf_token: loginCsrf, username: "alice", password: "password-123" }),
  }));
  assert.equal(login.status, 200, await login.clone().text());
  const sessionCookie = namedCookie(login, "session_id");
  const loginHtml = await login.clone().text();
  const authReqId = loginHtml.match(/name="auth_req_id" value="([^"]+)"/)?.[1];
  const approveCsrf = loginHtml.match(/name="csrf_token" value="([^"]+)"/)?.[1];
  assert.ok(sessionCookie && authReqId && approveCsrf);

  const approve = await fetchWorker(new Request(`${issuer}/ciba/approve`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: sessionCookie },
    body: new URLSearchParams({ auth_req_id: authReqId, csrf_token: approveCsrf, decision: "approve" }),
  }));
  assert.equal(approve.status, 200, await approve.clone().text());
}

test("ciba: discovery advertises the backchannel authentication endpoint and grant only when enabled", async () => {
  const metadata = await (await (await ciba.client()).fetch(new Request(`${ciba.issuer}/.well-known/openid-configuration`))).json();
  assert.equal(metadata.backchannel_authentication_endpoint, `${ciba.issuer}/backchannel_authentication`);
  assert.deepEqual(metadata.backchannel_token_delivery_modes_supported, ["poll"]);
  assert.ok(metadata.grant_types_supported.includes("urn:openid:params:grant-type:ciba"));

  const { fetch: plainFetch } = await device.client();
  const plainMetadata = await (await plainFetch(new Request(`${device.issuer}/.well-known/openid-configuration`))).json();
  assert.equal("backchannel_authentication_endpoint" in plainMetadata, false);
  assert.ok(!plainMetadata.grant_types_supported.includes("urn:openid:params:grant-type:ciba"));
});

test("ciba: /backchannel_authentication enforces the selected scopes and persists to the shared D1", async () => {
  const { DB, fetch: fetchWorker } = await ciba.client();
  const unsupported = await requestBackchannelAuthentication(fetchWorker, ciba.issuer, { scope: "openid address" });
  assert.equal(unsupported.status, 400);
  assert.equal((await unsupported.json()).error, "invalid_scope");

  const response = await requestBackchannelAuthentication(fetchWorker, ciba.issuer);
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json();
  assert.ok(body.auth_req_id);
  assert.equal(body.interval, 5);
  assert.ok(DB.kindsInUse().includes("ciba-request:"));
  // The record_key is a SHA-256 digest of auth_req_id, not the value itself (same guarantee
  // as PAR's and device authorization's own tests): only the stored value may name it.
  assert.equal([...DB.records.keys()].some((key) => key.includes(body.auth_req_id)), false);
});

test("ciba: polling before approval answers authorization_pending", async () => {
  const { fetch: fetchWorker } = await ciba.client();
  const { auth_req_id } = await (await requestBackchannelAuthentication(fetchWorker, ciba.issuer)).json();
  const poll = await fetchWorker(new Request(`${ciba.issuer}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:openid:params:grant-type:ciba", auth_req_id, client_id: config.client_id, client_secret: config.client_secret }) }));
  assert.equal(poll.status, 400);
  assert.equal((await poll.json()).error, "authorization_pending");
});

test("ciba: approving the authentication device UI lets the polling client redeem tokens, once", async () => {
  const { fetch: fetchWorker } = await ciba.client();
  const { auth_req_id } = await (await requestBackchannelAuthentication(fetchWorker, ciba.issuer)).json();
  await completeCibaApproval(fetchWorker, ciba.issuer);

  const poll = await fetchWorker(new Request(`${ciba.issuer}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:openid:params:grant-type:ciba", auth_req_id, client_id: config.client_id, client_secret: config.client_secret }) }));
  assert.equal(poll.status, 200, await poll.clone().text());
  const tokens = await poll.json();
  assert.ok(tokens.access_token);
  assert.ok(tokens.id_token);
  assert.match(tokens.scope, /\bprofile\b/);

  // The auth_req_id is single use (consume()), same guarantee as PAR's request_uri and
  // device authorization's device_code above. A second poll must fail.
  const replay = await fetchWorker(new Request(`${ciba.issuer}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:openid:params:grant-type:ciba", auth_req_id, client_id: config.client_id, client_secret: config.client_secret }) }));
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).error, "invalid_grant");
});

test("jwt-introspection-response: discovery advertises the signing alg only when enabled", async () => {
  const metadata = await (await (await jwtIntrospection.client()).fetch(new Request(`${jwtIntrospection.issuer}/.well-known/openid-configuration`))).json();
  assert.deepEqual(metadata.introspection_signing_alg_values_supported, ["RS256"]);

  const { fetch: plainFetch } = await device.client();
  const plainMetadata = await (await plainFetch(new Request(`${device.issuer}/.well-known/openid-configuration`))).json();
  assert.equal("introspection_signing_alg_values_supported" in plainMetadata, false);
});

test("jwt-introspection-response: a caller that asks for the JWT media type gets a signed response, everyone else gets the same JSON as before", async () => {
  const { fetch: fetchWorker } = await jwtIntrospection.client();
  const tokens = await issueAccessToken(fetchWorker, jwtIntrospection.issuer);

  const plainResponse = await fetchWorker(new Request(`${jwtIntrospection.issuer}/introspect`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: tokens.access_token, client_id: config.client_id, client_secret: config.client_secret }) }));
  assert.equal(plainResponse.status, 200, await plainResponse.clone().text());
  assert.match(plainResponse.headers.get("content-type") ?? "", /application\/json/);
  const plainBody = await plainResponse.json();
  assert.equal(plainBody.active, true);

  const jwtResponse = await fetchWorker(new Request(`${jwtIntrospection.issuer}/introspect`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/token-introspection+jwt" }, body: new URLSearchParams({ token: tokens.access_token, client_id: config.client_id, client_secret: config.client_secret }) }));
  assert.equal(jwtResponse.status, 200, await jwtResponse.clone().text());
  assert.equal(jwtResponse.headers.get("content-type"), "application/token-introspection+jwt");
  const jwt = await jwtResponse.text();
  const segments = jwt.split(".");
  assert.equal(segments.length, 3, "the response must be a compact JWS");
  const payload = decodeJwtPayload(jwt);
  // RFC 9701 §4: the actual introspection result travels as a "token_introspection" claim.
  assert.equal(payload.token_introspection.active, true);
});

test("rp-initiated-logout: discovery advertises end_session_endpoint only when enabled", async () => {
  const metadata = await (await (await logout.client()).fetch(new Request(`${logout.issuer}/.well-known/openid-configuration`))).json();
  assert.equal(metadata.end_session_endpoint, `${logout.issuer}/logout`);

  const { fetch: plainFetch } = await device.client();
  const plainMetadata = await (await plainFetch(new Request(`${device.issuer}/.well-known/openid-configuration`))).json();
  assert.equal("end_session_endpoint" in plainMetadata, false);
});

test("rp-initiated-logout: a logout request shows a confirmation, and approving without the paired cookie ends nothing", async () => {
  const { fetch: fetchWorker } = await logout.client();
  const confirmation = await fetchWorker(new Request(`${logout.issuer}/logout?client_id=${config.client_id}`));
  assert.equal(confirmation.status, 200);
  assert.match(confirmation.headers.get("set-cookie") ?? "", /oidc_logout_confirm=/);
  const csrfToken = (await confirmation.text()).match(/name="csrf_token" value="([^"]+)"/)?.[1];
  assert.ok(csrfToken, "the confirmation form must carry a csrf_token");

  // The form value alone is never accepted: the HttpOnly cookie has to come back with it, so
  // a forged cross-site POST fails. An allow list is empty by default, so there is no redirect.
  const forged = await fetchWorker.raw(new Request(`${logout.issuer}/logout/approve`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf_token: csrfToken }) }));
  assert.equal(forged.status, 400);
  assert.equal(forged.headers.get("location"), null);
});

const registrationRequest = (issuer, metadata) => new Request(`${issuer}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(metadata) });

test("dynamic-client-registration: discovery advertises registration_endpoint only when enabled", async () => {
  const metadata = await (await (await registration.client()).fetch(new Request(`${registration.issuer}/.well-known/openid-configuration`))).json();
  assert.equal(metadata.registration_endpoint, `${registration.issuer}/register`);

  const { fetch: plainFetch } = await device.client();
  const plainMetadata = await (await plainFetch(new Request(`${device.issuer}/.well-known/openid-configuration`))).json();
  assert.equal("registration_endpoint" in plainMetadata, false);
});

test("dynamic-client-registration: a registered client is stored in the shared D1 and resolves on the next request", async () => {
  const { DB, fetch: fetchWorker } = await registration.client();
  const created = await fetchWorker(registrationRequest(registration.issuer, { redirect_uris: ["https://rp.example.com/callback"], client_name: "dcr test" }));
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.ok(body.client_id);
  assert.equal(DB.kindsInUse().includes("dynamic-client:"), true, "the registration must live in oidc_records, not in isolate memory");

  // The generated resolver wrapper must read the D1 store, not the module-level one: only a
  // client the Worker can look up again reaches the login screen instead of an error page.
  const authorize = await fetchWorker.raw(new Request(`${registration.issuer}/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: body.client_id,
    redirect_uri: "https://rp.example.com/callback",
    scope: "openid",
    state: "s",
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
  })}`));
  assert.equal(authorize.status, 302);
  assert.match(authorize.headers.get("location") ?? "", /\/login/);
});

test("dynamic-client-registration: a registered client is not visible to another OP", async () => {
  const { fetch: fetchWorker } = await registration.client();
  const created = await (await fetchWorker(registrationRequest(registration.issuer, { redirect_uris: ["https://rp.example.com/callback"] }))).json();
  const other = await registration.client();
  const authorize = await other.fetch.raw(new Request(`${registration.issuer}/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: created.client_id,
    redirect_uri: "https://rp.example.com/callback",
    scope: "openid",
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
  })}`));
  assert.notEqual(authorize.status, 302, "a different database must not know the client");
});

test("dynamic-client-registration: the endpoint does not exist unless the feature was selected", async () => {
  const { fetch: plainFetch } = await device.client();
  const response = await plainFetch.raw(registrationRequest(device.issuer, { redirect_uris: ["https://rp.example.com/callback"] }));
  assert.equal(response.status, 404);
});

/** A WAG assertion (draft-02 §5.1) for the trusted OP above, signed by WAG_IDP's key. */
async function wagAssertion(audience, claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "oauth-wag+jwt", kid: "wag-idp" }));
  const payload = base64Url(JSON.stringify({ iss: WAG_IDP, sub: "agent-1", aud: audience, exp: now + 300, iat: now, jti: webcrypto.randomUUID(), scope: "profile phone", ...claims }));
  const signature = await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", wagIdpKeys.privateKey, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${base64Url(new Uint8Array(signature))}`;
}

function redeemWag(fetchWorker, issuer, fields) {
  return fetchWorker(new Request(`${issuer}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", resource: "https://api.example", ...fields }),
  }));
}

test("wag-draft-02: discovery advertises the WAG grant profile and the jwt-bearer grant only when enabled", async () => {
  const metadata = await (await (await wag.client()).fetch(new Request(`${wag.issuer}/.well-known/openid-configuration`))).json();
  assert.ok(metadata.grant_types_supported.includes("urn:ietf:params:oauth:grant-type:jwt-bearer"));
  assert.deepEqual(metadata.authorization_grant_profiles_supported, ["urn:ietf:params:oauth:grant-profile:wag"]);

  const { fetch: plainFetch } = await device.client();
  const plainMetadata = await (await plainFetch(new Request(`${device.issuer}/.well-known/openid-configuration`))).json();
  assert.equal("authorization_grant_profiles_supported" in plainMetadata, false);
});

test("wag-draft-02: fails safe with no registered Workload Identity Provider", async () => {
  const { fetch: fetchWorker } = await wag.client();
  // No client credentials: the draft forbids registering a client per Agent (§5).
  const response = await redeemWag(fetchWorker, wag.issuer, { assertion: await wagAssertion(wag.issuer), scope: "profile" });
  assert.equal(response.status, 400, await response.clone().text());
  assert.equal((await response.json()).error, "invalid_grant");
});

test("wag-draft-02: a registered provider's Agent gets a token, within the publisher's scopes even where the policy grants more", async () => {
  const { fetch: fetchWorker } = await wagTrusted.client();
  const issued = await redeemWag(fetchWorker, wagTrusted.issuer, { assertion: await wagAssertion(wagTrusted.issuer), scope: "profile" });
  assert.equal(issued.status, 200, await issued.clone().text());
  const body = await issued.json();
  assert.ok(body.access_token);
  assert.equal(body.scope, "profile");

  // `phone` is permitted by the registration's policy and asserted, but not selected in the portal.
  const widened = await redeemWag(fetchWorker, wagTrusted.issuer, { assertion: await wagAssertion(wagTrusted.issuer), scope: "profile phone" });
  assert.equal(widened.status, 400, await widened.clone().text());
  assert.equal((await widened.json()).error, "invalid_scope");
});
