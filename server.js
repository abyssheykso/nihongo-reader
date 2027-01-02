import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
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

app.use(express.static(__dirname, { etag: true, maxAge: isProduction ? '1h' : 0 }));
app.get(/.*/, (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.listen(PORT, () => {
  console.log(`Nihongo Reader listening on port ${PORT}`);
  console.log(`AI: ${AI_API_KEY ? AI_MODEL : 'not configured'} | Password protection: ${APP_PASSWORD ? 'enabled' : 'disabled'}`);
});
