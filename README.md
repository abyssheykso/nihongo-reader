# Nihongo Reader 2.0

A Japanese reading assistant served by a small Node.js backend. The original reader remains a single-page app and retains its offline JMdict/Chinese gloss lookup, Kanjium pitch data, tokenization, ruby, speech synthesis, OCR, X/Twitter import, vocabulary review, and reading preferences.

## Run locally

- Node.js 20+
- `npm install`
- Copy `.env.example` to `.env` and fill in the values.
- `npm start`
- Open `http://localhost:3000`

Never commit `.env`. The AI key is read only by the server from `AI_API_KEY`; it is not sent to the browser or saved in localStorage.

## Deploy to Render

Create a **Web Service** from this repository and use:

- Build command: `npm install`
- Start command: `npm start`
- Runtime: Node
- Node version: 20 or newer

Set these environment variables in Render:

- `APP_PASSWORD`: a private access password for the AI proxy
- `SESSION_SECRET`: a random secret of at least 32 characters
- `AI_API_KEY`: provider API key
- `AI_BASE_URL`: OpenAI-compatible API base URL, e.g. `https://api.siliconflow.cn/v1`
- `AI_MODEL`: provider model ID
- `NODE_ENV`: `production`

The browser calls the same-origin `/api/chat/completions` endpoint. The backend enforces password sessions, per-IP rate limits, request size limits, message validation, HTTPS upstream URLs, and a 60-second upstream timeout.

## Data and privacy

Reading preferences, vocabulary, caches, and reading progress are currently stored locally in the browser. They are not uploaded to the server. The access password is exchanged for an HttpOnly, SameSite=Lax cookie; the API key remains server-side.

## Important

The dictionary database and source data under `dict/` are retained. Check upstream dictionary/data licenses before redistributing this repository or its dictionary files.
