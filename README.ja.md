# multi-platform-connect

略称: `mpc`

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

## エージェント向けワンライナーインストール

次の一文を Cursor などのエージェントに貼り付けてください:

```text
https://github.com/HanochZhu/multi-platform-connect から multi-platform-connect をインストールしてください。Node.js 20 以降があることを確認してリポジトリをクローンし、`.cursor/skills/install-multi-platform-connect/SKILL.md` に従って依存関係のインストール、MCP 設定、ローカルピアの起動、デバイス確認を行ってください。2 台のマシンの初回接続では共有トークンは不要で、相手側は通知だけ出します。完了後、インストール先、LAN アドレス、ポート 17890 を報告してください。
```

リポジトリをクローンしたあと、エージェントはその skill をインストール手順として使います。

LAN 上でクロスプラットフォーム試験を行うための MCP ツールです。すべてのマシンは対等なピアであり、ほかのデバイスを制御することも、ほかのデバイスから制御されることもできます。各ピアはスクリーンショット取得、コマンド実行、コンピュータ操作を受け付けます。どのマシンでも MCP サーバーを起動でき、Cursor などの環境にあるエージェントがピアの検出、対象選択、操作を行えます。

## 構成

![すべてのマシンが対等なピア](docs/images/architecture.png)

- すべてのマシンが同じピアプロセスを動かします。専用の制御マシンはありません。
- ピアは外部からの制御を受け付け、ほかのピアを検出して操作することもできます。
- MCP はどのマシンでも起動できます。MCP を起動すると、ローカルピアも同時に立ち上がります。
- ピアは既定で TCP `17890` を待ち受けます。検出用ブロードキャストは UDP `17891` を使います。

## 利用デモ

同じ LAN 上の 2 台、`lab-mac`（`192.168.1.20`）と `lab-linux`（`192.168.1.21`）で流れを示します。ペアリング後は、どちらからでも相手を操作できます。

![2 台での利用フロー](docs/images/usage-flow.png)

### 1. 各マシンでピアを起動する

両方のマシンで実行します:

```bash
npx mpc agent
```

起動に成功すると `http://192.168.1.20:17890` のような LAN URL が表示されます。このプロセスは起動したままにしてください。

### 2. ヘルスチェックしてデバイスを一覧する

`lab-mac` で実行します:

```bash
curl http://127.0.0.1:17890/health
npx mpc devices
```

ヘルスチェックは `{"ok":true}` を返します。一覧にはローカルマシンと `lab-linux` が出ます。初回接続のあと、`lab-linux` の `"authorized"` は `true` になります。

```json
{
  "id": "7c2e1a90-4b11-4f0a-9c3d-2f8a1b6e5d44",
  "name": "lab-linux",
  "platform": "linux",
  "host": "192.168.1.21",
  "port": 17890,
  "online": true,
  "authorized": true
}
```

既定の `all` モードでは、`lab-linux` が初回接続を通知し、`lab-mac` を記憶します:

```text
first connection from lab-mac (...); allowing without token verification
```

![2 台のピアの初回接続](docs/images/pairing.png)

### 3. コマンドを実行して画面を取得する

`npx mpc devices` が返した `id` を使います:

```bash
npx mpc exec --device 7c2e1a90-4b11-4f0a-9c3d-2f8a1b6e5d44 -- uname -a
npx mpc screenshot --device 7c2e1a90-4b11-4f0a-9c3d-2f8a1b6e5d44 --out lab-linux.png
```

`exec` はリモートのコマンド、stdout、stderr、終了コードを返します。`screenshot` は PNG を書き出し、画像サイズとパスを表示します。`lab-linux` から `lab-mac` を操作する場合も同じコマンドです。

### 4. Cursor にほかのマシンを操作させる

`lab-mac` でこのリポジトリを Cursor で開き、`mpc` MCP サーバーを有効にします。そのあと次のように依頼します:

```text
LAN デバイスを一覧し、lab-linux で uname -a を実行して、画面を取得してください。
```

エージェントは先に `list_devices` を呼び、続いて `lab-linux` のデバイス id で `run_command` と `computer_observe` を呼びます。

![Cursor にほかのマシンを操作させる](docs/images/agent-control.png)

### 5. ホワイトリストの確認コードでペアリングする

受け入れ側がホワイトリスト方式の場合:

```bash
npx mpc access whitelist
```

初回接続では、両方のマシンに同じ 6 桁コードが表示されます。受け入れ側で確認します:

```bash
npx mpc pair pending
npx mpc pair confirm 042681
```

確認が終わるまで、`npx mpc devices` ではそのピアの `"authorized"` が `false` のままです。

## 動作要件

- Node.js 20 以降
- すべてのデバイスが同一 LAN にあり、互いのピアポートへ到達できること
- スクリーンショットとコンピュータ操作は、同梱の `agent-desktop` を優先します。macOS ではターミナルまたは Node に「画面収録」と「アクセシビリティ」権限を付与してください。
- `agent-desktop` が使えない場合の代替:
  - スクリーンショット: macOS は `screencapture`、Linux は `grim`、`gnome-screenshot`、`scrot`、ImageMagick の `import`、Windows は PowerShell
  - コンピュータ操作: macOS は「アクセシビリティ」、Linux は `xdotool`、Windows は PowerShell

## ピアのインストール

LAN に参加する各マシンで、次の手順を実行します。インストールと起動の流れはすべてのマシンで同じです。

### 1. リポジトリを取得して依存関係を入れる

この README 先頭の[エージェント向けワンライナーインストール](#エージェント向けワンライナーインストール)をエージェントに貼り付けてください。クローン後、エージェントは `.cursor/skills/install-multi-platform-connect/SKILL.md` に従います。`npm install` のあと、リポジトリのルートで `npx mpc` を使ってコマンドを実行します。

`npx mpc agent` または `npx mpc mcp` の起動時に、GitHub 上の `package.json` バージョンを確認します。GitHub の方が新しければ最新コードを取得し、必要なら依存関係を入れて再起動します。取得前に作業ツリーはクリーンである必要があります。`MPC_NO_AUTO_UPDATE=1` で確認を省略でき、`npx mpc update` ですぐに確認することもできます。

### 2. ピアを起動する

ほかのピアがこのデバイスへ接続でき、このデバイスからもほかを制御できるよう、このプロセスを起動したままにしてください:

```bash
npx mpc agent
```

または:

```bash
npm run agent
```

起動に成功すると、次のような出力が表示されます:

```text
peer listening on 192.168.1.20:17890 (hostname); can control others and be controlled
lan: http://192.168.1.20:17890
This peer can control other devices and can be controlled by them.
The first connection from another LAN peer is allowed after a prompt; no shared token is required.
Keep this process running so other peers can reach this device.
```

よく使うオプション:

```bash
npx mpc agent --port 17890 --name lab-mac
```

| フラグ / 環境変数 | 用途 |
| --- | --- |
| `--port` / `MPC_AGENT_PORT` | ピアの HTTP ポート。既定値は `17890` |
| `--name` / `MPC_DEVICE_NAME` | 公開するデバイス名 |
| `--host` | 待ち受けアドレス。既定値は `0.0.0.0` |
| `MPC_TOKEN` | このピアのトークンを上書き |

2 台のマシンが初めて接続するときは、トークンを手作業で揃える必要はありません。以降の要求は初回接続で交換したトークンを使います。

受け入れ方法は `~/.multi-platform-connect/config.json` の `accessMode` で切り替えます。

- `all`（既定）: すべて許可します。相手ピアは初回接続を通知し、そのマシンを記憶します。
- `whitelist`: ホワイトリストにあるデバイスだけを許可します。初回接続では、アクセス側と受け入れ側の両方に同じ 6 桁の確認コードが表示されます。受け入れ側で `npx mpc pair confirm <code>` を実行すると、相手がホワイトリストに入ります。

```bash
npx mpc access              # 現在のモードを表示
npx mpc access all          # すべて許可
npx mpc access whitelist    # ホワイトリスト方式に変更
npx mpc whitelist           # 許可済みデバイスを表示
npx mpc pair pending        # 未確認コードを表示
npx mpc pair confirm 042681
```

### 3. LAN のポートを開放する

各ピアからほかのピアへ、次の通信ができることを確認してください:

- TCP `17890`: ピアの HTTP API
- UDP `17891`: LAN 検出用ブロードキャスト
- mDNS（UDP `5353`）: デバイスの自動検出

システムのファイアウォールが Node.js を遮断している場合は、これらのポートへの受信を許可してください。

### 4. ピアの準備完了を確認する

ローカルマシンでヘルスチェックします:

```bash
curl http://127.0.0.1:17890/health
```

どのマシンからでも検出済みピアを一覧できます:

```bash
npx mpc devices
```

ほかのデバイスが表示され、`authorized` が `true` になっていれば準備完了です。`all` モードでは、最初の一覧取得で自動的にペアリングします。`whitelist` モードでは、先に受け入れ側で 6 桁コードを確認してください。

どのマシンからでも、ほかのピアを操作できます:

```bash
npx mpc screenshot --device <device-id> --out remote.png
npx mpc exec --device <device-id> -- uname -a
npx mpc shell --device <device-id>
```

### 5. 検出できないときは手動で登録する

mDNS やブロードキャストが遮断されている場合は、このマシンで相手のアドレスを登録します:

```bash
npx mpc peer add 192.168.1.20:17890
```

環境変数 `MPC_PEERS=192.168.1.20:17890,192.168.1.21:17890` を設定することもできます。

## どのマシンでも MCP を起動できる

このリポジトリには `.cursor/mcp.json` が含まれています。どのマシンでも Cursor でプロジェクトを開き、その MCP を有効にすると、エージェントがデバイス機能を呼び出せます。

手動で起動することもできます:

```bash
npx mpc mcp
```

MCP は起動時にローカルピアを自動で動かします。そのマシンでピアがすでに動いている場合、ポートが使用中なら既存プロセスを再利用します。MCP にローカルピアを起動させたくない場合は、`MPC_NO_LOCAL_AGENT=1` を設定してください。

## エージェントが使える MCP ツール

| ツール | 用途 |
| --- | --- |
| `list_devices` | OS、アーキテクチャ、アドレス、オンライン状態、機能、選択中ピア、制御セッションを含む LAN ピア一覧 |
| `get_device` | 1 台のピア詳細を表示 |
| `select_device` | 既定ピアを選び、制御セッションを作成または再利用する |
| `run_command` | `deviceId` または `sessionId` のピアでコマンドを実行し、コマンド引数、stdout、stderr、終了コード、所要時間を返す。省略時はそのセッションの cwd と env を使う |
| `job` | バックグラウンドコマンドを管理する。`action` は `start`、`status`、`list`、`logs`、`wait`、`stop`、`stdin`、`events`。`wait` はジョブ実行中でも現在状態と最新ログを返す |
| `shell` | 永続リモートシェルを保持する。`action` は `status`、`cd`、`env`、`exec`、`stdin` |
| `file` | ファイルの読取、書込、一覧、glob、grep、アップロード、ダウンロード。`action` は `read`、`list`、`write`、`glob`、`grep`、`upload`、`download` |
| `process` | プロセスの一覧または停止。`action` は `list` または `kill` |
| `workspace` | 既存 checkout の検索、検査、独立 worktree の準備、SHA に対する成果物照合、占有確認、またはコンパイル用パスの一括準備。`action` は `discover`、`inspect`、`ensure`、`artifacts`、`occupancy`、`prepare` |
| `computer_observe` | リモート画面を取得し、画像、表示サイズ、カーソル位置、ウィンドウ一覧、クリック可能なアクセシビリティ参照を返す |
| `computer_move` | 対象ピアのマウスを移動 |
| `computer_click` | 対象ピアでクリック |
| `computer_drag` | 対象ピアでドラッグ |
| `computer_scroll` | 対象ピアでスクロール |
| `computer_type` | 対象ピアで文字を入力 |
| `computer_key` | 対象ピアでキーまたはショートカットを入力 |

制御対話は `sessionId` で区別します。先に `list_devices` を呼び、以降のツールには `deviceId` を渡せます。MCP プロセスはデバイスごとに制御セッションを作成または再利用し、その MCP プロセスが生きている間保持します。必要な場合は `select_device` で `sessionId` を受け取り、明示的に渡すこともできます。1 台のマシンで複数の制御セッションを同時に持てます。`list_devices` は誰がどのセッションとジョブを持っているかを示します。ジョブと永続シェルはセッションごとに分離されます。キーボードとマウスは排他のままで、別の対話は保持側が入力を解放するかセッションが期限切れになるまで拒否されます。

コマンドラインでは `npx mpc shell --device <id>` が 1 つのプロセスと 1 つの制御セッションを維持します。以降の `exec`、`job`、ファイル操作はそのセッションを再利用します。長いジョブは `job start` で開始し、`job wait` または `job logs --tail 2000` で確認します。`wait` がタイムアウトしても、現在状態と最新ログを返します。

## よく使うコマンド

```bash
npx mpc mcp                      # このピアで MCP を起動
npx mpc agent                    # 対等な LAN ピアを起動
npx mpc devices                  # LAN ピアを一覧
npx mpc screenshot --device <id> # ピアの画面を取得
npx mpc exec --device <id> -- uname -a
npx mpc shell --device <id>      # 以降の CLI コマンドで制御セッションを再利用する
npx mpc job start --device <id> -- npm test
npx mpc job logs --device <id> --id <jobId> --tail 2000
npx mpc get --device <id> --remote artifacts --local ./artifacts
npx mpc token                    # このピアのトークンを表示
npx mpc peer add <host:port>     # ピアを手動登録
npx mpc access whitelist         # ホワイトリスト方式に変更
npx mpc pair confirm <code>      # 初回接続コードを確認
npx mpc update                   # GitHub に新しい版があれば最新を取得
npm test                                    # テストを実行
npm run typecheck                           # 型チェック
```
