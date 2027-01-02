import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { Readability } from '@mozilla/readability';
import { JSDOM } from 'jsdom';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const AI_API_KEY = process.env.AI_API_KEY || '';
const AI_BASE_URL = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
const AI_MODEL = process.env.AI_MODEL || 'gpt-4o-mini';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

if (isProduction && (!APP_PASSWORD || !SESSION_SECRET || !AI_API_KEY)) {
  throw new Error('Production requires APP_PASSWORD, SESSION_SECRET and AI_API_KEY.');
}
if (isProduction && SESSION_SECRET.length < 32) {
  throw new Error('SESSION_SECRET must be at least 32 characters.');
}
if (AI_BASE_URL && !AI_BASE_URL.startsWith('https://')) {
  throw new Error('AI_BASE_URL must use HTTPS.');
}

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(express.json({ limit: '256kb' }));

const cookieName = 'nihongo_reader_session';
function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET || 'local-development-secret-change-me').update(value).digest('base64url');
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  const part = raw.split(';').map(x => x.trim()).find(x => x.startsWith(name + '='));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : '';
}
function hasSession(req) {
  if (!APP_PASSWORD) return !isProduction;
  const token = getCookie(req, cookieName);
  const dot = token.lastIndexOf('.');
  if (dot < 1) return false;
  const payload = token.slice(0, dot); const signature = token.slice(dot + 1);
  const [expires, nonce] = payload.split(':');
  if (!expires || !nonce || Number(expires) < Math.floor(Date.now() / 1000)) return false;
  return safeEqual(signature, sign(payload));
}
function requireSession(req, res, next) {
  if (!APP_PASSWORD || hasSession(req)) return next();
  return res.status(401).json({ error: { message: '请先验证阅读器访问密码。', code: 'AUTH_REQUIRED' } });
}

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false });
const aiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 40, standardHeaders: 'draft-7', legacyHeaders: false });

const importLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: 'draft-7', legacyHeaders: false });
const MAX_HTML_BYTES = 5 * 1024 * 1024;

function isPublicIp(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const p = address.split('.').map(Number);
    const [a,b] = p;
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0));
  }
  if (version === 6) {
    const x = address.toLowerCase();
    return (/^[23]/.test(x)) && !x.startsWith('2001:db8');
  }
  return false;
}
async function assertPublicUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('网址格式不正确。'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('只支持 HTTP / HTTPS 网页。');
  if (url.username || url.password) throw new Error('网址不能包含账号或密码。');
  if (url.port && !['80','443'].includes(url.port)) throw new Error('出于安全考虑，只允许标准网页端口。');
  if (url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname.endsWith('.local')) {
    throw new Error('不能解析本机或局域网地址。');
  }
  const literal = net.isIP(url.hostname);
  const addresses = literal ? [{ address:url.hostname }] : await dns.lookup(url.hostname, { all:true, verbatim:true });
  if (!addresses.length || addresses.some(x => !isPublicIp(x.address))) throw new Error('目标网址解析到非公网地址，已阻止访问。');
  return url;
}
async function fetchPublicHtml(rawUrl) {
  let current = rawUrl;
  for (let hop = 0; hop <= 4; hop++) {
    const url = await assertPublicUrl(current);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 18000);
    let response;
    try {
      response = await fetch(url, {
        redirect:'manual', signal:controller.signal,
        headers:{
          'User-Agent':'Mozilla/5.0 (compatible; NihongoReader/2.0; +https://github.com/abyssheykso/nihongo-reader)',
          'Accept':'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.5',
          'Accept-Language':'ja,en-US;q=0.8,en;q=0.6',
          'Referer': url.origin + '/'
        }
      });
    } finally { clearTimeout(timer); }
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location || hop === 4) throw new Error('网页重定向次数过多。');
      current = new URL(location, url).href;
      continue;
    }
    if (!response.ok) throw new Error('目标网站返回 HTTP ' + response.status + '。可能需要登录、地区网络或网站限制。');
    const type = response.headers.get('content-type') || '';
    if (!/text\/html|application\/xhtml\+xml|application\/json/i.test(type)) throw new Error('目标网址不是可解析的网页内容。');
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MAX_HTML_BYTES) throw new Error('网页超过 5 MB，暂不支持直接解析。');
    const reader = response.body?.getReader();
    if (!reader) throw new Error('网站没有返回可读取的正文。');
    const chunks = []; let size = 0;
    try {
      while (true) {
        const {done,value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_HTML_BYTES) { await reader.cancel(); throw new Error('网页内容超过 5 MB，已停止下载。'); }
        chunks.push(Buffer.from(value));
      }
    } finally { try { reader.releaseLock(); } catch {} }
    const buffer = Buffer.concat(chunks);
    // HTML pages often declare their encoding in a meta tag instead of the HTTP header.
    // Aozora Bunko and older Japanese sites may use Shift_JIS / EUC-JP.
    const headerCharset = (type.match(/charset\\s*=\\s*([^;]+)/i)?.[1] || '').replace(/["']/g,'').trim();
    const sniff = buffer.subarray(0, Math.min(buffer.length, 12000)).toString('latin1');
    const metaCharset = sniff.match(/<meta[^>]+charset\\s*=\\s*["']?([\\w.-]+)/i)?.[1] ||
      sniff.match(/<meta[^>]+content=["'][^"']*charset=([\\w.-]+)/i)?.[1] || '';
    const declaredCharset = headerCharset || metaCharset;
    const candidates = [...new Set([declaredCharset, 'utf-8', 'shift_jis', 'euc-jp', 'iso-2022-jp'].filter(Boolean))];
    const scoreText = value => {
      const replacements = (value.match(/\\uFFFD/g) || []).length;
      const controls = (value.match(/[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F]/g) || []).length;
      const japanese = (value.match(/[\\u3040-\\u30FF\\u3400-\\u9FFF]/g) || []).length;
      const mojibake = (value.match(/(?:縺|繧|ã.|Ã.|�)/g) || []).length;
      return japanese * 2 - replacements * 30 - controls * 20 - mojibake * 8;
    };
    let html = '', bestScore = -Infinity;
    for (const charset of candidates) {
      try {
        const decoded = new TextDecoder(charset, { fatal:false }).decode(buffer);
        const score = scoreText(decoded) + (charset === declaredCharset ? 1 : 0);
        if (score > bestScore) { html = decoded; bestScore = score; }
      } catch {}
    }
    if (!html) html = buffer.toString('utf8');
    return { html, url:url.href, contentType:type, charset:declaredCharset || 'auto' };
  }
  throw new Error('无法完成网页重定向。');
}
function pixivNovelText(content) {
  return String(content || '')
    .replace(/\\n/g, '\n')
    .replace(/\[chapter:([^\]]+)\]/g, '\n\n【$1】\n\n')
    .replace(/\[newpage\]/g, '\n\n')
    .replace(/\[jump:\d+\]/g, '\n')
    .replace(/\[\[rb:([^>\]]+)\s*>\s*([^\]]+)\]\]/g, '$1（$2）')
    .replace(/\[\[jumpuri:([^>\]]+)\s*>\s*[^\]]+\]\]/g, '$1')
    .replace(/\[(?:pixivimage|uploadedimage):[^\]]+\]/g, '')
    .replace(/\[\/?(?:b|i|em|strong)\]/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
function extractArticle(html, sourceUrl) {
  const dom = new JSDOM(html, { url:sourceUrl, contentType:'text/html' });
  try {
    const doc = dom.window.document;
    const title = doc.querySelector('meta[property="og:title"]')?.content ||
      doc.querySelector('meta[name="twitter:title"]')?.content || doc.title || new URL(sourceUrl).hostname;
    const pixivId = new URL(sourceUrl).hostname.endsWith('pixiv.net') &&
      new URL(sourceUrl).pathname.includes('/novel/') ? new URL(sourceUrl).searchParams.get('id') : null;
    if (pixivId) {
      const node = doc.querySelector('#novel_text, .novel本文, [class*="novel-text"]');
      if (node?.textContent?.trim()) return { title, text:node.textContent.trim(), sourceUrl, extractor:'pixiv-page' };
    }
    const parsed = new Readability(doc.cloneNode(true), { charThreshold:80, keepClasses:false }).parse();
    let text = '';
    if (parsed?.content) {
      const articleDom = new JSDOM(parsed.content);
      const articleDoc = articleDom.window.document;
      articleDoc.querySelectorAll('br').forEach(node => node.replaceWith('\n'));
      articleDoc.querySelectorAll('p,div,li,h1,h2,h3,blockquote,pre').forEach(node => node.append('\n\n'));
      text = articleDoc.body.textContent || '';
      articleDom.window.close();
    }
    text = text.replace(/\u00a0/g,' ').replace(/[ \t]+/g,' ').replace(/\n[ \t]+/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
    const finalTitle = parsed?.title || title;
    if (text.length < 80) {
      const main = doc.querySelector('main, article, [role="main"]') || doc.body;
      text = (main?.textContent || '').replace(/\u00a0/g,' ').replace(/[ \t]+/g,' ').replace(/\n\s*\n+/g,'\n\n').trim();
    }
    return { title:finalTitle, text, sourceUrl, extractor:parsed ? 'readability' : 'fallback' };
  } finally { dom.window.close(); }
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, configured: Boolean(AI_API_KEY), model: AI_MODEL, authRequired: Boolean(APP_PASSWORD) });
});

app.get('/api/session', requireSession, (_req, res) => {
  res.json({ ok: true, authenticated: true, authRequired: Boolean(APP_PASSWORD) });
});

app.post('/api/login', loginLimiter, (req, res) => {
  if (!APP_PASSWORD) return res.json({ ok: true, authRequired: false });
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!safeEqual(password, APP_PASSWORD)) return res.status(401).json({ error: { message: '访问密码不正确。' } });
  const expires = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const payload = expires + ':' + crypto.randomBytes(16).toString('hex');
  const token = payload + '.' + sign(payload);
  res.cookie(cookieName, token, { httpOnly: true, secure: isProduction, sameSite: 'lax', path: '/', maxAge: SESSION_TTL_SECONDS * 1000 });
  res.json({ ok: true, expiresAt: expires });
});

app.post('/api/logout', (_req, res) => {
  res.clearCookie(cookieName, { httpOnly: true, secure: isProduction, sameSite: 'lax', path: '/' });
  res.json({ ok: true });
});


app.post('/api/import/url', importLimiter, requireSession, async (req, res) => {
  const input = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
  if (!input || input.length > 2048) return res.status(400).json({ error:{ message:'请输入有效网址（最多 2048 字符）。' } });
  try {
    const initial = await assertPublicUrl(input);
    const pixivHost = initial.hostname === 'pixiv.net' || initial.hostname.endsWith('.pixiv.net');
    let result;
    if (pixivHost && /\/novel\/series\/(\d+)/i.test(initial.pathname)) {
      const seriesId = initial.pathname.match(/\/novel\/series\/(\d+)/i)?.[1];
      const apiHeaders = { 'Accept':'application/json, text/plain, */*', 'X-Requested-With':'XMLHttpRequest', 'Referer':initial.href };
      const getPixivJson = async (apiUrl) => {
        const response = await fetchPublicHtml(apiUrl);
        let payload;
        try { payload = JSON.parse(response.html); } catch { throw new Error('Pixiv 系列接口返回的不是有效 JSON。'); }
        if (!payload || payload.error || !payload.body) throw new Error(payload?.message || 'Pixiv 系列接口未返回 body。');
        return payload.body;
      };
      // Pixiv returns series metadata and chapter items from two distinct endpoints.
      const [seriesBody, contentBody] = await Promise.all([
        getPixivJson('https://www.pixiv.net/ajax/novel/series/' + seriesId + '?lang=ja'),
        getPixivJson('https://www.pixiv.net/ajax/novel/series_content/' + seriesId + '?limit=30&last_order=0&order_by=asc&lang=ja')
      ]);
      const rawItems = contentBody?.page?.seriesContents ||
        contentBody?.thumbnails?.novel || contentBody?.seriesContents ||
        contentBody?.novels || contentBody?.contents || [];
      const items = Array.isArray(rawItems) ? rawItems : Object.values(rawItems || {});
      const chapters = items.map((item, index) => {
        const id = String(item.id || item.novelId || item.contentId || item.workId || '');
        if (!/^\d+$/.test(id)) return null;
        return {
          id,
          title: String(item.title || item.name || ('第 ' + (index + 1) + ' 章')).slice(0,160),
          order: Number(item.order || item.contentOrder || index + 1),
          url: 'https://www.pixiv.net/novel/show.php?id=' + id
        };
      }).filter(Boolean);
      if (!chapters.length) {
        const titlesBody = await getPixivJson('https://www.pixiv.net/ajax/novel/series/' + seriesId + '/content_titles?lang=ja');
        const titleItems = Array.isArray(titlesBody) ? titlesBody : Object.values(titlesBody || {});
        for (const [index,item] of titleItems.entries()) {
          const id=String(item.id || item.novelId || '');
          if (/^\\d+$/.test(id)) chapters.push({id,title:String(item.title || ('第 '+(index+1)+' 章')).slice(0,160),order:Number(item.order || index+1),url:'https://www.pixiv.net/novel/show.php?id='+id});
        }
      }
      if (!chapters.length) throw new Error('已读取 Pixiv 系列接口，但返回内容中没有可识别的章节。请确认该系列对当前访问权限开放；若仍失败，需要检查 Pixiv 实际接口响应。');
      const total = Number(seriesBody.displaySeriesContentCount || seriesBody.publishedContentCount || seriesBody.contentCount || contentBody.total || chapters.length);
      result = {
        kind:'pixiv-series',
        title:String(seriesBody.title || seriesBody.seriesTitle || 'Pixiv 小说系列').slice(0,160),
        author:String(seriesBody.userName || seriesBody.user?.name || '').slice(0,100),
        seriesId,
        sourceUrl:initial.href,
        chapters:chapters.slice(0,100),
        total
      };
      return res.json({ ok:true, ...result });
    } else if (pixivHost) {
      const id = initial.searchParams.get('id') || initial.pathname.match(/\/novel\/(?:show\.php|[a-z]+)\/(\d+)/i)?.[1];
      if (!id || !/^\d+$/.test(id)) throw new Error('无法从 Pixiv 小说网址中识别作品 ID。');
      let apiError = '';
      try {
        const apiUrl = 'https://www.pixiv.net/ajax/novel/' + id + '?lang=ja';
        const apiResponse = await fetchPublicHtml(apiUrl);
        let data;
        try { data = JSON.parse(apiResponse.html); } catch { data = null; }
        const body = data?.body;
        if (data && !data.error && body?.content) {
          const text = pixivNovelText(body.content);
          if (text.length >= 20) result = { title:body.title || 'Pixiv 小说 ' + id, text, sourceUrl:initial.href, author:body.userName || '', extractor:'pixiv' };
        }
      } catch (error) { apiError = error.message; }
      if (!result) {
        const page = await fetchPublicHtml(initial.href);
        result = extractArticle(page.html, page.url);
        result.sourceUrl = initial.href;
        if (result.text.length < 80) throw new Error('Pixiv 没有向服务器提供可公开读取的正文。作品可能需要登录、具有浏览限制，或被 Pixiv 拦截。' + (apiError ? '（接口提示：' + apiError + '）' : '') + ' 请使用页面复制/文本导入；暂不支持绕过账号权限。');
      }
    } else {
      const page = await fetchPublicHtml(initial.href);
      result = extractArticle(page.html, page.url);
    }
    if (!result.text || result.text.length < 20) throw new Error('没有提取到足够的正文。该网页可能是动态页面、登录页或非文章页面。');
    if (result.text.length > 500000) result.text = result.text.slice(0,500000);
    res.json({ ok:true, ...result, length:result.text.length });
  } catch (error) {
    const message = error.name === 'AbortError' ? '目标网站响应超时，请稍后重试。' : error.message;
    res.status(422).json({ error:{ message } });
  }
});

app.post('/api/chat/completions', aiLimiter, requireSession, async (req, res) => {
  if (!AI_API_KEY) return res.status(503).json({ error: { message: '服务器尚未配置 AI_API_KEY。' } });
  const messages = req.body?.messages;
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 24) {
    return res.status(400).json({ error: { message: 'messages 必须是 1–24 条消息的数组。' } });
  }
  let totalChars = 0;
  for (const item of messages) {
    if (!item || !['system', 'user', 'assistant'].includes(item.role) || typeof item.content !== 'string') {
      return res.status(400).json({ error: { message: '消息格式无效。' } });
    }
    totalChars += item.content.length;
  }
  if (totalChars > 30000) return res.status(413).json({ error: { message: '请求文本过长（最多 30,000 字符）。' } });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);
  try {
    const upstream = await fetch(AI_BASE_URL + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + AI_API_KEY },
      body: JSON.stringify({
        model: AI_MODEL,
        messages,
        temperature: Number.isFinite(req.body.temperature) ? Math.min(1.5, Math.max(0, req.body.temperature)) : 0.4
      }),
      signal: controller.signal
    });
    const body = await upstream.text();
    res.status(upstream.status).type(upstream.headers.get('content-type') || 'application/json').send(body);
  } catch (error) {
    const status = error.name === 'AbortError' ? 504 : 502;
    res.status(status).json({ error: { message: status === 504 ? 'AI 服务响应超时，请稍后重试。' : '无法连接 AI 服务，请检查服务器网络和 Base URL。' } });
  } finally {
    clearTimeout(timeout);
  }
});

// HTML must revalidate on every visit so a deployment never leaves users on a stale UI.
app.use(express.static(__dirname, {
  etag: true,
  maxAge: isProduction ? '1h' : 0,
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  }
}));
app.get('/api/version', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok:true, service:'nihongo-reader-v2-preview', commit:process.env.RENDER_GIT_COMMIT || 'unknown', node:process.version });
});
app.get(/.*/, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Nihongo Reader listening on port ${PORT}`);
  console.log(`AI: ${AI_API_KEY ? AI_MODEL : 'not configured'} | Password protection: ${APP_PASSWORD ? 'enabled' : 'disabled'}`);
});
