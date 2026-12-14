# 試験的な機能（@maronn-openid-connect/experimental）

`@maronn-openid-connect/experimental` は、まだ `@maronn-openid-connect/core` へ昇格していない仕様を先行実装したpackageです。このリポジトリではポータルの「試験的な機能」セクションから機能単位で選択でき、選んだOPにだけ生成されます。

> CLIの機能トグルは4分類あります。既定で有効な標準機能、既定で無効だが安定している**オプション機能**（[docs/optional-features.md](optional-features.md)）と**拡張機能**（[docs/extension-features.md](extension-features.md)）、そしてこのドキュメントが扱う試験的な機能です。分類ごとにカタログと配線手順が分かれています。

> **注意:** experimentalのAPIは安定していません。マイナーリリースでも破壊的変更や削除が起こり得るため、**他の機能より適切に動作しない可能性が高い**前提で使ってください。本番用途には向きません。ポータルの作成画面と作成完了画面にも同じ注記を表示しています。

## いま選べる機能

| feature-id | 内容 | 準拠仕様 | 追加されるもの |
|---|---|---|---|
| `par` | Pushed Authorization Requests | RFC 9126 | `POST /par` |
| `token-exchange` | Token Exchange | RFC 8693 | `/token` の `grant_type=urn:ietf:params:oauth:grant-type:token-exchange` |
| `jarm` | JWT Secured Authorization Response Mode | JARM | `response_mode=query.jwt` / `jwt` を指定したリクエストへの署名付きJWT応答 |
| `device-authorization-grant` | Device Authorization Grant | RFC 8628 | `POST /device_authorization`、`/device`（GET/POST）、`POST /device/login`、`POST /device/approve` |
| `id-jag` | ID-JAG（Cross-App Access） | draft-ietf-oauth-identity-assertion-authz-grant-04 | `/token` の `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`（requested_token_type=ID-JAG）でID-JAG発行、`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` でID-JAG引き換え |
| `ciba` | CIBA（Client-Initiated Backchannel Authentication） | CIBA Core 1.0 | `POST /backchannel_authentication`、`GET,POST /ciba`、`POST /ciba/login`、`POST /ciba/approve` |
| `jwt-introspection-response` | JWT Introspection Response | RFC 9701 | なし（既存の `POST /introspect` の応答形式を条件付きで変更） |
| `rp-initiated-logout` | RP-Initiated Logout | OIDC RP-Initiated Logout 1.0 | `GET`/`POST /logout`、`POST /logout/approve`、Discoveryの `end_session_endpoint` |
| `dynamic-client-registration` | Dynamic Client Registration | RFC 7591 | `POST /register`、Discoveryの `registration_endpoint` |
| `wag-draft-02` | Workload Authorization Grant（draft-02） | draft-carleton-workload-authz-grant-02 | `/token` の `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`（`typ: oauth-wag+jwt` のアサーション） |

CLI（`@maronn-openid-connect/cli`）がこれらの機能を自前で生成します。このリポジトリは選択内容を `--enable <feature-id>` として渡すだけで、ルート実装やDiscoveryメタデータは書きません。

### `par`

- `POST /par` が生えます。クライアント認証（public: `none` / confidential: `client_secret_post`）を通したうえで認可リクエストを受け取り、`request_uri` と `expires_in` を201で返します。
- `/authorize` は `request_uri` を先に解決し、pushされたパラメータだけを検証します。クエリに載せた他のパラメータは無視されます。
- `request_uri` は使い捨てです。取り出しは `DELETE ... RETURNING` の1文で行うため、同じ `request_uri` を同時に2本投げても片方しか通りません。発行元と異なる `client_id` からの提示も拒否します。
- Discoveryに `pushed_authorization_request_endpoint` と `require_pushed_authorization_requests` が追加されます。`request_uri_parameter_supported` は `false` のままです。これはOIDC Core 1.0 §6.2 のRequest Object by referenceを指す項目で、RFC 9126 §5 が「PARで得た `request_uri` は他のメタデータに関係なく認可エンドポイントで使える」と明記しているため、PARのために書き換えてはいけません。
- 「PARを必須にする」を選ぶと、`request_uri` のない `/authorize` を拒否します（生成された `features/par/config.ts` の `parConfig.requirePushedAuthorizationRequests` を生成時に書き換えます）。
- pushされたリクエストは共有D1の `oidc_records`（`kind = 'par-request:'`）へ `op_id` 単位で保存され、24時間後のReaper回収対象に含まれます。クライアント認証情報は保存されません。
- スコープ検証はクライアント認証の後に行います（RFC 9126 §2.1）。未認証の呼び出しは `invalid_client` で返り、許可スコープの一覧が漏れません。

### `token-exchange`

- 専用エンドポイントは増えません。`/token` が `grant_type=urn:ietf:params:oauth:grant-type:token-exchange` を受け付けるようになります。
- 発行済みアクセストークンを `subject_token` として渡し、`scope` を狭めた（あるいは寿命の短い）トークンを受け取れます。
- 生成コードの `tokenExchangeConfig.allowedTargets` は**空のまま**です。fail safe設計で、`audience` / `resource` を指定した交換はすべて `invalid_target` で拒否され、スコープを絞る交換だけが通ります。下流サービス向けのトークンを試したい場合は、生成されたOPの `routes/token.ts` を手で編集してください（ポータルからは指定できません）。
- この機能を選ぶと、クライアントの登録 `grantTypes` にも token-exchange のgrantが追加されます（`scripts/deploy-op.mjs` の `clientGrantTypes`）。追加し忘れると全ての交換が `unauthorized_client` になります。

### `jarm`

- `response_mode=query.jwt`（またはそのショートハンド `jwt`）を指定したリクエストに限り、`/authorize` と `/consent` の認可レスポンス（成功時の `code` / `state`、エラー時の `error` / `error_description` / `state`）を平文のクエリパラメータではなく、署名付きJWT1個を運ぶ `response` パラメータとして返します。指定しないリクエストは今まで通りの平文クエリのままです。
- レスポンスJWTは常にRS256で署名され、`/.well-known/jwks.json` の同じ `kid` で検証できます。有効期間はCLIが生成する `features/jarm/` の `jarmConfig.jarmResponseLifetimeSeconds`（既定60秒）です。ポータルから調整できる設定項目はありません。
- Discoveryに `response_modes_supported: ['query', 'query.jwt', 'jwt']` と `authorization_signing_alg_values_supported: ['RS256']` が追加されます。
- `fragment.jwt` / `form_post.jwt` はこのOPが実装する `response_type=code` の認可コードフローでは使わないため未実装で、指定すると `invalid_request` になります（平文のクエリエラーとして返ります。JARM自体を解釈できていないリクエストなので、JWTでは返せません）。
- 新しい永続化は不要です。JARMで返すかどうかの選択（`jarmResponseMode`）は既存の認可トランザクションレコードに乗るため、共有D1のトランザクションストアがそのまま運びます。
- このリポジトリが当てるスコープ強制パッチ（下表）は、jarm有効時は `buildErrorRedirect` がJARM対応の非同期関数に変わることを踏まえて分岐します（`scripts/generate-op.mjs` の `patchGeneratedSource`）。CLIが `buildErrorRedirect` のシグネチャや呼び出し位置を変えた場合はこの分岐ごと見直してください。

### `device-authorization-grant`

- ブラウザ操作が難しい機器（CLI・IoT・TVアプリ等）向けの認可方式です。機器が `POST /device_authorization`（クライアント認証必須）で `device_code` と短い `user_code` を受け取り、利用者は別の画面（PCやスマホ）で `/device` を開いて `user_code` を入力し、ログイン・承認します。機器は `/token` を `grant_type=urn:ietf:params:oauth:grant-type:device_code` でポーリングして結果を受け取ります。
- Discoveryに `device_authorization_endpoint` が追加され、`grant_types_supported` に `urn:ietf:params:oauth:grant-type:device_code` が加わります。
- `/device_authorization` は `/authorize` を経由しないため、公開スコープの強制はこの機能専用のパッチで行います（下表）。作成画面で選ばなかったスコープを要求すると、`device_code` を発行する前に `invalid_scope` で拒否します。
- この機能を選ぶと、クライアントの登録 `grantTypes` に `urn:ietf:params:oauth:grant-type:device_code` が追加されます（`scripts/deploy-op.mjs` の `clientGrantTypes`）。追加し忘れると全てのポーリングが `unauthorized_client` になります。
- 検証用の user_code はCLIが生成する `deviceAuthorizationConfig`（`features/device-authorization-grant/`）で有効期限10分・ポーリング間隔5秒・ログイン試行5回までに固定されており、ポータルから調整できる設定項目はありません。
- `/device` の各POST（`/device`・`/device/login`・`/device/approve`）はCookieバインディングで保護されます（詳しくは生成される `store.ts` のコメントを参照）。これはCLIが常時有効にする防御です（オプション機能だった `transaction-binding` はcli 0.11.0で標準動作に昇格しました）。
- **永続化が必要です。** 生成コードの `InMemoryDeviceAuthorizationStore`（`store.ts`）は開発用のin-memory実装なので、`templates/cloudflare/persistence.ts` の `createD1DeviceAuthorizationStore` が共有D1版を実装します。レコードは `deviceCode` をキーに `oidc_records`（`kind = 'device-authorization:'`）へ、`userCode` からの逆引き用に `kind = 'device-authorization-user-code:'` の索引レコードを別途持ちます。`consume()` は `DELETE ... RETURNING` の1文で取り出すため、同じ `device_code` を同時に2回ポーリングしても片方しかトークンを得られません（RFC 8628 §3.5 の single use）。
- `templates/cloudflare/index.ts` はD1版を `applyOidc()` のオプション（`deviceAuthorizationStore`）として常に渡し、`EXPERIMENTAL_WIRING['device-authorization-grant'].apply()` が `features/device-authorization-grant/feature.ts` の `context` フックをオプションのD1版優先に書き換えます（この機能を選ばなかったOPではフックが無いため無害です）。

### `id-jag`

- Cross-App Access（CAA）向けの Identity Assertion Authorization Grant です。この機能は「発行側（このOPがIdPとして振る舞う）」と「消費側（このOPがリソース認可サーバーとして振る舞う）」の両方を一度に有効にします。専用エンドポイントは増えず、`/token` が2つの新しいgrantを受け付けるようになるだけです。
  - 発行（draft §4.3）: `grant_type=urn:ietf:params:oauth:grant-type:token-exchange` かつ `requested_token_type=urn:ietf:params:oauth:token-type:id-jag` のリクエストを、このOPが発行したID Token（`subject_token`）を検証したうえで、信頼する別ドメインの認可サーバー（`audience`）向けの署名付きID-JAG（RS256）に変換します。
  - 引き換え（draft §4.4）: RFC 7523 の `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` で、信頼するIdPが発行したID-JAG（`assertion`）を検証し、このOP自身のアクセストークンを発行します。ID Tokenやrefresh tokenは発行しません（draft §4.4.3）。
- **既定では発行も引き換えも常に失敗します（fail safe）。** 生成される `routes/token.ts` の `idJagConfig.allowedAudiences`（発行を許す相手認可サーバー）と `idJagConfig.trustedIdentityProviders`（引き換えを許すIdPとそのJWKS）はどちらも空配列で生成されます。ポータルからは指定できないため、実際に使うには生成後の `routes/token.ts` を手で編集して埋める必要があります（token-exchangeの `allowedTargets` と同じ理由・同じ運用です）。
- クライアントは confidential でなければなりません（`tokenEndpointAuthMethods` に `none` を含まない）。public クライアントからの要求は `unauthorized_client` です。
- この機能を選ぶと、クライアントの登録 `grantTypes` に `urn:ietf:params:oauth:grant-type:token-exchange` と `urn:ietf:params:oauth:grant-type:jwt-bearer` の両方が追加されます（`scripts/deploy-op.mjs` の `clientGrantTypes`。`token-exchange` 機能と重複しても1つに畳まれます）。追加し忘れると発行・引き換えのどちらも `unauthorized_client` になります。
- Discoveryに `identity_chaining_requested_token_types_supported`（発行できるrequested_token_type）と `authorization_grant_profiles_supported`（対応するgrantプロファイル）が加わり、`grant_types_supported` に両方のURNが追加されます。どの相手を実際に信頼するかは意図的に非開示です（draft §9.4）。
- 新しい永続化は不要です。ID-JAGはaudience/issuer/exp/jtiを積んだ自己完結の署名付きJWTで、どこにも保存されません。引き換えで発行するアクセストークンは既存の `accessTokenStore` にそのまま乗ります。
- 生成コードはRS256の署名鍵を要求します（JARM・JWKSと同じ鍵選択契約）。登録した鍵にRS256が無い場合、発行は `server_error` になります。

### `ciba`

- ブラウザ操作ができない消費デバイス（コールセンター端末・キオスク端末・スマートスピーカーのバックエンド等）向けの認可方式です（pollモードのみ）。消費デバイスが `POST /backchannel_authentication`（クライアント認証必須）へ `login_hint` で利用者を名指しし、`auth_req_id` を受け取ります。利用者は自分のブラウザで `GET /ciba` を開いてサインインし、保留中のリクエスト（クライアント・スコープ・`binding_message`）を確認して承認/拒否します。消費デバイスは `/token` を `grant_type=urn:openid:params:grant-type:ciba` でポーリングして結果を受け取ります。
- Discoveryに `backchannel_authentication_endpoint` と `backchannel_token_delivery_modes_supported: ['poll']` が追加され、`grant_types_supported` に `urn:openid:params:grant-type:ciba` が加わります。
- `/backchannel_authentication` は `/authorize` を経由しないため、公開スコープの強制はこの機能専用のパッチで行います（下表）。作成画面で選ばなかったスコープを要求すると、`auth_req_id` を発行する前に `invalid_scope` で拒否します。
- この機能を選ぶと、クライアントの登録 `grantTypes` に `urn:openid:params:grant-type:ciba` が追加されます（`scripts/deploy-op.mjs` の `clientGrantTypes`）。追加し忘れると全てのポーリングが `unauthorized_client` になります。public クライアントは常に拒否されます（ライブラリが強制）。
- `/ciba` のログインフォームは、Device Authorization Grantの `/device/login` と同じ理由（ログインCSRF対策）でCookieバインディングを要求します。承認/拒否 (`/ciba/approve`) はOPセッション自体に紐付くためバインディングCookieを使いません（詳しくは生成される `routes/ciba-verification.ts` 冒頭のコメントを参照）。
- 認可コード等の同時実行対策は`auth_req_id`の使い捨て（`consume()` を `DELETE ... RETURNING` の1文で実行）で担保されます。PAR・Device Authorization Grantと同じパターンです。
- **永続化が必要です。** 生成コードの `createInMemoryCibaAuthenticationRequestStore` / `createInMemoryCibaLoginTransactionStore`（`store.ts`）は開発用のin-memory実装なので、`templates/cloudflare/persistence.ts` の `createD1CibaAuthenticationRequestStore` / `createD1CibaLoginTransactionStore` が共有D1版を実装します。前者は `oidc_records`（`kind = 'ciba-request:'`）へ `authReqId` をキーに保存し、`listPendingBySubject()` はこの `kind` の範囲を1回のD1クエリで読んでアプリ側で絞り込みます（1利用者あたりの保留上限が `cibaConfig.maxPendingPerSubject`＝最大100件のため、この規模のテーブルでは十分です）。後者は `kind = 'ciba-login-transaction:'` へ `id` をキーに保存します。
- `templates/cloudflare/index.ts` は両ストアのD1版を `applyOidc()` のオプションとして常に渡し、`EXPERIMENTAL_WIRING['ciba'].apply()` が `features/ciba/feature.ts` の `context` フックをオプションのD1版優先に書き換えます（この機能を選ばなかったOPではフックが無いため無害です）。

### `jwt-introspection-response`

- 既存の `POST /introspect`（Introspection機能が必要）の応答を、呼び出し元が `Accept: application/token-introspection+jwt` を指定したときだけ署名付きJWT（RS256、`application/token-introspection+jwt`）として返します。指定しない呼び出し（`Accept` なし・`application/json`・ワイルドカード）は今まで通りJSONのままです。専用エンドポイントは増えません。
- 分岐はクライアント認証・トークン解決の**後**に置かれます（RFC 9701 §8.2 downgrade prevention）。Acceptヘッダで認証をバイパスすることはできません。
- 応答メンバーは署名前に「認証済みの呼び出し元がこのトークンについて見てよい範囲」へ絞り込まれます（RFC 9701 §3/§5）。トークンの発行先クライアントでも `aud` に載っているクライアントでもない呼び出し元には `{ active: false }` が返り、未知のトークンと区別が付きません。
- 署名鍵はRS256に固定です（クライアントが `introspection_signed_response_alg` を登録しなかった場合の既定）。Discoveryに `introspection_signing_alg_values_supported: ['RS256']` が追加されます。
- CLIが自己完結で生成するため、`EXPERIMENTAL_WIRING['jwt-introspection-response']` のエントリは空の `apply()` です。**前提として `introspection` 標準機能が有効である必要があります**（CLI自身が `--disable introspection` との組み合わせをエラーにします。ポータル側での事前検証はしていません）。

### `rp-initiated-logout`

- RPが利用者を `/logout`（GET・POST）へ送ると、OPは確認画面を出し、利用者が承認（`POST /logout/approve`）したときだけOPのブラウザセッションを終了します。確認なしでセッションを消すとCSRFでログアウトさせられるため、確認は省けません。
- 確認画面は、HttpOnly Cookie（`oidc_logout_confirm`）とフォームの隠し `csrf_token` が両方そろって一致したときだけ承認を受け付けます。どちらか片方では何も削除されません。
- 画面の文言は、`id_token_hint` の有無や正否、セッションの有無によらず固定です（セッションの存在を探るオラクルにならないようにするためです）。
- Discoveryに `end_session_endpoint` が追加されます。
- 生成コードの `rpInitiatedLogoutConfig.postLogoutRedirectUris` は**空のまま**です（fail safe）。ログアウトは常にOP自身の「ログアウトしました」画面で終わり、`post_logout_redirect_uri` へはリダイレクトしません。RPへ戻したい場合は、生成されたOPの `routes/logout.ts` を手で編集してください（ポータルからは指定できません）。
- 新しい永続化は不要です。終了させるのは既存のブラウザセッションレコードで、共有D1のストアがそのまま扱います。CLIが自己完結で生成するため、`EXPERIMENTAL_WIRING['rp-initiated-logout']` のエントリは空の `apply()` です。

### `dynamic-client-registration`

- `POST /register` にJSONでメタデータを送ると `client_id`（機密クライアントなら `client_secret` も）が発行され、すぐに `/authorize` と `/token` で使えます。Discoveryに `registration_endpoint` が追加されます。
- 登録は**認証なし（open registration）**です。生成コードの `initialAccessToken` は未設定のままで、ポータルからは指定できません。代わりに1つのOPあたり `maxRegisteredClients`（既定100件）で打ち止めになり、超えると429を返します。
- 登録済みクライアントは共有D1の `oidc_records`（`kind = dynamic-client:`、期限なし）に保存します（`templates/cloudflare/persistence.ts` の `createD1DynamicClientStore`）。生成コードの既定はインメモリで、Workersではisolateごとに消えてしまうため、`templates/cloudflare/index.ts` が毎リクエスト差し込むD1版を使います。Reaperの `op_id` 単位の削除にそのまま乗ります。
- 生成される `withDynamicallyRegisteredClients()` は既定でモジュール内のストアを読むため、`EXPERIMENTAL_WIRING['dynamic-client-registration']` が `feature.ts` / `store.ts` を書き換えてリクエストごとのストアを渡します。このパッチが欠けると、登録は成功するのに次のリクエストで `client_id` が解決できなくなります（`test/experimental.test.mjs` が検査します）。
- cli 0.17から、登録時に `jwks` / `jwks_uri`（`private_key_jwt` や署名付きRequest Object用）と `request_uris` を受け付けます。`jwks_uri` と `request_uris` はOPが取得しに行くURLで、CLIがhttpsの公開ホストに限定します。登録上限を超えた保存の取り消しにストアの `delete()` を使うため、`createD1DynamicClientStore` も `delete()` を実装しています。
- RFC 7592（登録の更新・削除）は実装されていません。

### `wag-draft-02`

- Workload Authorization Grant（個人ドラフト draft-carleton-workload-authz-grant-02、その**第2版だけ**に従う実装です）の認可サーバー側です。信頼するWorkload Identity Providerが1つのAgent向けに署名したアサーション（`typ: oauth-wag+jwt`）を、`/token` が RFC 7523 の `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` で受け取り、そのAgentのアクセストークン（`sub` は `<登録ID>:<アサーションのsub>`）を発行します。専用エンドポイントは増えません。`resource`（RFC 8707）は必須です。
- **既定では常に失敗します（fail safe）。** 生成される `features/wag-draft-02/config.ts` の `wagDraft02Config.registrations`（信頼するWorkload Identity Providerと、その鍵・Agentに許す範囲 `permissions`）は空配列で、どのアサーションも `invalid_grant` で拒否します。ポータルからは指定できないため、使うには生成後のファイルを手で編集してください（id-jagの `trustedIdentityProviders` と同じ運用です）。
- **クライアントの登録は不要で、`clientGrantTypes` にも何も足しません。** ドラフトがAgentごとのクライアント登録を禁じている（§5）ためで、クライアント資格情報なしのリクエストもそのまま処理されます。資格情報を付けた場合はクライアント認証を通ってから同じ処理に進みます（RFC 7523 §3.1）。
- `/authorize` を経由しないグラントなので、公開スコープの強制はこの機能専用のパッチで行います（下表）。登録の `permissions` がより広いスコープを許していても、作成画面で選ばなかったスコープを要求すると `invalid_scope` になります。`test/experimental.test.mjs` は、テスト用のWorkload Identity Providerを生成物に手で登録したOPで、発行とこの拒否の両方を検査します。
- Discoveryに `authorization_grant_profiles_supported: ['urn:ietf:params:oauth:grant-profile:wag']` が加わり、`grant_types_supported` に `jwt-bearer` が加わります。どのWorkload Identity Providerを信頼するかは載せません。
- 新しい永続化は不要です。発行したアクセストークンは既存の `accessTokenStore`（共有D1）に乗ります。`jwksUri` で登録した鍵はisolate内に300秒キャッシュされます。

選択内容は生成時に `src/index.ts` の `EXPERIMENTAL_FEATURES` へ直接埋め込みます。Worker変数として渡すと、あとから消えたり書き換わったりしたときに「PAR必須」のような設定が黙って緩む（fail open）ためです。

## 生成コードへのパッチ

CLIの出力にこのリポジトリが当てる変更は次だけです。いずれもマーカーが見つからなければ例外で落ちるので、CLIを上げたときに黙って壊れることはありません（`scripts/generate-op.mjs`）。

| 対象 | 内容 |
|---|---|
| `endpoints/authorize/steps/validate-request.ts` | 作成画面で選んだスコープ以外を `invalid_scope` で拒否（CLI自身の `AuthorizationError` を投げるので、jarm有効時は署名付きJWTのエラー応答にCLIが変換します） |
| `endpoints/discovery/steps/build-metadata.ts` | `scopes_supported` を選択スコープに差し替え（refresh-token機能が勝手に足す `offline_access` も、選んでいなければ載せません） |
| `features/par/endpoints/par/steps/validate-request.ts` / `features/par/config.ts` | 同じスコープ検証をpush時にも適用 / 必須モードの反映 |
| `features/device-authorization-grant/endpoints/device-authorization/steps/validate-request.ts` | 同じスコープ検証を `/device_authorization` にも適用 |
| `features/ciba/endpoints/backchannel-authentication/pipeline.ts` | 同じスコープ検証を `/backchannel_authentication` にも適用 |
| `features/wag-draft-02/redemption.ts` | 同じスコープ検証を WAG の引き換えにも適用（登録の `permissions` で絞った後） |
| `features/{par,device-authorization-grant,ciba,dynamic-client-registration}/feature.ts` | featureの `context` フックがin-memoryストアを使わないよう、`applyOidc()` のオプションで渡したD1版（`options.parStore` など）を優先させる |
| `features/dynamic-client-registration/store.ts` | `withDynamicallyRegisteredClients()` と `withDynamicallyRegisteredClientKeys()`（cli 0.17で追加。登録済みクライアントの公開鍵を引く）がリクエストごとのD1ストアを読めるようにする |
| `features/client-credentials/steps/dispatch-client-credentials.ts` | 標準機能 `client-credentials` を選んだときだけ。同じスコープ検証を `grant_type=client_credentials` にも適用 |
| `features/request-object/feature.ts` | 標準機能 `request-object` を選んだときだけ。`requireRequestUriRegistration` を `true` にする（下記） |

### 標準機能に当てるパッチ（cli 0.17）

- **`client-credentials`**（cli 0.17で標準機能に追加、既定で有効）: `/authorize` を通らないグラントなので、公開スコープの強制は専用のパッチで行います。このグラントはクライアントに**登録されたスコープ**だけを付与するため、`scripts/deploy-op.mjs` はクライアントの `scope` に作成画面で選んだスコープを登録し、confidentialクライアントに限って `grantTypes` へ `client_credentials` を加えます（publicクライアントはCLIが `unauthorized_client` で拒否します）。`openid` と `offline_access` はこのグラントでは要求できず、ID TokenとRefresh Tokenは発行されません。
- **`request-object`**: cli 0.17から `request_uri`（OIDC Core 1.0 §6.2）も解決するようになり、`/authorize` が渡されたURLを取得します。CLIの既定は「登録なしで任意のhttps URLを取得」ですが、公開されたOPでは `client_id` を知っている誰でもWorkerに任意のURLへリクエストさせられることになるため、`require_request_uri_registration=true` に固定しています（fail safe）。ポータルが登録するクライアントは `request_uris` を持たないので、使えるのはインラインの `request` パラメータだけです。`dynamic-client-registration` で登録したクライアントは自分の `request_uris` を登録できます。PARの `request_uri`（`urn:ietf:params:oauth:request_uri:`）はこの制限の対象外です。`test/optional.test.mjs` が、未登録の `request_uri` で外向きのfetchが起きないことを検査します。

### 選択スコープの受け渡し（cli 0.18以降）

cli 0.18から、ステップ関数はリクエストコンテキスト（`c`）ではなく依存オブジェクト `deps`（`dependencies.ts`）を受け取り、featureの `context` フックも `{ deps, options, stores }` だけを受け取ります。そこで `templates/cloudflare/index.ts` は次の2つで値を渡します。

- **作成画面で選んだスコープ**: `applyOidc()` の `config` に `allowedScopes` として入れます。生成される `createProviderConfig()` は未知のキーもそのまま残すので、どのステップからも `deps.config.allowedScopes` で読めます。上表のスコープ検証パッチはすべてこれを読みます（無ければ `openid` だけ）。
- **D1版のストア**: `applyOidc()` のオプションに `parStore` などとして入れ、上表の `feature.ts` パッチが `context` フックでそれを優先させます。

生成物の `shared.ts` は `parConfig` などの設定を `globalThis` のレジストリに置きます。本番ではOPごとに別のWorker isolateなので問題ありませんが、1プロセスで複数のOPを読み込むテストでは先に読んだOPの設定が残るため、テストは `test/support/build.mjs` の `importOpWorker()` でレジストリを消してから読み込みます。

CLIの開発用アカウント（`testuser` / `otheruser`）は `development.ts` にあり、`registerDevelopmentUsers()` を呼んだときだけ登録されます。生成コードは呼ばないので、パッチは不要です（`test/static-audit.test.mjs` と `test/persistence.test.mjs` が検査します）。

永続化は `templates/cloudflare/persistence.ts` が担当します。`--db kv` で生成されるCLIのストア（`db/stores.ts` の `createProviderStores()`）が使う4メソッドの `KvDatabase`（get / set / setIfAbsent / delete）を共有D1で実装し、全ストアが揃います。`db/instance.ts`（`--db kv` でプロジェクト側が書くファイル）は `templates/cloudflare/db-instance.ts` で置き換えます。ユーザーストアだけは差し替えて、平文比較ではなくポータルが書いたsalt付きSHA-256を検証します（Googleなどの外部アカウントはCLIのストアへ委譲）。キーは `oidc:code:` のように `oidc:<entity>:` を `kind` 列（索引あり）に、残りをSHA-256にして保存するため、トークンや認可コードが復元可能な形でD1に残りません。`setIfAbsent()` は期限切れ行だけを上書きする1文のupsertで、認可コードとRefresh Tokenの使い捨てを守ります。

`scripts/generate-op.mjs` は生成物に `tsconfig.json` も書き出し、`test/generator.test.mjs` がそれで `persistence.ts` を型検査します。CLIが `KvDatabase` / `ProviderStores` / `UserStorage` を変えたらここで落ちます。

## 最新パッケージへの追従

```sh
npm run packages:check    # 差分の確認だけ
npm run packages:update   # 固定バージョンとカタログを更新
npm run check             # 更新後に必ず実行
```

`scripts/check-package-updates.mjs` は次を見ます。

1. `@maronn-openid-connect/cli` / `core` / `experimental` の `dist-tags.latest` と `package.json` の固定バージョンの差
2. experimentalの `exports` subpath（= feature-id）と `experimental-features.json` の差
3. 最新CLIの `--help` が出力するオプション機能一覧と `optional-features.json` の差（[docs/optional-features.md](optional-features.md)）
4. 最新CLIの `--help` が出力する機能トグル一覧（通常・optional・experimental）と、このリポジトリが知っているトグルの差
5. `--help` にこのリポジトリが解釈していない見出しが増えていないか（`HELP_SECTIONS` / `unknownHelpHeadings()`）

5点目は、CLIが3つ目の分類「Optional features」を追加したときにレポートが何も言わなかったことへの対策です（4つ目の「Extension features」もこれで検出できました）。読んでいない分類は「分類が無い」のと区別が付かないため、見出しそのものを照合します。

自動実行は2系統あります。

- `.github/workflows/check-package-updates.yml` — 毎週月曜00:00 UTC。バージョン更新をブランチへ適用してPRを作り（`npm run check` の結果もPR本文に載ります）、新しいexperimental機能があればIssueを立てます。
- Claude Codeのルーティーンタスク（Routine `trig_01SXA2TNgjZWWvagYqAdJSWa`、毎週月曜03:00 UTC） — 同じチェックを走らせ、新機能が見つかったら下記の手順までを実施してPRを出します。検出だけで終わらせないための担当です。optional分類の判定には `--help` が必要なため、このタスクは `--skip-cli-features` を付けずに実行します。更新がなければ何もせず終了します。停止したい場合はこのトリガーIDを削除してください。

> **バージョン固定について:** `package-lock.json` を手で書き換えないでください。同じバージョン番号で内容が差し替わったpackageは、lockのintegrityが古いままだとnpmがキャッシュを使い続けます。バージョンを上げるときは `npm run packages:update`（内部で `npm install --package-lock-only` を実行）を使い、疑わしいときは `rm -rf node_modules package-lock.json && npm install` でやり直してください。

## 新しいexperimental機能を配線する手順

`npm run packages:update` は新しいsubpathを `experimental-features.json` に `status: "detected"` として追記します。この状態ではポータルに出ません。選択できるようにするには次を行います。

1. **CLIが対応しているか確認する。** `npx @maronn-openid-connect/cli@<version> maronn-oidc --help` の "Experimental features" 行にそのfeature-idがあるか見る。無ければCLIの更新待ちで、カタログは `detected` のままにする（`test/experimental.test.mjs` がこの対応関係を検査します）。
2. **生成物を読む。** `--enable <feature-id>` を付けて生成し、増えたファイル・設定オブジェクト・Discoveryメタデータを確認する。
3. **必要なら永続化を足す。** 生成コードがin-memoryストアを持つ場合（PARの `parStore` のように）、`templates/cloudflare/persistence.ts` にD1版を実装し、`templates/cloudflare/index.ts` の `d1FeatureStores` に足して `applyOidc()` のオプションで渡す（featureの `context` フックがそれを優先するよう手順4でパッチする）。`oidc_records` に新しい `kind` prefixを足せば、Reaperの `op_id` 単位削除にそのまま乗ります。
4. **生成側に登録する。** `scripts/generate-op.mjs` の `EXPERIMENTAL_WIRING` にエントリを足す。ポータルから設定を渡す場合は `apply(sources, options)` の中で `replaceOnce` を使い、生成コードの設定オブジェクトを書き換える。クライアントの `grantTypes` に増やすべきgrantがあれば `clientGrantTypes`（`scripts/deploy-op.mjs`）も更新する。
5. **カタログを仕上げる。** `experimental-features.json` の当該エントリを `status: "supported"` にし、`label` / `spec` / `summary` / `endpoints` / `options` を埋める。仕様書やこのドキュメントへのリンクを出したい場合は `links` も書く（任意。書き方は [docs/choices.md](choices.md)）。ポータルUIはこのカタログから生成されるので、UIコードの変更は不要です。**手順4より先に `supported` にしないこと**（ポータルは `supported` を無条件に出すため、配線が無いとユーザーの作成枠を消費したうえでCIで失敗します）。
6. **テストを足す。** `test/experimental.test.mjs` に倣い、生成→バンドル→リクエストまで通すテストを書く。
7. `npm run check` を通してからコミットする。

機能がcoreへ昇格して `exports` から消えた場合は、逆順に（カタログ→生成側→永続化の順で）削除し、core側の標準機能として扱えるか検討してください。
