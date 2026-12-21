import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { generateOp } from "../scripts/generate-op.mjs";
import { bundle } from "../scripts/lib.mjs";
import { importOpWorker } from "./support/build.mjs";
import { transactionFields, withCookieJar } from "./support/cookie-jar.mjs";
import { MemoryD1, base64Url, signingEnvironment } from "./support/d1-mock.mjs";

const config = {
  name: "Extension protocol OP",
  redirect_url: "https://client.example/callback",
  client_type: "confidential",
  client_id: "client_exp123456789",
  client_secret: "experimental-secret-long-enough-for-testing",
  scopes: ["openid", "profile", "email"],
  features: { pkce: true, "refresh-token": true, "client-credentials": false, introspection: true, revocation: true, "request-object": true, "form-post-response-mode": false, "implicit-flow": false, "hybrid-flow": false, "oauth-authorization-server-metadata": true },
};

const temporary = await mkdtemp(path.join(os.tmpdir(), "oidc-extension-protocols-test-"));

/**
 * The protocol features the CLI generates under features/<id>/ with no package of their own.
 * They were experimental until cli 0.21 and are extension features since; the Google
 * integration and DPoP are in extension.test.mjs. The selection is baked into the generated
 * code, so each mode is its own OP.
 */
async function buildWorker(opId, extension, prepare) {
  const configPath = path.join(temporary, `${opId}.json`);
  await writeFile(configPath, JSON.stringify({ ...config, op_id: opId, extension }));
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
      const runtimeEnv = await signingEnvironment(issuer, opId, { ...config, op_id: opId }, DB, extension);
      return { DB, fetch: withCookieJar((request) => worker.default.fetch(request, runtimeEnv, context)) };
    },
  };
}

const required = await buildWorker("maronn-op-parreq12345", { par: { required: true } });
const optional = await buildWorker("maronn-op-paropt12345", { par: {} });
const jarm = await buildWorker("maronn-op-jarm12345678", { jarm: {} });
const ciba = await buildWorker("maronn-op-ciba12345678", { ciba: {} });
const jwtIntrospection = await buildWorker("maronn-op-jwtintro123", { "jwt-introspection-response": {} });
const logout = await buildWorker("maronn-op-logout1234567", { "rp-initiated-logout": {} });
const registration = await buildWorker("maronn-op-dcr12345678901", { "dynamic-client-registration": {} });
const plain = await buildWorker("maronn-op-noprotocol12", {});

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
test("jarm: discovery advertises the JWT response modes only when jarm is enabled", async () => {
  const { fetch: fetchWorker } = await jarm.client();
  const metadata = await (await fetchWorker(new Request(`${jarm.issuer}/.well-known/openid-configuration`))).json();
  assert.deepEqual(metadata.response_modes_supported, ["query", "query.jwt", "jwt"]);
  assert.deepEqual(metadata.authorization_signing_alg_values_supported, ["RS256"]);

  const { fetch: plainFetch } = await plain.client();
  const plainMetadata = await (await plainFetch(new Request(`${plain.issuer}/.well-known/openid-configuration`))).json();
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

  const { fetch: plainFetch } = await plain.client();
  const plainMetadata = await (await plainFetch(new Request(`${plain.issuer}/.well-known/openid-configuration`))).json();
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

  const { fetch: plainFetch } = await plain.client();
  const plainMetadata = await (await plainFetch(new Request(`${plain.issuer}/.well-known/openid-configuration`))).json();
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

  const { fetch: plainFetch } = await plain.client();
  const plainMetadata = await (await plainFetch(new Request(`${plain.issuer}/.well-known/openid-configuration`))).json();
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

  const { fetch: plainFetch } = await plain.client();
  const plainMetadata = await (await plainFetch(new Request(`${plain.issuer}/.well-known/openid-configuration`))).json();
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
  const { fetch: plainFetch } = await plain.client();
  const response = await plainFetch.raw(registrationRequest(plain.issuer, { redirect_uris: ["https://rp.example.com/callback"] }));
  assert.equal(response.status, 404);
});

/** A WAG assertion (draft-02 §5.1) for the trusted OP above, signed by WAG_IDP's key. */
// ---------------------------------------------------------------------------------------
// cli 0.24: back-channel / front-channel logout, session management and mTLS.
// ---------------------------------------------------------------------------------------

const BACKCHANNEL_LOGOUT_URI = "https://rp.example.com/backchannel-logout";
const FRONTCHANNEL_LOGOUT_URI = "https://client.example/frontchannel-logout";
const sessions = await buildWorker("maronn-op-sessions12345", {
  "rp-initiated-logout": {},
  "backchannel-logout": { logoutUri: BACKCHANNEL_LOGOUT_URI },
  "frontchannel-logout": { logoutUri: FRONTCHANNEL_LOGOUT_URI },
  "session-management": {},
});
const mtlsBound = await buildWorker("maronn-op-mtlsbound1234", { mtls: { boundAccessTokens: true } });
const mtlsUnbound = await buildWorker("maronn-op-mtlsplain1234", { mtls: {} });

/** Logs alice in through /authorize and redeems the code, returning the callback and the token response. */
async function loginAndRedeem(fetchWorker, issuer, tokenHeaders = {}) {
  const verifier = "a".repeat(64);
  const challenge = base64Url(new Uint8Array(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const authorizeUrl = new URL(`${issuer}/authorize`);
  for (const [name, value] of Object.entries({ response_type: "code", client_id: config.client_id, redirect_uri: config.redirect_url, scope: "openid profile email", state: "x", nonce: "n", code_challenge: challenge, code_challenge_method: "S256" })) authorizeUrl.searchParams.set(name, value);
  const authorize = await fetchWorker(new Request(authorizeUrl));
  const callback = await completeLogin(fetchWorker, issuer, authorize.headers.get("location"));
  const token = await fetchWorker(new Request(`${issuer}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...tokenHeaders }, body: new URLSearchParams({ grant_type: "authorization_code", code: callback.searchParams.get("code"), redirect_uri: config.redirect_url, client_id: config.client_id, client_secret: config.client_secret, code_verifier: verifier }) }));
  return { callback, token };
}

test("the generator refuses a feature without the one it requires, naming both", async () => {
  // The CLI would refuse this too, but as an opaque command failure halfway through CI.
  await assert.rejects(
    buildWorker("maronn-op-norequired123", { "backchannel-logout": { logoutUri: BACKCHANNEL_LOGOUT_URI } }),
    /extension feature "backchannel-logout" requires "rp-initiated-logout"/,
  );
  const configPath = path.join(temporary, "no-introspection.json");
  await writeFile(configPath, JSON.stringify({ ...config, op_id: "maronn-op-nointrospect1", features: { ...config.features, introspection: false }, extension: { "jwt-introspection-response": {} } }));
  await assert.rejects(generateOp("maronn-op-nointrospect1", configPath), /extension feature "jwt-introspection-response" requires "introspection"/);
});

test("logout and session features: discovery advertises them only when enabled", async () => {
  const { fetch: fetchWorker } = await sessions.client();
  const metadata = await (await fetchWorker(new Request(`${sessions.issuer}/.well-known/openid-configuration`))).json();
  assert.equal(metadata.end_session_endpoint, `${sessions.issuer}/logout`);
  assert.equal(metadata.backchannel_logout_supported, true);
  assert.equal(metadata.backchannel_logout_session_supported, true);
  assert.equal(metadata.frontchannel_logout_supported, true);
  assert.equal(metadata.frontchannel_logout_session_supported, true);
  assert.equal(metadata.check_session_iframe, `${sessions.issuer}/session/check`);

  const { fetch: plainFetch } = await plain.client();
  const plainMetadata = await (await plainFetch(new Request(`${plain.issuer}/.well-known/openid-configuration`))).json();
  for (const name of ["backchannel_logout_supported", "frontchannel_logout_supported", "check_session_iframe"]) assert.equal(name in plainMetadata, false, name);
  assert.equal((await plainFetch(new Request(`${plain.issuer}/session/check`))).status, 404);
});

test("session-management: the check_session_iframe can be framed, and nothing else can", async () => {
  const { fetch: fetchWorker } = await sessions.client();
  const iframe = await fetchWorker(new Request(`${sessions.issuer}/session/check`));
  assert.equal(iframe.status, 200);
  assert.equal(iframe.headers.get("x-frame-options"), null, "the RP embeds this page (Session Management 1.0 §3.2)");
  assert.equal((await fetchWorker(new Request(`${sessions.issuer}/logout?client_id=${config.client_id}`))).headers.get("x-frame-options"), "DENY");
  assert.equal((await fetchWorker(new Request(`${sessions.issuer}/session/check/origin`))).headers.get("x-frame-options"), "DENY");
  // An OP without the feature keeps the header everywhere.
  const { fetch: plainFetch } = await plain.client();
  assert.equal((await plainFetch(new Request(`${plain.issuer}/session/check`))).headers.get("x-frame-options"), "DENY");
});

test("a logout tells the publisher's client over both channels, with the sid its ID Token carried", async () => {
  const { fetch: fetchWorker } = await sessions.client();
  const { callback, token } = await loginAndRedeem(fetchWorker, sessions.issuer);
  assert.equal(token.status, 200, await token.clone().text());
  assert.ok(callback.searchParams.get("session_state"), "session-management adds session_state to the authorization response");
  const sid = decodeJwtPayload((await token.json()).id_token).sid;
  assert.ok(sid, "the ID Token of a browser session carries sid");

  const confirmation = await fetchWorker(new Request(`${sessions.issuer}/logout?client_id=${config.client_id}`));
  const csrfToken = (await confirmation.text()).match(/name="csrf_token" value="([^"]+)"/)?.[1];

  // The OP reaches the RP with its own fetch; stand in for the RP here.
  const delivered = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== BACKCHANNEL_LOGOUT_URI) return realFetch(input, init);
    delivered.push({ method: init?.method, body: new URLSearchParams(String(init?.body)) });
    return new Response(null, { status: 200 });
  };
  let approved;
  try {
    approved = await fetchWorker(new Request(`${sessions.issuer}/logout/approve`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf_token: csrfToken }) }));
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(approved.status, 200);

  // Back channel: one POST with a Logout Token for this client and this session.
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].method, "POST");
  const logoutToken = decodeJwtPayload(delivered[0].body.get("logout_token"));
  assert.equal(logoutToken.iss, sessions.issuer);
  assert.equal(logoutToken.aud, config.client_id);
  assert.equal(logoutToken.sid, sid);
  assert.ok(logoutToken.events?.["http://schemas.openid.net/event/backchannel-logout"]);
  assert.equal("nonce" in logoutToken, false, "a Logout Token must not carry a nonce (Back-Channel Logout 1.0 §2.4)");

  // Front channel: the logout page opens the client's URI with iss and sid.
  const page = (await approved.text()).replaceAll("&amp;", "&");
  const frame = page.match(/https:\/\/client\.example\/frontchannel-logout[^"'\s<\\]*/)?.[0];
  assert.ok(frame, "the logout page must reference the frontchannel_logout_uri");
  const frameUrl = new URL(frame.replaceAll("\\u0026", "&"));
  assert.equal(frameUrl.searchParams.get("iss"), sessions.issuer);
  assert.equal(frameUrl.searchParams.get("sid"), sid);
});

// A self-signed P-256 certificate (CN=mtls-test-client), DER in base64, and its SHA-256 thumbprint.
const CLIENT_CERT_DER = "MIIBjTCCATOgAwIBAgIUIVWnGgh3kYpFqy64dU9e9gz4bzIwCgYIKoZIzj0EAwIwGzEZMBcGA1UEAwwQbXRscy10ZXN0LWNsaWVudDAgFw0yNjEyMjEwMzE3NThaGA8yMTI2MTEyNzAzMTc1OFowGzEZMBcGA1UEAwwQbXRscy10ZXN0LWNsaWVudDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABJMoIlrz2wB9spddcfKiACuM/LjUTkxGTNHS9Gm9SLpMbcabQUadS6i2xpcjEdv98L1umNh9Un/7/8pDXvtcXBWjUzBRMB0GA1UdDgQWBBTeGjXmdtuWDv93P5vuJ23rRa4J3TAfBgNVHSMEGDAWgBTeGjXmdtuWDv93P5vuJ23rRa4J3TAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIGxZ/b1maRQAVfJr8rYyaZak1GNPXWmMEbTARuXx0hZEAiEApiSN4IhBs6tVMq3XZW9n4SkYz/7KO4WqEgL1Cxyv/44=";
const CLIENT_CERT_THUMBPRINT = "H3VCZzC2y2b6YMuNRZq7_FJcXzYHwSZylG8RvpWhEhc";
/** RFC 9440 §2.1: the certificate as a Structured Field byte sequence. */
const CLIENT_CERT_HEADER = { "client-cert": `:${CLIENT_CERT_DER}:` };
const OTHER_CERT_HEADER = { "client-cert": `:${Buffer.from("another certificate").toString("base64")}:` };

test("mtls: discovery advertises certificate-bound access tokens only when enabled", async () => {
  const { fetch: fetchWorker } = await mtlsUnbound.client();
  const metadata = await (await fetchWorker(new Request(`${mtlsUnbound.issuer}/.well-known/openid-configuration`))).json();
  assert.equal(metadata.tls_client_certificate_bound_access_tokens, true);
  const { fetch: plainFetch } = await plain.client();
  const plainMetadata = await (await plainFetch(new Request(`${plain.issuer}/.well-known/openid-configuration`))).json();
  assert.equal("tls_client_certificate_bound_access_tokens" in plainMetadata, false);
});

test("mtls: with the binding option the client's tokens need the certificate, at /token and at /userinfo", async () => {
  const { fetch: fetchWorker } = await mtlsBound.client();
  const withoutCertificate = await loginAndRedeem(fetchWorker, mtlsBound.issuer);
  assert.equal(withoutCertificate.token.status, 400);
  assert.equal((await withoutCertificate.token.json()).error, "invalid_request");

  const { fetch: secondBrowser } = await mtlsBound.client();
  const { token } = await loginAndRedeem(secondBrowser, mtlsBound.issuer, CLIENT_CERT_HEADER);
  assert.equal(token.status, 200, await token.clone().text());
  const tokens = await token.json();
  assert.equal(tokens.token_type, "Bearer", "RFC 8705 keeps the Bearer scheme");
  // An access token of this OP is a JWT only when it says so; the stored binding is what
  // UserInfo enforces either way.
  if (tokens.access_token.split(".").length === 3) assert.equal(decodeJwtPayload(tokens.access_token).cnf?.["x5t#S256"], CLIENT_CERT_THUMBPRINT);

  const userinfo = (headers) => secondBrowser(new Request(`${mtlsBound.issuer}/userinfo`, { headers: { authorization: `Bearer ${tokens.access_token}`, ...headers } }));
  assert.equal((await userinfo({})).status, 401, "a bound token without its certificate is refused");
  assert.equal((await userinfo(OTHER_CERT_HEADER)).status, 401, "a bound token with another certificate is refused");
  const accepted = await userinfo(CLIENT_CERT_HEADER);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).sub, "alice");
});

test("mtls: without the binding option the client's tokens stay plain Bearer", async () => {
  const { fetch: fetchWorker } = await mtlsUnbound.client();
  const { token } = await loginAndRedeem(fetchWorker, mtlsUnbound.issuer);
  assert.equal(token.status, 200, await token.clone().text());
  const tokens = await token.json();
  const userinfo = await fetchWorker(new Request(`${mtlsUnbound.issuer}/userinfo`, { headers: { authorization: `Bearer ${tokens.access_token}` } }));
  assert.equal(userinfo.status, 200);
});
