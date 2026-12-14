import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';

export function showConnectionPage(res: ServerResponse) {
    const nonce = randomBytes(18).toString('base64');
    res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        'X-Frame-Options': 'DENY'
    });
    res.end(`<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TimeWhere 测试账号绑定</title>
<main>
<h1>TimeWhere 测试账号绑定</h1>
<form id="connect" autocomplete="off">
<p><label>测试空间 ID <input id="space" required pattern="[A-Za-z0-9_\\-]{1,100}" maxlength="100"></label></p>
<p><label>管理访问令牌 <input id="token" type="password" required maxlength="16000" autocomplete="off"></label></p>
<button>前往 Google 授权</button>
</form>
<p id="status" role="status"></p>
</main>
<script nonce="${nonce}">
const form = document.querySelector('#connect');
const space = document.querySelector('#space');
const token = document.querySelector('#token');
const button = form.querySelector('button');
const status = document.querySelector('#status');
form.addEventListener('submit', async event => {
    event.preventDefault();
    if (button.disabled) return;
    const authorization = 'Bearer ' + token.value.trim();
    token.value = '';
    button.disabled = true;
    status.textContent = '正在准备 Google 授权';
    try {
        const response = await fetch('/google/connect', {
            method: 'POST',
            headers: { Authorization: authorization, 'Content-Type': 'application/json' },
            body: JSON.stringify({ space_id: space.value }),
            credentials: 'same-origin',
            redirect: 'error',
            signal: AbortSignal.timeout(15000)
        });
        if (response.status === 401 || response.status === 403) {
            status.textContent = '请使用对此空间具有管理权限的有效访问令牌。';
            return;
        }
        if (!response.ok) throw new Error();
        const target = new URL((await response.json()).authorization_url);
        if (target.origin !== 'https://accounts.google.com' || target.pathname !== '/o/oauth2/v2/auth' ||
            target.username || target.password) throw new Error();
        location.assign(target.href);
    } catch {
        status.textContent = '暂时无法开始授权，请重试。';
    } finally {
        button.disabled = false;
    }
});
</script>
</html>`);
}
