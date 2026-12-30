// 密碼與登入憑證在資料庫裡只存雜湊，拿到資料庫也還原不出原本的字。
const encode = text => new TextEncoder().encode(text);

// Cloudflare 一次最多算十萬輪，接著算兩次就是二十萬輪。改這裡的數字會讓舊密碼對不上。
const ROUNDS = 100_000;
const PASSES = 2;

async function stretch(password, salt) {
  let secret = encode(password);
  for (let pass = 0; pass < PASSES; pass++) {
    const key = await crypto.subtle.importKey('raw', secret, 'PBKDF2', false, ['deriveBits']);
    secret = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-512', salt, iterations: ROUNDS }, key, 512);
  }
  return secret;
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16)).buffer;
  return { salt, hash: await stretch(password, salt) };
}

const nobody = { salt: new ArrayBuffer(16), hash: new ArrayBuffer(64) };

// 沒有這個帳號也照算一次，回應時間才看不出帳號存不存在。
export async function passwordMatches(password, user) {
  const { salt, hash } = user ?? nobody;
  return same(await stretch(password, salt), hash) && Boolean(user);
}

export const digest = text => crypto.subtle.digest('SHA-256', encode(text));
const same = (a, b) => a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
