import { readFile } from 'node:fs/promises';

export const RECOVERY_PAGE_PATH = '/organization/recovery';
export const RECOVERY_SCRIPT_PATH = '/organization/recovery/page.js';

const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "font-src 'self' data:", "connect-src 'self'",
  "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'", "form-action 'self'",
].join('; ');

const PAGE = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>조직 관리자 복구</title>
<style>
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--klic-component-block-color-page, Canvas); color: var(--klic-component-block-color-text, CanvasText); font: var(--klic-component-block-typography-body-font-size, 1rem)/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
.recovery-console { max-inline-size: 44rem; margin: 0 auto; padding: var(--klic-component-block-container-padding, 1rem); display: grid; gap: var(--klic-component-field-spacing-internal, .75rem); }
h1 { margin: 0; font-size: var(--klic-component-block-typography-title-font-size, 1.5rem); line-height: 1.3; }
.recovery-panel, .recovery-result, fieldset { border: 1px solid var(--klic-component-block-color-border, #767676); border-radius: var(--klic-component-block-surface-radius, .25rem); background: var(--klic-component-block-color-panel, Canvas); color: var(--klic-component-block-color-text, CanvasText); }
.recovery-panel, .recovery-result { padding: var(--klic-component-block-container-padding, 1rem); }
.recovery-panel h2, .recovery-result h2 { margin: 0 0 .5rem; font-size: var(--klic-component-block-typography-label-font-size, 1rem); }
.recovery-steps { margin: 0; padding-inline-start: 1.25rem; display: grid; gap: .25rem; }
.recovery-login, .recovery-note { margin: 0; font-size: var(--klic-component-block-typography-label-font-size, .875rem); }
.recovery-note { color: var(--klic-component-block-color-muted, CanvasText); }
a { color: var(--klic-component-link-color-default, #1a4fa0); text-underline-offset: .15em; }
a:hover { color: var(--klic-component-link-color-hover, #12356b); }
a:focus-visible, button:focus-visible, input:focus-visible, textarea:focus-visible { outline: 2px solid var(--klic-component-interaction-focus-color, Highlight); outline-offset: 2px; }
.recovery-form { margin: 0; }
fieldset { margin: 0; padding: var(--klic-component-block-container-padding, .875rem); min-inline-size: 0; display: grid; gap: .375rem; }
legend { padding-inline: .25rem; font-weight: 700; }
label { font-size: var(--klic-component-block-typography-label-font-size, .875rem); font-weight: 600; }
input, textarea { inline-size: 100%; max-inline-size: 100%; min-block-size: var(--klic-component-field-size-default-height, 2.5rem); padding: .5rem .625rem; border: 1px solid var(--klic-component-field-color-border, #767676); border-radius: var(--klic-component-field-radius, .25rem); background: var(--klic-component-field-color-background, Field); color: var(--klic-component-field-color-text, FieldText); font: inherit; overflow-wrap: anywhere; }
textarea { min-block-size: 4rem; resize: vertical; }
button { min-block-size: var(--klic-component-button-size-lg-height, 2.75rem); max-inline-size: 100%; padding-inline: var(--klic-component-block-container-padding, 1rem); border: 1px solid transparent; border-radius: var(--klic-component-block-surface-radius, .25rem); background: var(--klic-component-button-background-default, #2641b9); color: var(--klic-component-block-color-on-accent, white); font: inherit; font-weight: 600; overflow-wrap: anywhere; cursor: pointer; }
button:hover { background: var(--klic-component-button-background-hover, #183e71); }
button:disabled { cursor: progress; opacity: .65; }
.recovery-actions { margin-block-start: .25rem; display: flex; flex-wrap: wrap; gap: .5rem; }
.recovery-result { border-inline-start: 4px solid var(--klic-component-block-color-accent, #2641b9); display: grid; gap: .375rem; }
.recovery-result p { margin: 0; }
.recovery-handle { display: block; padding: .5rem .625rem; border: 1px dashed var(--klic-component-block-color-border, #767676); border-radius: var(--klic-component-block-surface-radius, .25rem); background: var(--klic-component-block-color-soft, #e8eaef); color: var(--klic-component-block-color-text, CanvasText); font: var(--klic-component-block-typography-code-font-size, .9375rem)/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; white-space: pre-wrap; user-select: all; }
.recovery-error { color: var(--klic-component-block-color-error, #b3261e); font-weight: 600; }
.recovery-error:empty { display: none; }
.recovery-status-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem; }
.recovery-status-text { margin: 0; font-size: var(--klic-component-block-typography-label-font-size, .875rem); overflow-wrap: anywhere; }
.recovery-status-text[data-state="unavailable"] { color: var(--klic-component-block-color-error, #b3261e); font-weight: 600; }
.recovery-status-text[data-state="signed-out"] { font-weight: 600; }
</style>
<script src="/organization/recovery/page.js" defer></script>
</head>
<body>
<main class="recovery-console" id="recovery-console">
<h1>조직 관리자 복구 콘솔</h1>
<p class="recovery-login">새 MFA 인증이 필요하면 <a href="/organization/recovery/login">새 MFA로 로그인</a>하세요. 로그인 콜백은 홈으로 이동하므로, 로그인 후 이 페이지로 직접 돌아와 주세요.</p>
<section class="recovery-panel" aria-labelledby="recovery-guide-title">
<h2 id="recovery-guide-title">진행 순서</h2>
<ol class="recovery-steps">
<li><strong>요청자:</strong> 로그인 세션을 유지한 채 복구를 요청합니다.</li>
<li><strong>독립 검토자:</strong> 요청자와 대상 관리자가 아닌 별도 관리자가 승인합니다.</li>
<li><strong>요청자:</strong> 승인된 핸들로 이메일 전송을 실행하고, 반환된 핸들을 대상 관리자에게 이메일로 보냅니다.</li>
<li><strong>대상 관리자:</strong> 새 비밀번호를 설정하고 MFA로 새로 로그인한 뒤, 전달받은 핸들로 확인합니다.</li>
</ol>
</section>
<section class="recovery-panel recovery-status-panel" aria-labelledby="recovery-status-title">
<h2 id="recovery-status-title">마지막 복구 상태</h2>
<div class="recovery-status-row">
<p id="recovery-status" class="recovery-status-text" data-testid="recovery-status" data-state="loading" role="status" aria-live="polite" aria-atomic="true">상태를 확인하는 중입니다.</p>
<button id="recovery-status-refresh" type="button" class="recovery-status-refresh" aria-controls="recovery-status">상태 새로고침</button>
</div>
</section>
<section id="recovery-output" class="recovery-result" aria-labelledby="recovery-output-title" aria-live="polite" hidden>
<h2 id="recovery-output-title">처리 결과</h2>
<p id="recovery-message" role="status"></p>
<p id="recovery-handle-label" hidden>반환된 핸들</p>
<code id="recovery-handle" class="recovery-handle" hidden></code>
<p id="recovery-error" class="recovery-error" role="alert"></p>
</section>
<form id="recovery-request-form" class="recovery-form" data-action="request" method="post" action="/organization/recovery" novalidate>
<fieldset>
<legend>복구 요청 (요청자)</legend>
<p class="recovery-note" id="recovery-request-note">요청자는 로그인 세션을 유지한 채 입력합니다. 사유는 256자 이하입니다.</p>
<label for="recovery-target-id">대상 관리자 ID</label>
<input id="recovery-target-id" name="targetId" type="text" required maxlength="64" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="recovery-request-note">
<label for="recovery-reason">복구 사유</label>
<textarea id="recovery-reason" name="reason" required maxlength="256" rows="2" autocomplete="off" aria-describedby="recovery-request-note"></textarea>
<div class="recovery-actions"><button type="submit">복구 요청</button></div>
</fieldset>
</form>
<form id="recovery-approve-form" class="recovery-form" data-action="approve" method="post" action="/organization/recovery" novalidate>
<fieldset>
<legend>승인 (독립 검토자)</legend>
<p class="recovery-note" id="recovery-approve-note">요청자 및 대상과 별개의 관리자가 요청 핸들로 승인합니다.</p>
<label for="recovery-approve-handle">요청 핸들</label>
<input id="recovery-approve-handle" name="handle" type="text" required maxlength="512" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="recovery-approve-note">
<div class="recovery-actions"><button type="submit">승인</button></div>
</fieldset>
</form>
<form id="recovery-deliver-form" class="recovery-form" data-action="deliver" method="post" action="/organization/recovery" novalidate>
<fieldset>
<legend>이메일 전송 (요청자)</legend>
<p class="recovery-note" id="recovery-deliver-note">요청자가 승인 핸들로 전송을 실행하고, 반환된 핸들을 대상 관리자에게 이메일로 보냅니다.</p>
<label for="recovery-deliver-handle">승인 핸들</label>
<input id="recovery-deliver-handle" name="handle" type="text" required maxlength="512" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="recovery-deliver-note">
<div class="recovery-actions"><button type="submit">이메일 전송</button></div>
</fieldset>
</form>
<form id="recovery-confirm-form" class="recovery-form" data-action="confirm" method="post" action="/organization/recovery" novalidate>
<fieldset>
<legend>대상 확인 (대상 관리자)</legend>
<p class="recovery-note" id="recovery-confirm-note">대상 관리자는 새 비밀번호와 MFA로 새로 로그인한 뒤 전달받은 핸들로 확인합니다.</p>
<label for="recovery-confirm-handle">전달받은 핸들</label>
<input id="recovery-confirm-handle" name="handle" type="text" required maxlength="512" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="recovery-confirm-note">
<div class="recovery-actions"><button type="submit">확인</button></div>
</fieldset>
</form>
<form id="recovery-cancel-form" class="recovery-form" data-action="cancel" method="post" action="/organization/recovery" novalidate>
<fieldset>
<legend>요청 취소 (요청자)</legend>
<p class="recovery-note" id="recovery-cancel-note">원래 요청자만 요청 또는 승인 단계의 핸들을 취소할 수 있습니다.</p>
<label for="recovery-cancel-handle">요청 또는 승인 핸들</label>
<input id="recovery-cancel-handle" name="handle" type="text" required maxlength="512" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="recovery-cancel-note">
<div class="recovery-actions"><button type="submit">취소</button></div>
</fieldset>
</form>
</main>
</body>
</html>
`;

let scriptText;

export function recoveryPageHtml() {
  return PAGE;
}

export async function recoveryPageScript() {
  if (scriptText === undefined) {
    scriptText = await readFile(new URL('./recovery-page.js', import.meta.url), 'utf8');
  }
  return scriptText;
}

function singleHeader(req, name) {
  const distinct = req.headersDistinct;
  if (distinct !== null && typeof distinct === 'object' &&
      Object.prototype.hasOwnProperty.call(distinct, name)) {
    const values = distinct[name];
    return Array.isArray(values) && values.length === 1 && typeof values[0] === 'string' ?
      values[0] : null;
  }
  const headers = req.headers;
  if (headers === null || typeof headers !== 'object' ||
      !Object.prototype.hasOwnProperty.call(headers, name)) return undefined;
  return typeof headers[name] === 'string' ? headers[name] : null;
}

function exactTarget(req, address, path) {
  if (req.method !== 'GET' || req.url !== path) return false;
  if (address === undefined) return true;
  if (address === null || typeof address !== 'object' || address.path !== path) return false;
  const params = address.params;
  if (params === undefined || params === null) return true;
  if (typeof params.size === 'number' && params.size !== 0) return false;
  if (typeof params.keys === 'function') {
    try {
      if (!params.keys().next().done) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function sameOriginScript(req) {
  const site = singleHeader(req, 'sec-fetch-site');
  if (site === null || (site !== undefined && site !== 'same-origin')) return false;
  const origin = singleHeader(req, 'origin');
  const referer = singleHeader(req, 'referer');
  if (origin === null || referer === null) return false;
  if (site === undefined && origin === undefined && referer === undefined) return false;
  const host = singleHeader(req, 'host');
  if (host === null) return false;
  if (typeof host === 'string' && host.length > 0 && !/^[^\s/\\?#@]+$/.test(host)) return false;
  if (origin !== undefined || referer !== undefined) {
    const expected = typeof host === 'string' && host.length > 0 ? `https://${host}` : null;
    if (origin !== undefined) {
      if (expected === null ? !/^https:\/\/[^\s/\\?#@]+$/.test(origin) : origin !== expected) return false;
    }
    if (referer !== undefined) {
      let parsed;
      try {
        parsed = new URL(referer);
      } catch {
        return false;
      }
      if (parsed.protocol !== 'https:') return false;
      if (expected !== null && parsed.host !== host) return false;
      if (expected === null && origin !== undefined && parsed.origin !== origin) return false;
    }
  }
  return true;
}

export function isRecoveryPageRequest(req, address) {
  return req?.socket?.encrypted === true && exactTarget(req, address, RECOVERY_PAGE_PATH);
}

export function isRecoveryScriptRequest(req, address) {
  return req?.socket?.encrypted === true && exactTarget(req, address, RECOVERY_SCRIPT_PATH) &&
    sameOriginScript(req);
}

function send(res, type, body, script = false) {
  const payload = Buffer.from(body, 'utf8');
  const headers = {
    'Content-Type': type,
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': CSP,
  };
  if (script) headers['Cross-Origin-Resource-Policy'] = 'same-origin';
  res.writeHead(200, headers);
  res.end(payload);
}

export async function serveRecoveryOperator(req, res, address) {
  if (isRecoveryPageRequest(req, address)) {
    send(res, 'text/html; charset=utf-8', PAGE);
    return true;
  }
  if (isRecoveryScriptRequest(req, address)) {
    send(res, 'text/javascript; charset=utf-8', await recoveryPageScript(), true);
    return true;
  }
  return false;
}
