// 對外入口：認網址、檢查資料、交給 Pawtopia 處理，再包成遊戲認得的 { code, message, data }。
import { BODY_LIMIT, Refusal, notSignedIn, parseBody, readCredentials, readLimit, readSavePayload, readScore } from './rules.js';
export { Pawtopia } from './pawtopia.js';

const BASE = '/api/v1';
const CORS = { 'Access-Control-Allow-Origin': '*' };
const PREFLIGHT = {
  ...CORS,
  'Access-Control-Allow-Methods': 'GET, POST, DELETE',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};

const routes = {
  'POST /auth/register': ({ ask, body, ip }) => ask('register', readCredentials(body), ip),
  'POST /auth/login': ({ ask, body, ip }) => ask('login', readCredentials(body), ip),
  'POST /auth/refresh': ({ ask, body }) => ask('refresh', body.refresh_token),
  'POST /auth/logout': ({ ask, body }) => ask('logout', body.refresh_token),
  'GET /auth/me': ({ ask, token }) => ask('me', token),
  'GET /saves': ({ ask, token }) => ask('readSave', token),
  'POST /saves': ({ ask, token, body }) => ask('writeSave', token, readSavePayload(body)),
  'DELETE /saves': ({ ask, token }) => ask('deleteSave', token),
  'GET /leaderboard': ({ ask, token, query }) => ask('leaderboard', token, readLimit(query.get('limit'))),
  'POST /leaderboard': ({ ask, token, body }) => ask('submitScore', token, readScore(body)),
  // 遊戲會送這兩種通知，但沒有人用到內容，收下就好，不佔免費額度。
  'POST /leaderboard/run': ({ token }) => (requireToken(token), { started_at: new Date().toISOString() }),
  'POST /events': ({ token }) => (requireToken(token), null),
};

function requireToken(token) {
  if (!token) throw notSignedIn();
}

const reply = (status, code, message, data) =>
  Response.json({ code, message, data }, { status, headers: { ...CORS, 'Cache-Control': 'no-store' } });

// 所有玩家的資料放在同一個 Durable Object，排行榜才能一次排好。
function askPawtopia(env) {
  const pawtopia = env.PAWTOPIA.get(env.PAWTOPIA.idFromName('main'), { locationHint: 'apac' });
  return async (action, ...input) => {
    const { data, refusal } = await pawtopia.handle(action, input);
    if (refusal) throw new Refusal(...refusal);
    return data;
  };
}

// IPv6 一戶會拿到一整段，只看前四節才擋得住。
function network(request) {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  return ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip;
}

async function readBody(request) {
  if (Number(request.headers.get('Content-Length')) > BODY_LIMIT) throw new Refusal(413, 4130, '資料太大了');
  return parseBody(await request.text());
}

async function answer(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.startsWith(BASE + '/') ? url.pathname.slice(BASE.length) : '';
  const route = routes[`${request.method} ${path}`];
  if (!route) throw new Refusal(404, 4040, '沒有這個網址');
  return route({
    ask: askPawtopia(env),
    body: request.method === 'POST' ? await readBody(request) : {},
    token: (request.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, ''),
    query: url.searchParams,
    ip: network(request),
  });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: PREFLIGHT });
    try {
      return reply(200, 0, 'ok', await answer(request, env));
    } catch (err) {
      if (err instanceof Refusal) return reply(err.status, err.code, err.message, err.data);
      // 免費額度用完時 Durable Object 會整個開不起來，也走這裡。
      console.error(request.method, new URL(request.url).pathname, err);
      return reply(503, 5000, '伺服器暫時連不上，請稍後再試', null);
    }
  },
};
