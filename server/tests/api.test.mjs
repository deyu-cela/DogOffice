// 在本機的 Workers 模擬器裡跑真的伺服器程式，照遊戲的用法把每個網址打過一遍。
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// 測試版多了：讓登入提早過期、把每日存檔上限調小、塞假成績、數這段時間讀寫幾筆。
const testWorker = `
  export { default } from './src/worker.js';
  import { Pawtopia as Real } from './src/pawtopia.js';
  export class Pawtopia extends Real {
    constructor(ctx, env) {
      super(ctx, env);
      const { sql } = this;
      this.cursors = [];
      this.sql = { exec: (...args) => { const cursor = sql.exec(...args); this.cursors.push(cursor); return cursor; } };
    }
    age(ms) { this.sql.exec('UPDATE sessions SET expires = expires - ?', ms); }
    addScores(count) { for (let i = 1; i <= count; i++) this.sql.exec('INSERT INTO scores VALUES (?, ?, ?, ?, ?, ?)', 1000 + i, '測試公司', 100 + i, i, 1, i); }
    allowSaves(count) { this.savesADay = count; }
    rows(kind) { const rows = this.cursors.reduce((sum, cursor) => sum + cursor[kind], 0); this.cursors = []; return rows; }
    dump(table) { return this.sql.exec('SELECT * FROM ' + table).toArray(); }
  }
`;

const bundle = await build({
  stdin: { contents: testWorker, resolveDir: fileURLToPath(new URL('../', import.meta.url)) },
  write: false, bundle: true, format: 'esm', external: ['cloudflare:workers'],
});
const HOUR = 3_600_000;
const password = 'long-enough';
const game = (day = 1, more = {}) => ({ day, money: 500, staff: [], companyName: '旺財事務所', ...more });
const score = (more = {}) => ({ days: 60, money: 52_000, staff_count: 9, company_name: '旺財事務所', ...more });

async function server(t, folder) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-06-01',
    durableObjects: { PAWTOPIA: { className: 'Pawtopia', useSQLite: true } },
    ...(folder && { resourcePersistencePath: folder }),
  }));
  t.after(() => mf.dispose());
  const origin = await mf.ready;
  let players = 0;

  // 每次換一個網路位址，才不會互相吃掉「一分鐘十次」的限制。
  async function call(method, path, { body, token, ip = `10.0.0.${++players}`, raw } = {}) {
    const response = await fetch(new URL('/api/v1' + path, origin), {
      method, body: raw ?? (body && JSON.stringify(body)),
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...(token && { Authorization: `Bearer ${token}` }) },
    });
    return { status: response.status, headers: response.headers, ...await response.json() };
  }
  async function join(account) {
    assert.equal((await call('POST', '/auth/register', { body: { account, password } })).status, 200);
    const { data } = await call('POST', '/auth/login', { body: { account, password } });
    return { ...data, token: data.access_token };
  }
  const namespace = await mf.getDurableObjectNamespace('PAWTOPIA');
  return { mf, origin, call, join, store: namespace.get(namespace.idFromName('main')) };
}

test('註冊、登入、看自己是誰', async t => {
  const { call, store } = await server(t);
  const made = await call('POST', '/auth/register', { body: { account: ' Inu@Example.com ', password } });
  assert.deepEqual([made.status, made.code, made.data], [200, 0, { user_id: 1, account: 'inu@example.com' }]);

  const again = await call('POST', '/auth/register', { body: { account: 'inu@example.com', password } });
  assert.deepEqual([again.status, again.message], [409, '這個帳號已經被註冊過了']);

  const { data: tokens } = await call('POST', '/auth/login', { body: { account: 'inu@example.com', password } });
  assert.ok(Date.parse(tokens.access_expires_at) - Date.now() > 23 * HOUR);
  assert.ok(Date.parse(tokens.refresh_expires_at) - Date.now() > 29 * 24 * HOUR);
  const me = await call('GET', '/auth/me', { token: tokens.access_token });
  assert.deepEqual(me.data, { user_id: 1, account: 'inu@example.com' });

  for (const wrong of [{ account: 'inu@example.com', password: 'not-this-one' }, { account: 'nobody_here', password }]) {
    const refused = await call('POST', '/auth/login', { body: wrong });
    assert.deepEqual([refused.status, refused.message, refused.data], [401, '帳號或密碼錯誤', null]);
  }

  const kept = JSON.stringify(await Promise.all([store.dump('users'), store.dump('sessions')]),
    (_, value) => (value instanceof ArrayBuffer ? Buffer.from(value).toString('latin1') : value));
  for (const secret of [password, tokens.access_token, tokens.refresh_token]) assert.ok(!kept.includes(secret), '資料庫裡不能有原文');
});

test('兩個人同時搶同一個帳號，只有一個註冊成功', async t => {
  const { call } = await server(t);
  const results = await Promise.all(Array.from({ length: 4 }, () => call('POST', '/auth/register', { body: { account: 'same_name', password } })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409, 409, 409]);
});

test('格式不對的帳號和密碼會被擋下', async t => {
  const { call } = await server(t);
  for (const body of [{ account: 'ab', password }, { account: '有中文', password }, { account: 'a@b', password }, { account: 5, password },
    { account: 'okay_name', password: 'short' }, { account: 'okay_name', password: 'x'.repeat(73) }, { account: 'okay_name' }, {}]) {
    const refused = await call('POST', '/auth/register', { body });
    assert.deepEqual([refused.status, refused.code], [400, 4000], JSON.stringify(body));
  }
  for (const raw of ['{', '[]', 'null', '"text"']) assert.equal((await call('POST', '/auth/register', { raw })).status, 400);
});

test('登入可以延長、登出、過期', async t => {
  const { call, join, store } = await server(t);
  const renew = refresh_token => call('POST', '/auth/refresh', { body: { refresh_token } });
  const alive = async token => (await call('GET', '/auth/me', { token })).status === 200;

  const player = await join('player_one');
  await store.age(29 * 24 * HOUR);
  // 兩個分頁同時換，或是上次換的回應沒收到又再換一次，都不能被登出。
  for (const renewed of await Promise.all([renew(player.refresh_token), renew(player.refresh_token)])) {
    assert.equal(renewed.status, 200);
    assert.ok(await alive(renewed.data.access_token));
    assert.ok(Date.parse(renewed.data.refresh_expires_at) - Date.now() > 29 * 24 * HOUR);
  }
  await store.age(29 * 24 * HOUR);
  assert.ok(await alive(player.token), '換過之後又能用三十天');
  for (const junk of ['', 'nope', 'a.b.c', null, 7, undefined]) assert.equal((await renew(junk)).status, 401);

  const [phone, laptop] = [await join('player_two'), (await call('POST', '/auth/login', { body: { account: 'player_two', password } })).data];
  for (let i = 0; i < 2; i++) assert.equal((await call('POST', '/auth/logout', { body: { refresh_token: phone.refresh_token } })).status, 200);
  assert.deepEqual([await alive(phone.token), await alive(laptop.access_token)], [false, true], '登出只影響這一台');
  assert.equal((await renew(phone.refresh_token)).status, 401);

  await store.age(30 * 24 * HOUR);
  assert.deepEqual([await alive(player.token), (await renew(player.refresh_token)).status], [false, 401], '三十天沒玩要重新登入');
  assert.equal((await call('POST', '/auth/login', { body: { account: 'player_one', password } })).status, 200);
  assert.equal((await store.dump('sessions')).length, 1, '過期的登入在下次有人登入時清掉');
});

test('存檔：新增、覆蓋、衝突、刪除，各人各的', async t => {
  const { call, join } = await server(t);
  const [mine, other] = [await join('player_one'), await join('player_two')];
  const save = (token, revision, data, version = 3) => call('POST', '/saves', { token, body: { version, revision, data } });

  assert.equal((await call('GET', '/saves', { token: mine.token })).status, 404, '遊戲把 404 當成還沒有存檔');
  assert.equal((await save(mine.token, undefined, game(1))).data.revision, 1);
  assert.equal((await save(mine.token, 1, game(4))).data.revision, 2);

  const late = await save(mine.token, 1, game(2));
  assert.deepEqual([late.status, late.code, late.data.server_revision, late.data.server_data], [409, 4090, 2, game(4)]);
  assert.equal((await save(mine.token, undefined, game(1))).status, 409);

  const stored = await call('GET', '/saves', { token: mine.token });
  assert.deepEqual([stored.data.version, stored.data.revision, stored.data.data], [3, 2, game(4)]);
  assert.ok(Math.abs(Date.parse(stored.data.updated_at) - Date.now()) < 60_000);
  assert.equal((await call('GET', '/saves', { token: other.token })).status, 404);

  for (let i = 0; i < 2; i++) assert.equal((await call('DELETE', '/saves', { token: mine.token })).status, 200);
  assert.equal((await save(mine.token, 9, game(1))).data.revision, 1);
});

test('讀不回來的存檔不收，太大的也不收', async t => {
  const { call, join } = await server(t);
  const { token } = await join('player_one');
  const save = body => call('POST', '/saves', { token, body });
  for (const version of [1, 4, '3', undefined]) assert.equal((await save({ version, data: game() })).code, 4001);
  for (const data of [undefined, null, [], 'text', {}, game(0), game(1.5), { ...game(), staff: null }]) {
    assert.equal((await save({ version: 3, data })).code, 4000, JSON.stringify(data));
  }
  assert.equal((await save({ version: 3, data: game(1, { log: 'x'.repeat(200_000) }) })).status, 413);
  assert.equal((await save({ version: 3, data: game(1, { log: 'x'.repeat(150_000) }) })).status, 200);
});

test('沒登入碰不到別人的東西', async t => {
  const { call } = await server(t);
  for (const [method, path] of [['GET', '/auth/me'], ['GET', '/saves'], ['DELETE', '/saves'], ['POST', '/leaderboard/run'], ['POST', '/events']]) {
    assert.equal((await call(method, path)).status, 401, path);
  }
  assert.equal((await call('POST', '/saves', { body: { version: 3, data: game() } })).status, 401);
  assert.equal((await call('POST', '/leaderboard', { body: score() })).status, 401);
  assert.equal((await call('GET', '/saves', { token: 'made.up' })).status, 401);
});

test('排行榜：排序、只留最好的、看得到自己的名次、不公開帳號', async t => {
  const { call, join } = await server(t);
  const players = [];
  for (const name of ['a_player', 'b_player', 'c_player']) players.push(await join(name));
  const [a, b, c] = players;
  const submit = (who, more) => call('POST', '/leaderboard', { token: who.token, body: score(more) });

  assert.deepEqual((await call('GET', '/leaderboard')).data, { entries: [] });
  assert.deepEqual((await submit(a, { days: 60 })).data, { id: 1, rank: 1, total: 1 });
  assert.deepEqual((await submit(b, { days: 50, company_name: '貓貓重工' })).data, { id: 2, rank: 1, total: 2 });
  assert.deepEqual((await submit(c, { days: 60, money: 90_000, company_name: ' Dog Co ' })).data, { id: 3, rank: 2, total: 3 });
  assert.equal((await submit(b, { days: 70 })).data.rank, 1, '比較差的不蓋掉');
  assert.equal((await submit(a, { days: 60, money: 90_000.6 })).data.rank, 2, '同天數比錢多，小數四捨五入');

  const board = (await call('GET', '/leaderboard', { token: c.token })).data;
  assert.deepEqual(board.entries.map(e => [e.company_name, e.days, e.money]), [['貓貓重工', 50, 52_000], ['旺財事務所', 60, 90_001], ['Dog Co', 60, 90_000]]);
  assert.deepEqual([board.me.rank, board.me.entry.company_name], [3, 'Dog Co']);
  assert.deepEqual(Object.keys(board.entries[0]).sort(), ['company_name', 'days', 'money', 'staff_count', 'submitted_at']);
  assert.equal((await call('GET', '/leaderboard?limit=1')).data.entries.length, 1);
  assert.equal((await call('GET', '/leaderboard?limit=-3')).data.entries.length, 3);
  assert.equal((await call('GET', '/leaderboard', { token: 'made.up' })).data.me, undefined);

  for (const more of [{ days: 0 }, { days: 1.5 }, { days: 9999 }, { money: -1 }, { money: '9' }, { staff_count: 101 },
    { company_name: '' }, { company_name: '一' }, { company_name: '超過八個字的公司名稱' }, { company_name: '<b>hi' }, { company_name: 'shit co' }, { company_name: undefined }]) {
    assert.equal((await submit(a, more)).code, 4002, JSON.stringify(more));
  }
});

test('同一個地方一分鐘試超過十次會被擋，別人不受影響', async t => {
  const { call } = await server(t);
  const attempt = ip => call('POST', '/auth/login', { ip, body: { account: 'nobody_here', password } });
  const results = [];
  for (let i = 0; i < 12; i++) results.push((await attempt('2001:db8:1:2:aaaa::' + i)).status);
  // 剛好跨過整分鐘時會重新計數，所以只看有沒有擋到。
  assert.ok(results.includes(429), results.join());
  assert.equal(results[0], 401);
  assert.equal((await attempt('2001:db8:1:3::1')).status, 401);
});

test('存檔用量到上限就先停，排行榜和登入照常', async t => {
  const { call, join, store } = await server(t);
  const { token } = await join('player_one');
  await store.allowSaves(2);
  const save = revision => call('POST', '/saves', { token, body: { version: 3, revision, data: game() } });
  assert.deepEqual([(await save()).status, (await save(1)).status], [200, 200]);
  const full = await save(2);
  assert.deepEqual([full.status, full.message], [503, '今天的存檔次數用完了，早上 8 點恢復']);
  assert.equal((await call('GET', '/saves', { token })).data.revision, 2);
  assert.equal((await call('GET', '/leaderboard')).status, 200);
});

test('每個動作讀寫幾筆（免費額度算這個）', async t => {
  const { call, store } = await server(t);
  const written = async action => { await store.rows('rowsWritten'); const { data } = await action(); return [await store.rows('rowsWritten'), data]; };
  const body = { account: 'player_one', password };
  const [register] = await written(() => call('POST', '/auth/register', { body }));
  const [login, { access_token: token }] = await written(() => call('POST', '/auth/login', { body }));
  const [renew] = await written(() => call('POST', '/auth/refresh', { body: { refresh_token: token } }));
  const save = revision => call('POST', '/saves', { token, body: { version: 3, revision, data: game(1, { log: 'x'.repeat(60_000) }) } });
  const [firstSave] = await written(() => save());
  const [nextSave] = await written(() => save(1));
  const [event] = await written(() => call('POST', '/events', { token, body: { type: 'buy_shop_item' } }));
  const [read] = await written(() => call('GET', '/saves', { token }));
  assert.deepEqual({ register, login, renew, firstSave, nextSave, event, read }, { register: 2, login: 2, renew: 2, firstSave: 1, nextSave: 1, event: 0, read: 0 });

  await store.addScores(500);
  await store.rows('rowsRead');
  assert.equal((await call('GET', '/leaderboard')).data.entries.length, 10);
  const looked = await store.rows('rowsRead');
  assert.ok(looked <= 30, `看排行榜不能把整張表讀過一遍（讀了 ${looked} 筆）`);
});

test('瀏覽器從別的網站連得進來，找不到的網址回 404', async t => {
  const { call, origin } = await server(t);
  const preflight = await fetch(new URL('/api/v1/saves', origin), { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /Authorization/);
  assert.match(preflight.headers.get('Access-Control-Allow-Methods'), /DELETE/);
  const lost = await call('GET', '/nothing');
  assert.deepEqual([lost.status, lost.headers.get('Access-Control-Allow-Origin')], [404, '*']);
  assert.equal((await fetch(origin)).status, 404);
});

test('伺服器重開後，帳號、登入、存檔和用量都還在', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'pawtopia-'));
  t.after(() => rm(folder, { recursive: true }));
  const saveTo = (server, token, revision) => server.call('POST', '/saves', { token, body: { version: 3, revision, data: game(7) } });
  const before = await server(t, folder);
  const { token } = await before.join('player_one');
  for (let revision = 0; revision < 100; revision++) assert.equal((await saveTo(before, token, revision || undefined)).status, 200);
  await before.mf.dispose();

  const after = await server(t, folder);
  assert.equal((await after.call('GET', '/saves', { token })).data.data.day, 7);
  assert.equal((await after.call('POST', '/auth/login', { body: { account: 'player_one', password } })).status, 200);
  await after.store.allowSaves(100);
  assert.equal((await saveTo(after, token, 100)).status, 503, '今天存過的次數要記得');
});
