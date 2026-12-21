# 拡張機能（CLI・デフォルト無効の安定機能）

`@maronn-openid-connect/cli` の機能トグルは4分類＋1つの自由入力があります。

| 分類 | `--help` の見出し | 既定 | 実装元 | カタログ |
|---|---|---|---|---|
| 標準機能 | `Features (all enabled by default):` | 有効 | CLI | ID一覧は `FEATURE_NAMES` / `FEATURES` に直接列挙。説明とリンクだけ `portal-choices.json`（[docs/choices.md](choices.md)） |
| オプション機能 | `Optional features (disabled by default):` | 無効 | CLI | `optional-features.json`（[docs/optional-features.md](optional-features.md)） |
| 試験的な機能 | `Experimental features (disabled by default):` | 無効 | `@maronn-openid-connect/experimental` | `experimental-features.json`（[docs/experimental.md](experimental.md)） |
| **拡張機能** | `Extension features (disabled by default):` | 無効 | CLI（＋`google-login` だけ別package） | `extension-features.json` |
| カスタムスコープ | `Custom scopes (none declared by default):` | 無効 | CLI（`--scope`） | カタログなし（[docs/custom-scopes.md](custom-scopes.md)） |

このドキュメントは**拡張機能**を扱います。既定では無効の安定機能です。ほとんどはCLIが `features/<id>/` へ自前で生成し、packageを持ちません（カタログの `package` は `null`）。外部サービスとの連携である `google-login` だけが専用のnpm packageを持ちます。

cli 0.21 で、それまで `@maronn-openid-connect/experimental` にあった `par`・`jarm`・`ciba`・`jwt-introspection-response`・`dynamic-client-registration`・`rp-initiated-logout` がこの分類へ移りました。cli 0.24 までに `mtls`・`backchannel-logout`・`frontchannel-logout`・`session-management` が加わっています。

## 他の分類との違い

- **安定機能です。** experimentalと違い「動作が不安定かもしれない」旨の注記は付けません。experimentalの警告文を流用しないでください（逆に、experimentalの警告を弱めることもしないでください）。
- **既定では無効です。** 連携先での設定や追加の入力が要るものが多いため、ポータルでは、オプション機能と同じく既定で**折りたたんだ** `<details>` に置きます（`test/portal-ui.test.mjs` が `open` 属性が付いていないことを検査します）。
- **機能どうしの依存を宣言できます。** カタログの `requires` に、無いと生成できない機能のIDを書きます（下の「機能どうしの依存」）。
- **別packageを依存に持つことがあります。** 持つ場合は生成コードがそのpackageをimportするので、`package.json` の `dependencies` と `config.maronnOidc…` に固定バージョンで入れ、`scripts/check-package-updates.mjs` の `TRACKED_PACKAGES` に載せます。`npm run packages:update` が他のpackageと一緒に上げます。
- **入力欄を持てます。** 他の2つのカタログのoptionは真偽値だけですが、拡張機能のoptionは `type: "text"` を宣言できます（`pattern` 必須）。値はポータル・Worker・生成スクリプトの3箇所で同じ `pattern` に通され、機能を選んだのに空のままだと拒否されます。
- **作成完了画面に連携先での手順を出せます。** カタログの `after_create` に書いた文章が、有効にした機能についてだけ出ます（`{op_url}` はOPのURLに置き換わります）。
- **検出元がレジストリではなくCLIの `--help` です。** optionalと同じく `npm run packages:update` に `--skip-cli-features` を付けた実行ではこの分類を判定できません。ルーティーンタスクは付けずに実行してください。

## いま選べる機能

| feature-id | 内容 | package | 追加されるもの |
|---|---|---|---|
| `google-login` | ログイン画面の「Sign in with Google」 | `@maronn-openid-connect/google-login` | `POST /login/google` |
| `dpop` | DPoP（RFC 9449）による送信者制約付きトークン | なし | なし（`/token`・`/userinfo`・`/authorize` の挙動とDiscoveryの `dpop_signing_alg_values_supported`） |
| `mtls` | mTLS（RFC 8705）による証明書束縛アクセストークン | なし | なし（`/token`・`/userinfo` の挙動とDiscovery） |
| `par` | Pushed Authorization Requests（RFC 9126） | なし | `POST /par` |
| `jarm` | JWT Secured Authorization Response Mode | なし | なし（`response_mode=query.jwt` / `jwt` への署名付きJWT応答） |
| `ciba` | CIBA Core 1.0（pollモード） | なし | `POST /backchannel_authentication`、`GET,POST /ciba`、`POST /ciba/login`、`POST /ciba/approve` |
| `jwt-introspection-response` | JWT Introspection Response（RFC 9701） | なし | なし（`POST /introspect` の応答形式を条件付きで変更）。`introspection` が必要 |
| `dynamic-client-registration` | Dynamic Client Registration（RFC 7591） | なし | `POST /register` |
| `rp-initiated-logout` | RP-Initiated Logout 1.0 | なし | `GET`/`POST /logout`、`POST /logout/approve` |
| `backchannel-logout` | Back-Channel Logout 1.0 | なし | なし（ログアウト時に Logout Token を送信）。`rp-initiated-logout` が必要 |
| `frontchannel-logout` | Front-Channel Logout 1.0 | なし | なし（ログアウト画面のiframe）。`rp-initiated-logout` が必要 |
| `session-management` | Session Management 1.0 | なし | `GET /session/check`、`GET /session/check/origin`。`rp-initiated-logout` が必要 |

packageが「なし」の機能は、CLIが `features/<id>/` に生成します。`/authorize` を通らないエンドポイント（`/par`・`/backchannel_authentication`）に当てるスコープ強制パッチの一覧は [docs/experimental.md の「生成コードへのパッチ」](experimental.md#生成コードへのパッチ) にまとめてあります。

## 機能どうしの依存

CLIは、前提の機能が無い組み合わせの生成を拒否します（`--enable backchannel-logout` を `rp-initiated-logout` なしで渡す、`--enable jwt-introspection-response` を `--disable introspection` と一緒に渡す、など）。カタログの `requires` にその前提のIDを書くと、次の3箇所が同じ規則を守ります。前提は標準機能でも、どの分類のopt-in機能でも構いません。

- **作成画面**: 機能を有効にすると前提も一緒に有効になり、前提を無効にするとそれを必要とする機能も無効になります（`system/portal/src/ui/form-state.ts`。`offline_access` とRefresh Tokenの連動と同じ考え方です）。機能の説明の下に、何が必要かを表示します。
- **ポータルのWorker**: 前提を欠いたリクエストを400で拒否します（`system/portal/src/shared/rules.ts` の `unmetRequirements()`）。
- **生成スクリプト**: CLIを呼ぶ前に `assertRequirementsMet()` が検査し、どの機能に何が足りないかを名指しします（CLIのエラーはコマンド失敗としてしか見えないため）。

CLIが新しい依存を追加したのにカタログへ書き忘れた場合は、その組み合わせを有効にした生成がCLIのエラーで落ちます。`--help` の該当分類の説明文に「requires」「require」と書かれるので、新しい機能を配線するときに確認してください。

### `google-login`

- ログイン画面にGoogle Identity Services（リダイレクトモード）のボタンが出ます。パスワードのログインも残ります。Googleが選択後に `POST /login/google` へIDトークンを送り、OPがそれを検証してOPのセッションを作り、通常のパスワードログインと同じく同意画面へ進みます。
- **ポータルで入力するのはGoogleのOAuthクライアントIDだけです。** 「ウェブ アプリケーション」として作ったクライアントのIDで、秘密情報ではありません（HTMLにそのまま載ります）。形式は `….apps.googleusercontent.com` で、カタログの `pattern` が検査します。生成時に `src/index.ts` へ直接埋め込みます（Worker変数にすると、あとから差し替えられても気付けないため）。
- **作成後にGoogle側の設定が要ります。** OPのURLは作成して初めて決まるので、Google Cloud consoleの該当クライアントへ `<OPのURL>/login/google` を「承認済みのリダイレクトURI」、`<OPのURL>` を「承認済みのJavaScript生成元」として登録してください。登録するまでボタンは動きません。作成完了画面にもこの手順を出します（`after_create`）。OPは約24時間で削除されるので、登録も使い捨てになります。
- 「メールアドレスが確認済みのGoogleアカウントだけ受け付ける」を選ぶと、`email_verified` が `true` でないIDトークンを拒否します。
- ユーザーはGoogleの `sub` をキーにJIT作成され、OPでの `sub` は `google:<Googleのsub>` です。メールアドレスをキーにしないのは、アカウント側で変えられるためです。`google:` はポータルで登録できるユーザー名に使えない文字を含むので、パスワードのユーザーと衝突しません。
- 認可コードの発行元はこれまでと同じで、スコープ強制（作成画面で選んだスコープだけ許可）は `/authorize` で済んでいます。

#### Workers向けの置き換え（このリポジトリの責務）

`@maronn-openid-connect/google-login` の既定の検証器は `google-auth-library` で、これは `process`・`fs`・`child_process`・`node:http` 上の `node-fetch` を前提にしており、Cloudflare Workers ではロードできません（`nodejs_compat` を付けても `child_process` や `process.env` で落ちます）。そこで次の2つを入れています。

1. `scripts/lib.mjs` の `bundle()` が `google-auth-library` を `templates/cloudflare/google-auth-library-stub.mjs` に差し替えます。packageのimportを解決させるためだけのスタブで、使うと例外を投げます。
2. 検証器は `templates/cloudflare/google-id-token-verifier.ts`（WebCrypto と `fetch`）です。生成されたアプリの `googleIdTokenVerifier` オプションに渡すと、packageの既定の検証器より優先されます。RS256署名をGoogleの公開鍵（`https://www.googleapis.com/oauth2/v3/certs`、`Cache-Control` に従ってisolate内にキャッシュ）で確認し、`alg` をRS256に固定、`iss`・`aud`・`exp`・`iat` を `google-auth-library` と同じ5分の時計ずれ許容で見ます。nonce・hosted domain・email_verified はpackage側の検査のままです。未知の `kid` のときだけ鍵を1回再取得します。

CLIやpackageを上げたときは、`test/extension.test.mjs` が「署名違い・別クライアント宛・別issuer・期限切れ・`alg: none`・未知の鍵・nonceの使い回し」を弾くこと、正規のトークンで認可コードフローが最後まで通ること、検証器が型検査を通ることを確認します。ここが落ちたら、packageの `GoogleIdTokenVerifier` 契約が変わっていないかを見てください。

#### 永続化

- nonce（ボタンのクリックと認可トランザクションを結ぶ）は、CLIが生成する `JsonGoogleLoginNonceStore` が共有D1の `oidc_records`（`kind = 'google-login-nonce:'`）へ保存します。1回使うと消えます。
- Googleアカウントから作ったユーザーは `templates/cloudflare/persistence.ts` の `createD1UserStore().linkFederatedIdentity()` が、CLIの `--db kv` ストアへ委譲して `oidc_records`（`kind = 'oidc:user:'` / `'oidc:federated_identity:'`）へ保存します。サブジェクトはGoogleの `sub` ごとにCLIが発行するランダムなUUIDで、Googleが申告したプロフィール・メールのclaimだけをコピーします。どちらも `op_id` 単位なのでReaperの回収にそのまま乗ります。
- ポータルのアカウントとGoogleのアカウントは同じ `getClaims()` で引かれます（先にポータル側、無ければCLIのストア）。UUIDのサブジェクトはポータルのユーザー名として使えない形なので衝突しません（`test/extension.test.mjs`）。

### `dpop`

- `/token` に `DPoP` ヘッダー（DPoP proof）を付けたリクエストには、その鍵に束縛したアクセストークン（`cnf.jkt`、`token_type: DPoP`）を発行します。publicクライアントならRefresh Tokenも束縛されます。proofの無いリクエストは従来どおりBearerです。
- `/userinfo` は束縛されたトークンを `Authorization: DPoP <token>` と同じ鍵のproofでだけ受け付け、Bearerとしての提示は401で拒否します。`/authorize` の `dpop_jkt` で認可コードを鍵に束縛することもでき、`par` を併用すればPARのproofでも束縛できます。`dynamic-client-registration` を併用すると `dpop_bound_access_tokens` も登録できます。
- **packageは不要で、ポータルで入力する項目もありません。** 安定機能なので試験的な機能の注意書きは付けません。
- proofの `jti` の再利用拒否（RFC 9449 §11.1）は、`private_key_jwt` と同じ `clientAssertionJtiStore` を使います。このストアは他のストアと同じく共有D1にあるので、isolateをまたいでも同じproofは2回通りません（`test/extension.test.mjs` が検査します）。新しい永続化は不要で、`EXTENSION_WIRING.dpop` は空の `apply()` です。
- **nonce（`DPoP-Nonce`）は使いません。** CLIの既定どおり `dpopNonceRequiredAtAuthorizationServer` / `dpopNonceRequiredAtResourceServer` は `false` です。有効にするとWorkerのisolateごとに鍵が変わり、別isolateが出したnonceを受け付けられなくなるため、有効にするなら全isolateで同じ `dpopNonceSecret`（32バイト以上）を渡す配線が要ります。
- ポータルが登録するクライアントは `dpopBoundAccessTokens` を持たないので、proofなしのトークン要求も拒否されません。

### `mtls`

- OAuth 2.0 Mutual-TLS（RFC 8705）です。CLIが `features/mtls/` へ生成し、packageは不要です。Discoveryに `tls_client_certificate_bound_access_tokens: true` と、`token_endpoint_auth_methods_supported` の `tls_client_auth` / `self_signed_tls_client_auth` が載ります。
- **このOPはTLSを終端せず、証明書も検証しません。** 生成コードは、TLSを終端するリバースプロキシが `Client-Cert` ヘッダー（RFC 9440）に入れた証明書を読みます。workers.dev のWorkerの前にはこのヘッダーを設定・除去するプロキシが無いので、**ヘッダーは呼び出し側が自分で付けた値そのまま**です。つまり束縛の形（`cnf` の `x5t#S256`、UserInfoが同じ証明書を要求すること）は試せますが、秘密鍵の所持は証明されません。カタログの説明文にもそう書いています。これはexperimentalの「不安定」とは別の話（機能は安定していて、この実行環境の制約）なので、experimentalの注記は付けません。
- 作成画面のオプション「このクライアントのアクセストークンを証明書に束縛する」を選ぶと、ポータルが登録するクライアントに `tlsClientCertificateBoundAccessTokens: true` が付きます（`EXTENSION_WIRING.mtls.entrypoint` が生成時に `src/index.ts` へ書き込みます）。このとき `/token` は `Client-Cert` の無いリクエストとDPoP proof付きのリクエストを `invalid_request` で拒否し、`/userinfo` は同じ証明書を付けたリクエストだけを受け付けます（それ以外は401）。選ばなければトークンはBearerのままです。
- 証明書によるクライアント認証（`tls_client_auth` / `self_signed_tls_client_auth`）は、生成されたままでは誰にも使えません。ポータルのクライアントはこの認証方式を登録せず、`dynamic-client-registration` も設定を手で編集するまでこの方式の登録を受け付けないためです。ヘッダーを偽装できる環境なので、この状態を保ってください。
- 新しい永続化は不要です。束縛（`cnf`）はアクセストークンとRefresh Tokenの既存レコードに乗ります。

### `par`

- `POST /par` が生えます。クライアント認証（public: `none` / confidential: `client_secret_post`）を通したうえで認可リクエストを受け取り、`request_uri` と `expires_in` を201で返します。
- `/authorize` は `request_uri` を先に解決し、pushされたパラメータだけを検証します。クエリに載せた他のパラメータは無視されます。
- `request_uri` は使い捨てです。取り出しは `DELETE ... RETURNING` の1文で行うため、同じ `request_uri` を同時に2本投げても片方しか通りません。発行元と異なる `client_id` からの提示も拒否します。
- Discoveryに `pushed_authorization_request_endpoint` と `require_pushed_authorization_requests` が追加されます。`request_uri_parameter_supported` は `false` のままです。これはOIDC Core 1.0 §6.2 のRequest Object by referenceを指す項目で、RFC 9126 §5 が「PARで得た `request_uri` は他のメタデータに関係なく認可エンドポイントで使える」と明記しているため、PARのために書き換えてはいけません。
- 「PARを必須にする」を選ぶと、`request_uri` のない `/authorize` を拒否します（生成された `features/par/config.ts` の `parConfig.requirePushedAuthorizationRequests` を生成時に書き換えます）。
- D1版のストアは `ProviderStores.parStore` として渡します（`createD1ProviderStores()`）。cli 0.21 から `features/par/feature.ts` がこれを優先して読むので、`feature.ts` へのパッチは不要になりました。
- pushされたリクエストは共有D1の `oidc_records`（`kind = 'par-request:'`）へ `op_id` 単位で保存され、24時間後のReaper回収対象に含まれます。クライアント認証情報は保存されません。
- スコープ検証はクライアント認証の後に行います（RFC 9126 §2.1）。未認証の呼び出しは `invalid_client` で返り、許可スコープの一覧が漏れません。

### `jarm`

- `response_mode=query.jwt`（またはそのショートハンド `jwt`）を指定したリクエストに限り、`/authorize` と `/consent` の認可レスポンス（成功時の `code` / `state`、エラー時の `error` / `error_description` / `state`）を平文のクエリパラメータではなく、署名付きJWT1個を運ぶ `response` パラメータとして返します。指定しないリクエストは今まで通りの平文クエリのままです。
- レスポンスJWTは常にRS256で署名され、`/.well-known/jwks.json` の同じ `kid` で検証できます。有効期間はCLIが生成する `features/jarm/` の `jarmConfig.jarmResponseLifetimeSeconds`（既定60秒）です。ポータルから調整できる設定項目はありません。
- Discoveryに `response_modes_supported: ['query', 'query.jwt', 'jwt']` と `authorization_signing_alg_values_supported: ['RS256']` が追加されます。
- `fragment.jwt` / `form_post.jwt` はこのOPが実装する `response_type=code` の認可コードフローでは使わないため未実装で、指定すると `invalid_request` になります（平文のクエリエラーとして返ります。JARM自体を解釈できていないリクエストなので、JWTでは返せません）。
- 新しい永続化は不要です。JARMで返すかどうかの選択（`jarmResponseMode`）は既存の認可トランザクションレコードに乗るため、共有D1のトランザクションストアがそのまま運びます。
- このリポジトリが `/authorize` に当てるスコープ強制パッチは、CLI自身の `AuthorizationError` を投げます。それを署名付きJWTのエラー応答に変えるのはCLI側なので、パッチはJARMを意識しません（`EXTENSION_WIRING.jarm` は空の `apply()`）。

### `ciba`

- ブラウザ操作ができない消費デバイス（コールセンター端末・キオスク端末・スマートスピーカーのバックエンド等）向けの認可方式です（pollモードのみ）。消費デバイスが `POST /backchannel_authentication`（クライアント認証必須）へ `login_hint` で利用者を名指しし、`auth_req_id` を受け取ります。利用者は自分のブラウザで `GET /ciba` を開いてサインインし、保留中のリクエスト（クライアント・スコープ・`binding_message`）を確認して承認/拒否します。消費デバイスは `/token` を `grant_type=urn:openid:params:grant-type:ciba` でポーリングして結果を受け取ります。
- Discoveryに `backchannel_authentication_endpoint` と `backchannel_token_delivery_modes_supported: ['poll']` が追加され、`grant_types_supported` に `urn:openid:params:grant-type:ciba` が加わります。
- `/backchannel_authentication` は `/authorize` を経由しないため、公開スコープの強制はこの機能専用のパッチで行います（下表）。作成画面で選ばなかったスコープを要求すると、`auth_req_id` を発行する前に `invalid_scope` で拒否します。
- この機能を選ぶと、クライアントの登録 `grantTypes` に `urn:openid:params:grant-type:ciba` が追加されます（`scripts/deploy-op.mjs` の `clientGrantTypes`）。追加し忘れると全てのポーリングが `unauthorized_client` になります。public クライアントは常に拒否されます（ライブラリが強制）。
- `/ciba` のログインフォームは、Device Authorization Grantの `/device/login` と同じ理由（ログインCSRF対策）でCookieバインディングを要求します。承認/拒否 (`/ciba/approve`) はOPセッション自体に紐付くためバインディングCookieを使いません（詳しくは生成される `features/ciba/verification.ts` のコメントを参照）。
- 認可コード等の同時実行対策は`auth_req_id`の使い捨て（`consume()` を `DELETE ... RETURNING` の1文で実行）で担保されます。PAR・Device Authorization Grantと同じパターンです。
- **永続化が必要です。** 生成コードの `createInMemoryCibaAuthenticationRequestStore` / `createInMemoryCibaLoginTransactionStore`（`store.ts`）は開発用のin-memory実装なので、`templates/cloudflare/persistence.ts` の `createD1CibaAuthenticationRequestStore` / `createD1CibaLoginTransactionStore` が共有D1版を実装します。前者は `oidc_records`（`kind = 'ciba-request:'`）へ `authReqId` をキーに保存し、`listPendingBySubject()` はこの `kind` の範囲を1回のD1クエリで読んでアプリ側で絞り込みます（1利用者あたりの保留上限が `cibaConfig.maxPendingPerSubject`＝最大100件のため、この規模のテーブルでは十分です）。後者は `kind = 'ciba-login-transaction:'` へ `id` をキーに保存します。
- `templates/cloudflare/index.ts` は両ストアのD1版を `applyOidc()` のオプションとして常に渡し、`EXTENSION_WIRING.ciba.apply()` が `features/ciba/feature.ts` の `context` フックをオプションのD1版優先に書き換えます（この機能を選ばなかったOPではフックが無いため無害です）。

### `jwt-introspection-response`

- 既存の `POST /introspect`（Introspection機能が必要）の応答を、呼び出し元が `Accept: application/token-introspection+jwt` を指定したときだけ署名付きJWT（RS256、`application/token-introspection+jwt`）として返します。指定しない呼び出し（`Accept` なし・`application/json`・ワイルドカード）は今まで通りJSONのままです。専用エンドポイントは増えません。
- 分岐はクライアント認証・トークン解決の**後**に置かれます（RFC 9701 §8.2 downgrade prevention）。Acceptヘッダで認証をバイパスすることはできません。
- 応答メンバーは署名前に「認証済みの呼び出し元がこのトークンについて見てよい範囲」へ絞り込まれます（RFC 9701 §3/§5）。トークンの発行先クライアントでも `aud` に載っているクライアントでもない呼び出し元には `{ active: false }` が返り、未知のトークンと区別が付きません。
- 署名鍵はRS256に固定です（クライアントが `introspection_signed_response_alg` を登録しなかった場合の既定）。Discoveryに `introspection_signing_alg_values_supported: ['RS256']` が追加されます。
- CLIが自己完結で生成するため、`EXTENSION_WIRING['jwt-introspection-response']` のエントリは空の `apply()` です。**前提として `introspection` 標準機能が有効である必要があります**（CLI自身が `--disable introspection` との組み合わせをエラーにします）。カタログの `requires` に書いてあるので、ポータルがこの組み合わせを作らせません（下の「機能どうしの依存」）。

### `dynamic-client-registration`

- `POST /register` にJSONでメタデータを送ると `client_id`（機密クライアントなら `client_secret` も）が発行され、すぐに `/authorize` と `/token` で使えます。Discoveryに `registration_endpoint` が追加されます。
- 登録は**認証なし（open registration）**です。生成コードの `initialAccessToken` は未設定のままで、ポータルからは指定できません。代わりに1つのOPあたり `maxRegisteredClients`（既定100件）で打ち止めになり、超えると429を返します。
- 登録済みクライアントは共有D1の `oidc_records`（`kind = dynamic-client:`、期限なし）に保存します（`templates/cloudflare/persistence.ts` の `createD1DynamicClientStore`）。生成コードの既定はインメモリで、Workersではisolateごとに消えてしまうためです。Reaperの `op_id` 単位の削除にそのまま乗ります。
- cli 0.21 から、ストアは `ProviderStores.dynamicClientStore` として渡します（`createD1ProviderStores()`）。`features/dynamic-client-registration/feature.ts` が登録エンドポイントと2つのリゾルバー（`withDynamicallyRegisteredClients()` / `withDynamicallyRegisteredClientKeys()`）の両方にこれを使うので、以前の `feature.ts` / `store.ts` へのパッチは削除しました（`EXTENSION_WIRING['dynamic-client-registration']` は空の `apply()`）。登録したクライアントが次のリクエストで解決できることは `test/extension-protocols.test.mjs` が検査します。
- cli 0.17から、登録時に `jwks` / `jwks_uri`（`private_key_jwt` や署名付きRequest Object用）と `request_uris` を受け付けます。`jwks_uri` と `request_uris` はOPが取得しに行くURLで、CLIがhttpsの公開ホストに限定します。登録上限を超えた保存の取り消しにストアの `delete()` を使うため、`createD1DynamicClientStore` も `delete()` を実装しています。
- RFC 7592（登録の更新・削除）は実装されていません。

### `rp-initiated-logout`

- RPが利用者を `/logout`（GET・POST）へ送ると、OPは確認画面を出し、利用者が承認（`POST /logout/approve`）したときだけOPのブラウザセッションを終了します。確認なしでセッションを消すとCSRFでログアウトさせられるため、確認は省けません。
- 確認画面は、HttpOnly Cookie（`oidc_logout_confirm`）とフォームの隠し `csrf_token` が両方そろって一致したときだけ承認を受け付けます。どちらか片方では何も削除されません。
- 画面の文言は、`id_token_hint` の有無や正否、セッションの有無によらず固定です（セッションの存在を探るオラクルにならないようにするためです）。
- Discoveryに `end_session_endpoint` が追加されます。
- 生成コードの `rpInitiatedLogoutConfig.postLogoutRedirectUris` は**空のまま**です（fail safe）。ログアウトは常にOP自身の「ログアウトしました」画面で終わり、`post_logout_redirect_uri` へはリダイレクトしません。RPへ戻したい場合は、生成されたOPの `features/rp-initiated-logout/config.ts` を手で編集してください（ポータルからは指定できません）。
- 新しい永続化は不要です。終了させるのは既存のブラウザセッションレコードで、共有D1のストアがそのまま扱います。CLIが自己完結で生成するため、`EXTENSION_WIRING['rp-initiated-logout']` のエントリは空の `apply()` です。
- `backchannel-logout`・`frontchannel-logout`・`session-management` はこの機能のログアウトを起点に動くため、いずれもこの機能を必要とします。

### `backchannel-logout`

- OpenID Connect Back-Channel Logout 1.0 です。`rp-initiated-logout` の `/logout` がブラウザセッションを終了したとき、そのセッションでログインしたクライアントの `backchannel_logout_uri` へ、OPが Logout Token を `POST` します。IDトークンには `sid` が入り、Discoveryに `backchannel_logout_supported` / `backchannel_logout_session_supported` が載ります。エンドポイントは増えません。
- **`rp-initiated-logout` が必要です**（カタログの `requires`）。
- ポータルで入力するのは `backchannel_logout_uri` です。`EXTENSION_WIRING['backchannel-logout'].entrypoint` が、ポータルのクライアントの `backchannelLogoutUri` として生成時に `src/index.ts` へ書き込みます。
- 送信先はCLIが「公開ホストのhttps URL」に限定します（`jwks_uri` と同じ規則。localhostやプライベートアドレスへは送りません）。リダイレクトは追わず、5秒でタイムアウトします。カタログの `pattern` もhttpsだけを受け付けます。送信に失敗してもログアウト自体は完了します。
- 新しい永続化は不要です。「このセッションでログインしたクライアント」はブラウザセッションのレコード（共有D1）に乗ります。

### `frontchannel-logout`

- OpenID Connect Front-Channel Logout 1.0 です。`/logout` のログアウト画面が、そのセッションでログインしたクライアントの `frontchannel_logout_uri` を非表示のiframeで開きます（`iss` と `sid` をクエリに追加）。IDトークンには `sid` が入り、Discoveryに `frontchannel_logout_supported` / `frontchannel_logout_session_supported` が載ります。エンドポイントは増えません。
- **`rp-initiated-logout` が必要です**（カタログの `requires`）。
- ポータルで入力するのは `frontchannel_logout_uri` です。仕様（§2）はリダイレクトURLと同じスキーム・ホスト・ポートのURLを求めますが、CLIがこれを検査するのは `POST /register` で登録されたクライアントだけで、ポータルのクライアントについては検査されません。入力欄のヒントに書いてあります。
- ブラウザがサードパーティCookieを遮断している場合、iframe内のRPは自分のセッションCookieを読めないことがあります。これは仕様自体の制約です。

### `session-management`

- OpenID Connect Session Management 1.0 です。認可レスポンスに `session_state` が付き、RPが埋め込む `check_session_iframe`（`GET /session/check`、補助の `GET /session/check/origin`）が生えます。Discoveryに `check_session_iframe` が載ります。
- **`rp-initiated-logout` が必要です**（カタログの `requires`）。ログアウトでブラウザ状態のCookieが書き換わり、iframeが `changed` を返すようになります。
- `templates/cloudflare/index.ts` は全レスポンスに `X-Frame-Options: DENY` を付けますが、`check_session_iframe` はRPに埋め込まれるためのページです。`EXTENSION_WIRING['session-management'].entrypoint` が `/session/check` だけをこのヘッダーの対象から外します（`/session/check/origin` や他の画面は対象のまま。`test/extension-protocols.test.mjs` が検査します）。この機能を選ばなかったOPでは例外はありません。
- ブラウザがサードパーティCookieを遮断している場合、iframeはブラウザ状態のCookieを読めず、常に `changed` を返すことがあります。これも仕様自体の制約です。
- 新しい永続化は不要です。

## 新しい拡張機能を配線する手順

`npm run packages:update` は `--help` に現れた未知のIDを `extension-features.json` へ `status: "detected"` として追記します。この状態ではポータルに出ません。選択できるようにするには次を行います。

1. **packageと生成物を読む。** packageを持つ機能は `--help` の説明にpackage名が出ます。前提の機能（「requires …」）もここに書かれるので、あればカタログの `requires` に入れます。`--enable <feature-id>` の有無で2回生成して差分を取ります。

   ```sh
   npx @maronn-openid-connect/cli@<version> generate hono -o /tmp/base
   npx @maronn-openid-connect/cli@<version> generate hono --enable <feature-id> -o /tmp/with
   diff -ru /tmp/base /tmp/with
   ```

2. **packageを依存に入れる（packageを持つ機能だけ）。** カタログの `package` は持たなければ `null` にします。`npm install --save-exact <package>@<version>` のあと、`package.json` の `config` に `maronnOidc…` を足し、`scripts/check-package-updates.mjs` の `TRACKED_PACKAGES` に載せます。`package-lock.json` は手で編集しないでください。
3. **Workersで動くか確認する。** 生成物を `bundle()` に通し、`workerd`（`npm i workerd` で入ります）で実際にロードしてみます。Node前提のpackage（`google-auth-library` など）はここで落ちます。落ちたら、`bundle()` の `alias` で差し替えるか、同じ契約の実装を `templates/cloudflare/` に置いて生成アプリのオプションへ注入してください。
4. **必要なら永続化を足す。** 生成コードがin-memoryストアを持つ場合は `templates/cloudflare/persistence.ts` にD1版を実装します。`oidc_records` に新しい `kind` prefixを足せば、Reaperの `op_id` 単位削除にそのまま乗ります。
5. **生成側に登録する。** `scripts/generate-op.mjs` の `EXTENSION_WIRING` にエントリを足します。`reads` は `apply()` が書き換える生成ファイルの一覧、`apply(sources, options)` は生成コードの書き換え、`files` は生成ディレクトリへコピーするテンプレート、`entrypoint(source, options)` は `templates/cloudflare/index.ts` への差し込みです（実行時に必要な設定はエントリポイントでしか渡せません）。いずれもマーカー不一致は例外で落ちます。
6. **カタログを仕上げる。** `extension-features.json` の当該エントリを `status: "supported"` にし、`package` / `label` / `spec` / `summary` / `endpoints` / `options` を埋めます。入力が要るoptionは `type: "text"` と `pattern` を書きます。連携先での設定が要るなら `after_create` に手順を書きます。**手順5より先に `supported` にしないこと**（ポータルは `supported` を無条件に出すため、配線が無いとユーザーの作成枠を消費したうえでCIで失敗します）。
7. **テストを足す。** `test/extension.test.mjs`（外部連携とDPoP）か `test/extension-protocols.test.mjs`（CLIだけで生成されるプロトコル機能）に倣い、生成→バンドル→リクエストまで通すテストを書きます。外部サービスへは繋がないので、その外部サービスの代役（`google-login` なら署名鍵と証明書エンドポイントの `fetch`）をテスト内に用意します。
8. `npm run check` を通してからコミットします。

CLIの `--enable` がそのIDを受け付けない場合はCLIの更新待ちです。カタログは `detected` のままにしてください（`test/extension.test.mjs` がカタログと固定CLIの対応関係を検査します）。
