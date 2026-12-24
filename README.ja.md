# multi-platform-connect

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

## エージェント向けワンライナーインストール

次の一文を Cursor などのエージェントに貼り付けてください:

```text
LAN 上のクロスプラットフォーム試験用に https://github.com/HanochZhu/multi-platform-connect から multi-platform-connect をインストールしてください。Node.js 20 以降があることを確認し、リポジトリをクローンして npm install を実行し、そのリポジトリで `npx tsx src/cli.ts mcp` を動かすよう MCP を設定し、ローカルピアを起動してください。共有トークンを渡した場合は `~/.multi-platform-connect/config.json` または `MPC_TOKEN` に書き込み、渡していない場合は生成したトークンを私に返してください。完了後、インストール先、トークン、LAN アドレス、ポート 17890、および list_devices、screenshot、run_command、コンピュータ操作ツールの使い方を報告してください。macOS では、ターミナルまたは Node に画面収録とアクセシビリティ権限を付与するよう私に伝えてください。
```

LAN 上でクロスプラットフォーム試験を行うための MCP ツールです。すべてのマシンは対等なピアであり、ほかのデバイスを制御することも、ほかのデバイスから制御されることもできます。各ピアはスクリーンショット取得、コマンド実行、コンピュータ操作を受け付けます。どのマシンでも MCP サーバーを起動でき、Cursor などの環境にあるエージェントがピアの検出、対象選択、操作を行えます。

## 構成

```
Cursor / Agent                         Cursor / Agent
      │ stdio                                │ stdio
      ▼                                      ▼
 ピア A（MCP + LAN ノード）  ◄──── LAN ────►  ピア B（MCP + LAN ノード）
      │                                      │
      └──────── mDNS + UDP ブロードキャスト ─┘
```

- すべてのマシンが同じピアプロセスを動かします。専用の制御マシンはありません。
- ピアは外部からの制御を受け付け、ほかのピアを検出して操作することもできます。
- MCP はどのマシンでも起動できます。MCP を起動すると、ローカルピアも同時に立ち上がります。
- ピアは既定で TCP `17890` を待ち受けます。検出用ブロードキャストは UDP `17891` を使います。

## 動作要件

- Node.js 20 以降
- すべてのデバイスが同一 LAN にあり、互いのピアポートへ到達できること
- スクリーンショットの依存関係:
  - macOS: 標準の `screencapture`。ターミナルまたは Node に「画面収録」権限を付与してください
  - Linux: `grim`、`gnome-screenshot`、`scrot`、ImageMagick の `import` のいずれかをインストール
  - Windows: 標準の PowerShell
- コンピュータ操作の依存関係:
  - macOS: ターミナルまたは Node に「アクセシビリティ」権限を付与してください
  - Linux: `xdotool` をインストール
  - Windows: 標準の PowerShell

## ピアのインストール

LAN に参加する各マシンで、次の手順を実行します。インストールと起動の流れはすべてのマシンで同じです。

### 1. リポジトリを取得して依存関係を入れる

この README 先頭の[エージェント向けワンライナーインストール](#エージェント向けワンライナーインストール)をエージェントに貼り付けてください。

### 2. 共有トークンを合わせる

ピア同士は同じトークンで認証します。初回実行時、各マシンは `~/.multi-platform-connect/config.json` に独自のトークンを書き込むため、すべてのマシンで同じトークンを使う必要があります。

すでに共有トークンを持っているマシンで表示します:

```bash
npx tsx src/cli.ts token
```

ほかのマシンでは、次のいずれかの方法で同じトークンを設定します。

現在のターミナルだけで有効にする場合:

```bash
# macOS / Linux
export MPC_TOKEN='共有トークンを貼り付け'
```

```powershell
# Windows PowerShell
$env:MPC_TOKEN = "共有トークンを貼り付け"
```

継続して使う場合は、`~/.multi-platform-connect/config.json` を編集し、`token` を共有値にします。Windows のパスは `%USERPROFILE%\.multi-platform-connect\config.json` です。

任意のコマンドを一度実行して設定ファイルを生成し、そのあと `token` を編集することもできます。

### 3. ピアを起動する

ほかのピアがこのデバイスへ接続でき、このデバイスからもほかを制御できるよう、このプロセスを起動したままにしてください:

```bash
npx tsx src/cli.ts agent
```

または:

```bash
npm run agent
```

起動に成功すると、次のような出力が表示されます:

```text
peer listening on 192.168.1.20:17890 (hostname); can control others and be controlled
token: ...
lan: http://192.168.1.20:17890
This peer can control other devices and can be controlled by them.
Keep this process running so other peers can reach this device.
```

よく使うオプション:

```bash
npx tsx src/cli.ts agent --port 17890 --name lab-mac
```

| フラグ / 環境変数 | 用途 |
| --- | --- |
| `--port` / `MPC_AGENT_PORT` | ピアの HTTP ポート。既定値は `17890` |
| `--name` / `MPC_DEVICE_NAME` | 公開するデバイス名 |
| `--host` | 待ち受けアドレス。既定値は `0.0.0.0` |
| `MPC_TOKEN` | 共有トークンを上書き |

### 4. LAN のポートを開放する

各ピアからほかのピアへ、次の通信ができることを確認してください:

- TCP `17890`: ピアの HTTP API
- UDP `17891`: LAN 検出用ブロードキャスト
- mDNS（UDP `5353`）: デバイスの自動検出

システムのファイアウォールが Node.js を遮断している場合は、これらのポートへの受信を許可してください。

### 5. ピアの準備完了を確認する

ローカルマシンでヘルスチェックします:

```bash
curl http://127.0.0.1:17890/health
```

どのマシンからでも検出済みピアを一覧できます:

```bash
npx tsx src/cli.ts devices
```

ほかのデバイスが表示され、`authorized` が `true` になっていれば準備完了です。デバイスはオンラインなのに `authorized` が `false` の場合は、双方のトークンが一致していません。

どのマシンからでも、ほかのピアを操作できます:

```bash
npx tsx src/cli.ts screenshot --device <device-id> --out remote.png
npx tsx src/cli.ts exec --device <device-id> -- uname -a
```

### 6. 検出できないときは手動で登録する

mDNS やブロードキャストが遮断されている場合は、このマシンで相手のアドレスを登録します:

```bash
npx tsx src/cli.ts peer add 192.168.1.20:17890
```

環境変数 `MPC_PEERS=192.168.1.20:17890,192.168.1.21:17890` を設定することもできます。

## どのマシンでも MCP を起動できる

このリポジトリには `.cursor/mcp.json` が含まれています。どのマシンでも Cursor でプロジェクトを開き、その MCP を有効にすると、エージェントがデバイス機能を呼び出せます。

手動で起動することもできます:

```bash
npx tsx src/cli.ts mcp
```

MCP は起動時にローカルピアを自動で動かします。そのマシンでピアがすでに動いている場合、ポートが使用中なら既存プロセスを再利用します。MCP にローカルピアを起動させたくない場合は、`MPC_NO_LOCAL_AGENT=1` を設定してください。

## エージェントが使える MCP ツール

| ツール | 用途 |
| --- | --- |
| `list_devices` | OS、アーキテクチャ、アドレス、オンライン状態、機能を含む LAN ピア一覧 |
| `get_device` | 1 台のピア詳細を表示 |
| `select_device` | 以降の試験で使うピアを選択 |
| `get_selected_device` | 現在選択中のピアを表示 |
| `screenshot` | 対象ピアの画面を取得して画像を返す |
| `run_command` | 対象ピアでコマンドを実行し、コマンド引数、stdout、stderr、終了コード、所要時間を返す |
| `computer_observe` | リモート画面を取得し、表示サイズとカーソル位置を返す |
| `computer_move` | 対象ピアのマウスを移動 |
| `computer_click` | 対象ピアでクリック |
| `computer_drag` | 対象ピアでドラッグ |
| `computer_scroll` | 対象ピアでスクロール |
| `computer_type` | 対象ピアで文字を入力 |
| `computer_key` | 対象ピアでキーまたはショートカットを入力 |

複数のピアがオンラインのときは、先に `list_devices`、続けて `select_device` を呼び出します。利用できるピアが 1 台だけのときは、スクリーンショット、コマンド、コンピュータ操作はその 1 台に送られます。

## よく使うコマンド

```bash
npx tsx src/cli.ts mcp                      # このピアで MCP を起動
npx tsx src/cli.ts agent                    # 対等な LAN ピアを起動
npx tsx src/cli.ts devices                  # LAN ピアを一覧
npx tsx src/cli.ts screenshot --device <id> # ピアの画面を取得
npx tsx src/cli.ts exec --device <id> -- uname -a
npx tsx src/cli.ts token                    # 共有トークンを表示
npx tsx src/cli.ts peer add <host:port>     # ピアを手動登録
npm test                                    # テストを実行
npm run typecheck                           # 型チェック
```
