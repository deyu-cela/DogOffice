// 帳號、登入、存檔、排行榜，全部存在這個 Durable Object 自己的 SQLite 裡。
import { DurableObject } from 'cloudflare:workers';
import { Refusal, notSignedIn } from './rules.js';
import { digest, hashPassword, passwordMatches } from './secrets.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SESSION_LIFE = 30 * DAY;
const RENEW_EVERY = DAY;
const TRIES_A_MINUTE = 10;

const TABLES = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, account TEXT NOT NULL UNIQUE,
    salt BLOB NOT NULL, hash BLOB NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (
    hash BLOB PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL) WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS sessions_by_expiry ON sessions (expires)',
  `CREATE TABLE IF NOT EXISTS saves (
    user_id INTEGER PRIMARY KEY, version INTEGER NOT NULL, revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS scores (
    user_id INTEGER PRIMARY KEY, company_name TEXT NOT NULL, days INTEGER NOT NULL,
    money INTEGER NOT NULL, staff_count INTEGER NOT NULL, submitted_at INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS scores_by_rank ON scores (days, money DESC, submitted_at)',
];

const iso = ms => new Date(ms).toISOString();
const accountTaken = () => new Refusal(409, 4091, '這個帳號已經被註冊過了');

const scoreView = row => ({ company_name: row.company_name, days: row.days, money: row.money,
  staff_count: row.staff_count, submitted_at: iso(row.submitted_at) });

// 遊戲分成「平常用」和「換新用」兩張憑證，這裡給的是同一張：每天來換一次，順便把期限往後延。
// 不另外發新的，開兩個分頁或換到一半斷線都不會被登出。
const tokenPair = (token, now) => ({
  access_token: token, access_expires_at: iso(now + RENEW_EVERY),
  refresh_token: token, refresh_expires_at: iso(now + SESSION_LIFE),
});

export class Pawtopia extends DurableObject {
  // Cloudflare 的免費寫入額度（每天 10 萬筆）跟同一個帳號的其他遊戲共用，存檔最多用三成。
  savesADay = 30_000;
  #saved;
  #tries = { minute: 0, byNetwork: new Map() };

  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    TABLES.forEach(table => this.sql.exec(table));
    this.#saved = ctx.storage.kv.get('saved') ?? { day: 0, count: 0 };
  }

  // 規則上的拒絕（帳號重複、存檔衝突）用回傳的，其他錯誤才往外丟。
  async handle(action, input) {
    try {
      return { data: await this[action](...input) };
    } catch (err) {
      if (err instanceof Refusal) return { refusal: [err.status, err.code, err.message, err.data] };
      throw err;
    }
  }

  // ── 帳號 ──

  async register({ account, password }, network) {
    this.#limitTries(network);
    if (this.#one('SELECT 1 FROM users WHERE account = ?', account)) throw accountTaken();
    const { salt, hash } = await hashPassword(password);
    // 算密碼的時候可能有人搶先註冊同一個帳號，以寫入當下為準。
    const user = this.#one(`INSERT INTO users (account, salt, hash, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT DO NOTHING RETURNING id`, account, salt, hash, Date.now());
    if (!user) throw accountTaken();
    return { user_id: user.id, account };
  }

  async login({ account, password }, network) {
    this.#limitTries(network);
    const user = this.#one('SELECT id, salt, hash FROM users WHERE account = ?', account);
    if (!await passwordMatches(password, user)) throw new Refusal(401, 4011, '帳號或密碼錯誤');
    const now = Date.now();
    const token = crypto.randomUUID();
    const hash = await digest(token);
    this.sql.exec('DELETE FROM sessions WHERE expires <= ?', now);
    this.sql.exec('INSERT INTO sessions VALUES (?, ?, ?)', hash, user.id, now + SESSION_LIFE);
    return tokenPair(token, now);
  }

  async refresh(token) {
    const now = Date.now();
    const hash = await digest(token);
    const session = this.#one('UPDATE sessions SET expires = ? WHERE hash = ? AND expires > ? RETURNING user_id', now + SESSION_LIFE, hash, now);
    if (!session) throw notSignedIn();
    return tokenPair(token, now);
  }

  async logout(token) {
    this.sql.exec('DELETE FROM sessions WHERE hash = ?', await digest(token));
    return null;
  }

  async me(token) {
    const userId = await this.#requireUser(token);
    return { user_id: userId, account: this.#one('SELECT account FROM users WHERE id = ?', userId).account };
  }

  // ── 存檔：一人一份 ──

  async readSave(token) {
    const save = this.#save(await this.#requireUser(token));
    if (!save) throw new Refusal(404, 4040, '還沒有雲端存檔');
    return { version: save.version, revision: save.revision, updated_at: iso(save.updated_at), data: JSON.parse(save.data) };
  }

  async writeSave(token, { version, revision, data }) {
    const userId = await this.#requireUser(token);
    const old = this.#one('SELECT revision FROM saves WHERE user_id = ?', userId);
    if (old && old.revision !== revision) throw this.#conflict(userId);
    this.#limitSaves();
    const now = Date.now();
    const next = (old?.revision ?? 0) + 1;
    this.sql.exec('INSERT OR REPLACE INTO saves VALUES (?, ?, ?, ?, ?)', userId, version, next, now, data);
    return { version, revision: next, updated_at: iso(now) };
  }

  async deleteSave(token) {
    this.sql.exec('DELETE FROM saves WHERE user_id = ?', await this.#requireUser(token));
    return null;
  }

  #conflict(userId) {
    const save = this.#save(userId);
    return new Refusal(409, 4090, '雲端有更新的存檔', {
      server_revision: save.revision, server_updated_at: iso(save.updated_at), server_data: JSON.parse(save.data),
    });
  }

  // ── 排行榜：一人只留最好的一筆，天數少的在前，同天數比錢多 ──

  async leaderboard(token, limit) {
    const entries = this.sql.exec('SELECT * FROM scores ORDER BY days, money DESC, submitted_at LIMIT ?', limit).toArray().map(scoreView);
    const userId = await this.#user(token);
    const mine = userId && this.#score(userId);
    return mine ? { entries, me: { rank: this.#rank(mine), entry: scoreView(mine) } } : { entries };
  }

  async submitScore(token, { companyName, days, money, staffCount }) {
    const userId = await this.#requireUser(token);
    const best = this.#score(userId);
    if (!best || days < best.days || (days === best.days && money > best.money)) {
      this.sql.exec('INSERT OR REPLACE INTO scores VALUES (?, ?, ?, ?, ?, ?)', userId, companyName, days, money, staffCount, Date.now());
    }
    return { id: userId, rank: this.#rank(this.#score(userId)), total: this.#one('SELECT COUNT(*) AS total FROM scores').total };
  }

  #rank({ days, money }) {
    return this.#one('SELECT COUNT(*) AS better FROM scores WHERE days < ? OR (days = ? AND money > ?)', days, days, money).better + 1;
  }

  // ── 查資料 ──

  #one(query, ...values) { return this.sql.exec(query, ...values).toArray()[0]; }
  #save(userId) { return this.#one('SELECT * FROM saves WHERE user_id = ?', userId); }
  #score(userId) { return this.#one('SELECT * FROM scores WHERE user_id = ?', userId); }

  async #user(token) {
    return this.#one('SELECT user_id FROM sessions WHERE hash = ? AND expires > ?', await digest(token), Date.now())?.user_id;
  }

  async #requireUser(token) {
    const userId = await this.#user(token);
    if (!userId) throw notSignedIn();
    return userId;
  }

  // ── 用量上限 ──

  // 只記在記憶體，網路位址不會存下來。
  #limitTries(network) {
    const minute = Math.floor(Date.now() / MINUTE);
    if (this.#tries.minute !== minute) this.#tries = { minute, byNetwork: new Map() };
    const count = (this.#tries.byNetwork.get(network) ?? 0) + 1;
    this.#tries.byNetwork.set(network, count);
    if (count > TRIES_A_MINUTE) throw new Refusal(429, 4290, '試太多次了，請等一分鐘再試');
  }

  #limitSaves() {
    const day = Math.floor(Date.now() / DAY);
    const count = (this.#saved.day === day ? this.#saved.count : 0) + 1;
    if (count > this.savesADay) throw new Refusal(503, 5030, '今天的存檔次數用完了，早上 8 點恢復');
    this.#saved = { day, count };
    // 沒人玩的時候伺服器會休息、記憶體清空，所以每一百次寫下來一次。
    if (count % 100 === 0) this.ctx.storage.kv.put('saved', this.#saved);
  }
}
