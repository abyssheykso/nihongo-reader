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

## Webpage import

The reader can extract article text from publicly accessible HTML pages through `POST /api/import/url`. It uses Mozilla Readability with a server-side DOM parser, limits response size and duration, follows only a small number of redirects, rejects non-public IP targets, and applies per-session authentication and rate limiting.

Pixiv novel links receive a dedicated extraction attempt via the public novel AJAX response, including basic conversion of Pixiv chapter/page/ruby/link/image tags into readable text. Pixiv works that require an authenticated account, age/region access, or other permissions may not be retrievable by the server. This feature does not bypass login, paywalls, or access restrictions. For those works, use the existing paste/file import route.

Some modern sites render the article only in client-side JavaScript or block automated requests; those sites may not be extractable by the generic reader parser.

## Local novel bookshelf

The reader includes a browser-local bookshelf. After loading an article or chapter, choose **＋加入书架** to create a book or append the current text as a chapter to an existing book. Open **小说书架** in the sidebar to browse and reopen saved chapters. Chapter text is stored in IndexedDB and bookshelf metadata in localStorage; reading progress continues to use the reader's existing progress store.

The bookshelf is local to the current browser/device in this release. It is not cloud-synced. Removing a book deletes its saved bookshelf chapter copies but does not remove the separate recent-reading entries or vocabulary list.

## Latest preview fixes

- The bookshelf chapter opener now attempts a recovery from the matching Recent Reading IndexedDB entry if its dedicated bookshelf chapter key is missing, then repairs the bookshelf copy when possible.
- Webpage import is intentionally protected by the same `APP_PASSWORD` session as AI requests. When the server returns `AUTH_REQUIRED`, the UI now explains that requirement and provides a direct route to Settings for login plus a retry action. This preserves the private preview's access control rather than exposing the server-side fetch endpoint publicly.

## Pixiv novel series import (preview)

The URL importer recognizes Pixiv series URLs in the form `https://www.pixiv.net/novel/series/{seriesId}`. It requests the series catalogue from Pixiv's public AJAX endpoint and presents the returned chapter list. Individual chapters can be imported into a new or existing local bookshelf; a batch action imports all chapters currently returned by the catalogue request. The initial implementation requests up to 30 entries per series page and does not yet paginate through longer series. Pixiv login, access restrictions, anti-bot responses, and API changes can prevent catalogue or chapter retrieval. The importer does not bypass account or content permissions.
