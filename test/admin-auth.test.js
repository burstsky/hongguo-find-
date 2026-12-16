'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AdminAuth,
  AdminAuthError,
  hashPassword,
  parseCookies,
  verifyPassword
} = require('../src/admin-auth');

const FAST_SCRYPT = { N: 1024, r: 8, p: 1, keyLength: 64 };

test('管理员密码使用带盐 scrypt 哈希验证，不保存明文', async () => {
  const hash = await hashPassword('correct horse battery staple', FAST_SCRYPT);
  assert.match(hash, /^scrypt\$1024\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.equal(await verifyPassword('correct horse battery staple', hash), true);
  assert.equal(await verifyPassword('wrong', hash), false);
  assert.doesNotMatch(hash, /correct horse battery staple/);
});

test('登录签发随机会话，退出后令牌立即失效', async () => {
  const hash = await hashPassword('secret', FAST_SCRYPT);
  const auth = new AdminAuth({ username: 'admin', passwordHash: hash });
  const session = await auth.login({ username: 'admin', password: 'secret', ip: '192.0.2.1' });
  const req = { headers: { cookie: `hg_admin=${session.token}` } };
  assert.equal(auth.authenticate(req)?.username, 'admin');
  auth.logout(req);
  assert.equal(auth.authenticate(req), null);
});

test('会话到期后失效', async () => {
  let now = 1000;
  const hash = await hashPassword('secret', FAST_SCRYPT);
  const auth = new AdminAuth({ username: 'admin', passwordHash: hash, sessionTtlMs: 100, now: () => now });
  const session = await auth.login({ username: 'admin', password: 'secret', ip: '192.0.2.1' });
  const req = { headers: { cookie: `hg_admin=${session.token}` } };
  assert.equal(auth.authenticate(req)?.username, 'admin');
  now += 101;
  assert.equal(auth.authenticate(req), null);
});

test('错误密码连续失败后按 IP 限流，Cookie 解析不受额外属性影响', async () => {
  const hash = await hashPassword('secret', FAST_SCRYPT);
  const auth = new AdminAuth({ username: 'admin', passwordHash: hash, maxFailures: 2 });
  await assert.rejects(auth.login({ username: 'admin', password: 'bad', ip: '192.0.2.2' }), error => {
    return error instanceof AdminAuthError && error.status === 401;
  });
  await assert.rejects(auth.login({ username: 'admin', password: 'bad', ip: '192.0.2.2' }), error => {
    return error instanceof AdminAuthError && error.status === 401;
  });
  await assert.rejects(auth.login({ username: 'admin', password: 'secret', ip: '192.0.2.2' }), error => {
    return error instanceof AdminAuthError && error.status === 429;
  });
  assert.equal(parseCookies('a=1; hg_admin=token; Path=/').get('hg_admin'), 'token');
});
