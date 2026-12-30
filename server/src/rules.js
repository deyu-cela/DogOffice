// 外面送來的資料先在這裡看過。不合格就丟 Refusal，message 會直接顯示在遊戲裡。
import { validateCompanyName } from '../../src/lib/companyName.ts';

export const BODY_LIMIT = 192 * 1024;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NAME = /^[a-z0-9_]{3,30}$/;
const SAVE_VERSIONS = [2, 3];
const MAX_DAYS = 365 * 5;
const MAX_STAFF = 100;
const MAX_MONEY = 1e12;

export class Refusal extends Error {
  constructor(status, code, message, data = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export const notSignedIn = () => new Refusal(401, 4010, '登入已過期，請重新登入');
const badPayload = message => new Refusal(400, 4000, message);
const badValue = message => new Refusal(400, 4002, message);

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const isWhole = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

export function parseBody(text) {
  if (text.length > BODY_LIMIT) throw new Refusal(413, 4130, '資料太大了');
  let body;
  try { body = JSON.parse(text || '{}'); }
  catch { throw badPayload('資料格式不對'); }
  if (!isObject(body)) throw badPayload('資料格式不對');
  return body;
}

export function readCredentials({ account, password }) {
  const name = typeof account === 'string' ? account.trim().toLowerCase() : '';
  if (name.length > 254 || !(EMAIL.test(name) || NAME.test(name))) {
    throw badPayload('帳號要是 email，或 3 到 30 個小寫英文、數字、底線');
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 72) {
    throw badPayload('密碼要 8 到 72 個字');
  }
  return { account: name, password };
}

// 存檔只有本人讀得到，所以只擋會讓遊戲讀不回來的內容，數值不逐項核對。
export function readSavePayload({ version, revision, data }) {
  if (!SAVE_VERSIONS.includes(version)) throw new Refusal(400, 4001, `不支援的存檔版本 ${version}`);
  if (!isObject(data) || !isWhole(data.day, 1, Number.MAX_SAFE_INTEGER) || !Array.isArray(data.staff)) {
    throw badPayload('存檔內容不完整');
  }
  return { version, revision: revision ?? null, data: JSON.stringify(data) };
}

// 排行榜每個人都看得到，公司名用遊戲同一套規則再檢查一次。
export function readScore({ days, money, staff_count: staffCount, company_name: companyName }) {
  if (!isWhole(days, 1, MAX_DAYS)) throw badValue(`days 要在 1 到 ${MAX_DAYS} 之間`);
  if (!(typeof money === 'number' && money >= 0 && money <= MAX_MONEY)) throw badValue('money 要是 0 以上的數字');
  if (!isWhole(staffCount, 0, MAX_STAFF)) throw badValue(`staff_count 要在 0 到 ${MAX_STAFF} 之間`);
  const name = validateCompanyName(typeof companyName === 'string' ? companyName : '');
  if (!name.ok) throw badValue(name.error);
  return { days, money: Math.round(money), staffCount, companyName: name.name };   // 遊戲的資金會有小數
}

export function readLimit(raw) {
  const limit = Number.parseInt(raw ?? '', 10);
  return limit > 0 ? Math.min(limit, 50) : 10;
}
