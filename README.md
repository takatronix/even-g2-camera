# Even G2 Camera Stream + VLM

Even G2 ARグラスにiPhoneのカメラ映像をリアルタイムストリーミングし、GPT-4oによる画像認識（VLM）で映っているものを自動で説明するアプリです。

## 構成

```
iPhone (カメラ) → Server (中継+VLM) → Even G2 グラス (映像+テキスト表示)
                                     → Web UI (プレビュー+操作)
```

### アーキテクチャ

| コンポーネント | 説明 |
|---|---|
| `server/` | Express + WebSocket中継サーバー。画像処理（グレースケール、ディザリング）とOpenAI VLM連携 |
| `apps/camera_stream/` | Even G2グラス向けWebアプリ（Vite + TypeScript）。プレビュー表示とVLM操作UI |
| `server/public/camera.html` | iPhoneで開くカメラキャプチャページ |

## 機能

- iPhoneカメラ映像をEven G2グラスにリアルタイム表示（200x100 グレースケール）
- GPT-4o VLMによる画像説明（自動連続分析 / 単発分析）
- グラスに映像とVLMテキストを同時表示
- 明るさ調整、Floyd-Steinbergディザリング
- APIキー・サーバーURLのlocalStorage保存

## セットアップ

### 1. サーバー

```bash
cd server
npm install

# SSL証明書を生成（iPhoneカメラアクセスにHTTPSが必要）
openssl req -x509 -newkey rsa:2048 -keyout key.pem -out cert.pem -days 365 -nodes

# 起動
node index.js
```

サーバーが起動します：
- HTTP: `http://0.0.0.0:3030`
- HTTPS: `https://0.0.0.0:3031`

### 2. iPhoneカメラ

iPhoneのSafariで以下を開きます：

```
https://<MacのIPアドレス>:3031/camera.html
```

カメラを選択して「Start」を押すとストリーミング開始。

### 3. グラスアプリ（Web UI）

```bash
cd apps/camera_stream
npm install
npx vite --host 0.0.0.0 --port 5175
```

ブラウザで `http://localhost:5175` を開き：

1. **Connect glasses** — Even G2グラスに接続
2. **Relay Server** — WebSocketサーバーに接続（`ws://<IP>:3030`）
3. **OpenAI API Key** — APIキーを入力（localStorageに保存）
4. **自動分析 開始** — VLMの連続分析を開始

## VLM（Vision Language Model）

### 動作モード

| モード | 説明 |
|---|---|
| **自動分析** | 連続でVLM分析。完了→即次のフレームを分析（約2〜5秒間隔） |
| **1回だけ** | 現在のフレームを1回だけ分析 |

### グラス表示

グラスには以下が同時表示されます：

```
┌──────────────────────────┐
│    [カメラ映像 200x100]   │  ← リアルタイム更新
│                          │
│  VLMの説明テキスト        │  ← 分析完了時に更新
│                          │
└──────────────────────────┘
```

### プロンプトのカスタマイズ

UIのプロンプト欄を変更することで、VLMへの指示を自由に変更できます。

例：
- `この画像に何が写っていますか？日本語で簡潔に説明してください。`（デフォルト）
- `目の前にある食べ物の名前とカロリーを教えて`
- `Describe what you see in English`
- `この商品の値段を読み取って`

## 環境変数（オプション）

```bash
PORT=3030          # HTTPポート
HTTPS_PORT=3031    # HTTPSポート
OPENAI_API_KEY=sk-xxx  # UIからも設定可能
```

## 必要環境

- Node.js 18+
- Even G2 ARグラス + Even App Bridge
- iPhone（カメラ用、HTTPS必須）
- OpenAI APIキー（GPT-4o）

## ライセンス

MIT
