import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1']);

export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  const h = host.trim().replace(/^\[|\]$/g, '').toLowerCase();
  return LOOPBACK.has(h);
}

function mailError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

export function createMailer(options) {
  const { devMail, host, publicUrl, home, resendKey, mailFrom, fetchImpl } = options;

  if (devMail) {
    let pub;
    try { pub = new URL(publicUrl); } catch { throw new Error('VMAKER_RELAY_PUBLIC_URL 不是合法 URL'); }
    if (!isLoopbackHost(host) || !isLoopbackHost(pub.hostname)) {
      throw new Error('VMAKER_RELAY_DEV_MAIL=1 仅允许绑定本机回环地址且 VMAKER_RELAY_PUBLIC_URL 为回环地址时使用');
    }
  }

  async function send({ email, code, purpose }) {
    if (devMail) {
      const dir = path.join(home, 'mail');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, randomBytes(16).toString('hex') + '.json');
      fs.writeFileSync(file, JSON.stringify({ email, code, purpose }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      try { fs.chmodSync(file, 0o600); } catch {}
      return;
    }

    if (!resendKey || !mailFrom) {
      throw mailError(400, 'mail_not_configured', '邮件服务未配置：请设置 RESEND_API_KEY 与 VMAKER_RELAY_FROM（仅本地开发可显式设置 VMAKER_RELAY_DEV_MAIL=1）');
    }
    if (typeof fetchImpl !== 'function') {
      throw mailError(502, 'mail_delivery_failed', '当前运行环境缺少 fetch，无法发送验证码邮件');
    }

    const subject = purpose === 'password' ? 'vmaker 设置密码验证码' : 'vmaker 登录验证码';
    const text = '您的 vmaker 验证码是 ' + code + '，请在有效期内使用，且不要向他人透露。';
    let response;
    try {
      const init = {
        method: 'POST',
        redirect: 'manual',
        headers: {
          Authorization: 'Bearer ' + resendKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ from: mailFrom, to: [email], subject, text }),
      };
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        init.signal = AbortSignal.timeout(15000);
      }
      response = await fetchImpl('https://api.resend.com/emails', init);
    } catch {
      throw mailError(502, 'mail_delivery_failed', '验证码邮件发送失败，请稍后重试');
    }
    if (!response || !response.ok) {
      throw mailError(502, 'mail_delivery_failed', '验证码邮件发送失败，请稍后重试');
    }
  }

  return { devMail, send };
}
