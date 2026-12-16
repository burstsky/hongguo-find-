'use strict';

const { hashPassword } = require('../src/admin-auth');

async function main() {
  const password = process.env.HG_ADMIN_PASSWORD;
  if (!password) throw new Error('请通过 HG_ADMIN_PASSWORD 环境变量提供管理员密码');
  process.stdout.write(`${await hashPassword(password)}\n`);
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
