# multi-platform-connect

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

LAN 上でクロスプラットフォーム試験を行うための MCP ツールです。試験対象の各マシンでデバイスエージェントを動かし、スクリーンショット取得とコマンド実行を担当します。制御マシンでは MCP サーバーを動かし、Cursor などの環境にあるエージェントがデバイスの検出、対象選択、スクリーンショット、コマンド実行を行えるようにします。

## 構成

```
Cursor / Agent
      │ stdio
      ▼
 MCP サーバー（制御マシン）  ── LAN ──►  デバイスエージェント（macOS / Linux / Windows）
      │                                          │
      └──────── mDNS + UDP ブロードキャスト検出 ──┘
```

- 制御マシンで MCP を起動すると、ローカルエージェントも自動で立ち上がるため、そのマシンはすぐに試験できます。
- ほかのマシンではデバイスエージェントを個別にインストールして起動し、制御マシンと同じトークンを使う必要があります。
- エージェントは既定で TCP `17890` を待ち受けます。検出用ブロードキャストは UDP `17891` を使います。

## 動作要件

- Node.js 20 以降
- すべてのデバイスが同一 LAN にあり、エージェントのポートへ到達できること
- スクリーンショットの依存関係:
  - macOS: 標準の `screencapture`。ターミナルまたは Node に「画面収録」権限を付与してください
  - Linux: `grim`、`gnome-screenshot`、`scrot`、ImageMagick の `import` のいずれかをインストール
  - Windows: 標準の PowerShell

## デバイスエージェントのインストール

試験対象にする各マシンで、次の手順を実行します。制御マシンを MCP 経由で自分自身に対してだけ使う場合は、別途エージェントを起動しなくても構いません。

### 1. リポジトリを取得して依存関係を入れる

```bash
git clone git@github.com:HanochZhu/multi-platform-connect.git
cd multi-platform-connect
npm install
```

Windows PowerShell でも同じコマンドを使えます。HTTPS を使う場合:

```bash
git clone https://github.com/HanochZhu/multi-platform-connect.git
```

### 2. 共有トークンを合わせる

デバイス同士は同じトークンで認証します。初回実行時、各マシンは `~/.multi-platform-connect/config.json` に独自のトークンを書き込むため、ほかのマシンは制御マシンのトークンに合わせる必要があります。

制御マシンでトークンを表示します:

```bash
npx tsx src/cli.ts token
```

対象マシンでは、次のいずれかの方法で同じトークンを設定します。

現在のターミナルだけで有効にする場合:

```bash
# macOS / Linux
export MPC_TOKEN='制御マシンのトークンを貼り付け'
```

```powershell
# Windows PowerShell
$env:MPC_TOKEN = "制御マシンのトークンを貼り付け"
```

継続して使う場合は、`~/.multi-platform-connect/config.json` を編集し、`token` を制御マシンの値にします。Windows のパスは `%USERPROFILE%\.multi-platform-connect\config.json` です。

対象マシンで任意のコマンドを一度実行して設定ファイルを生成し、そのあと `token` を編集することもできます。

### 3. エージェントを起動する

MCP がそのデバイスへ接続できるよう、このプロセスを起動したままにしてください:

```bash
npx tsx src/cli.ts agent
```

または:

```bash
npm run agent
```

起動に成功すると、次のような出力が表示されます:

```text
device agent listening on 192.168.1.20:17890 (hostname)
token: ...
lan: http://192.168.1.20:17890
Keep this process running so the MCP server can reach this device.
```

よく使うオプション:

```bash
npx tsx src/cli.ts agent --port 17890 --name lab-mac
```

| フラグ / 環境変数 | 用途 |
| --- | --- |
| `--port` / `MPC_AGENT_PORT` | エージェントの HTTP ポート。既定値は `17890` |
| `--name` / `MPC_DEVICE_NAME` | 公開するデバイス名 |
| `--host` | 待ち受けアドレス。既定値は `0.0.0.0` |
| `MPC_TOKEN` | 共有トークンを上書き |

### 4. LAN のポートを開放する

制御マシンから対象マシンへ、次の通信ができることを確認してください:

- TCP `17890`: エージェントの HTTP API
- UDP `17891`: LAN 検出用ブロードキャスト
- mDNS（UDP `5353`）: デバイスの自動検出

システムのファイアウォールが Node.js を遮断している場合は、これらのポートへの受信を許可してください。

### 5. エージェントの準備完了を確認する

対象マシン上でヘルスチェックします:

```bash
curl http://127.0.0.1:17890/health
```

制御マシンで検出済みデバイスを一覧します:

```bash
npx tsx src/cli.ts devices
```

対象デバイスが表示され、`authorized` が `true` になっていれば準備完了です。デバイスはオンラインなのに `authorized` が `false` の場合は、双方のトークンが一致していません。

### 6. 検出できないときは手動で登録する

mDNS やブロードキャストが遮断されている場合は、制御マシンで対象アドレスを登録します:

```bash
npx tsx src/cli.ts peer add 192.168.1.20:17890
```

環境変数 `MPC_PEERS=192.168.1.20:17890,192.168.1.21:17890` を設定することもできます。

## 制御マシンで MCP を起動する

このリポジトリには `.cursor/mcp.json` が含まれています。Cursor でプロジェクトを開き、その MCP を有効にすると、エージェントがデバイス機能を呼び出せます。

手動で起動することもできます:

```bash
npx tsx src/cli.ts mcp
```

MCP は起動時にローカルエージェントを自動で動かします。そのマシンでエージェントがすでに動いている場合、ポートが使用中なら既存プロセスを再利用します。MCP にローカルエージェントを起動させたくない場合は、`MPC_NO_LOCAL_AGENT=1` を設定してください。

## エージェントが使える MCP ツール

| ツール | 用途 |
| --- | --- |
| `list_devices` | OS、アーキテクチャ、アドレス、オンライン状態、機能を含む LAN デバイス一覧 |
| `get_device` | 1 台のデバイス詳細を表示 |
| `select_device` | 以降の試験で使うデバイスを選択 |
| `get_selected_device` | 現在選択中のデバイスを表示 |
| `screenshot` | 対象デバイスの画面を取得して画像を返す |
| `run_command` | 対象デバイスでコマンドを実行し、コマンド引数、stdout、stderr、終了コード、所要時間を返す |

複数のデバイスがオンラインのときは、先に `list_devices`、続けて `select_device` を呼び出します。利用できるデバイスが 1 台だけのときは、スクリーンショットとコマンドはその 1 台に送られます。

## よく使うコマンド

```bash
npx tsx src/cli.ts mcp                      # MCP を起動
npx tsx src/cli.ts agent                    # デバイスエージェントを起動
npx tsx src/cli.ts devices                  # LAN デバイスを一覧
npx tsx src/cli.ts token                    # 共有トークンを表示
npx tsx src/cli.ts peer add <host:port>     # デバイスを手動登録
npm test                                    # テストを実行
npm run typecheck                           # 型チェック
```
