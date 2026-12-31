(function () {
  'use strict';

  var BASE = '/organization/recovery/';
  var MAX_HANDLE = 512;
  var NETWORK_ERROR = '네트워크 연결을 확인한 뒤 다시 시도하세요.';
  var GENERIC_ERROR = '처리하지 못했습니다. 잠시 후 다시 시도하세요.';
  var STATUS_STATES = {
    none: '진행 중인 복구 요청이 없습니다.',
    pending: '복구 요청이 접수되어 승인을 기다리고 있습니다.',
    approved: '복구 요청이 승인되어 이메일 전송을 기다리고 있습니다.',
    delivered: '이메일 전송이 완료되어 대상 관리자의 확인을 기다리고 있습니다.',
    confirmed: '대상 관리자 확인이 완료되었습니다.',
    cancelled: '복구 요청이 취소되었습니다.',
    expired: '복구 요청이 만료되었습니다.'
  };
  var STATUS_SIGNED_OUT = '로그인이 필요합니다. 새 MFA로 로그인한 뒤 상태를 새로고침하세요.';
  var STATUS_UNAVAILABLE = '상태를 확인하지 못했습니다. 잠시 후 다시 시도하세요.';
  var STATUS_MESSAGES = {
    400: '입력값을 확인하세요.',
    401: '로그인이 필요합니다. 새 MFA로 로그인한 뒤 다시 시도하세요.',
    403: '권한이 없거나 로그인 세션 또는 핸들이 만료되었습니다.',
    404: '요청을 찾을 수 없습니다. 핸들을 확인하세요.',
    409: '이미 처리되었거나 상태가 바뀌었습니다.',
    413: '입력이 너무 깁니다.',
    429: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.'
  };

  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function returnedHandle(data) {
    if (!isRecord(data)) return '';
    var handle = data.handle;
    if (typeof handle !== 'string' || handle.length === 0 || handle.length > MAX_HANDLE) return '';
    return handle;
  }

  function handlePayload(form) {
    var field = form.querySelector('[name="handle"]');
    var handle = field ? String(field.value).trim() : '';
    if (!handle) return { error: '핸들을 입력하세요.' };
    if (handle.length > MAX_HANDLE) return { error: '핸들을 확인하세요.' };
    return { payload: { handle: handle } };
  }

  function requestPayload(form) {
    var targetField = form.querySelector('[name="targetId"]');
    var reasonField = form.querySelector('[name="reason"]');
    var targetId = targetField ? String(targetField.value).trim() : '';
    var reason = reasonField ? String(reasonField.value) : '';
    if (!targetId) return { error: '대상 관리자 ID를 입력하세요.' };
    if (targetId.length > 64) return { error: '대상 관리자 ID는 64자 이하여야 합니다.' };
    if (!reason.trim()) return { error: '복구 사유를 입력하세요.' };
    if (reason.length > 256) return { error: '복구 사유는 256자 이하여야 합니다.' };
    return { payload: { targetId: targetId, reason: reason } };
  }

  function handleResult(message) {
    return function (data) {
      var handle = returnedHandle(data);
      if (!handle) return { error: '반환된 핸들을 받지 못했습니다. 다시 시도하세요.' };
      return { message: message, handle: handle };
    };
  }

  function confirmResult(data) {
    if (!isRecord(data) || !Object.prototype.hasOwnProperty.call(data, 'confirmed') ||
        data.confirmed !== true) {
      return { error: '대상 확인이 완료되지 않았습니다. 새 비밀번호와 MFA로 다시 로그인했는지 확인하세요.' };
    }
    return { message: '대상 관리자 확인이 완료되었습니다.' };
  }

  function cancelResult() {
    return { message: '복구 요청을 취소했습니다.' };
  }

  var ACTIONS = {
    request: {
      payload: requestPayload,
      result: handleResult('복구 요청을 만들었습니다. 아래 핸들을 독립 검토자에게 직접 전달하세요.')
    },
    approve: {
      payload: handlePayload,
      result: handleResult('승인했습니다. 아래 핸들을 요청자에게 직접 전달하세요.')
    },
    deliver: {
      payload: handlePayload,
      result: handleResult('이메일 전송을 마쳤습니다. 아래 핸들을 대상 관리자에게 이메일로 전달하세요.')
    },
    confirm: {
      payload: handlePayload,
      result: confirmResult
    },
    cancel: {
      payload: handlePayload,
      result: cancelResult
    }
  };

  function statusMessage(status) {
    if (typeof status === 'number' && Object.prototype.hasOwnProperty.call(STATUS_MESSAGES, status)) {
      return STATUS_MESSAGES[status];
    }
    return GENERIC_ERROR;
  }

  async function readBody(response) {
    try {
      if (typeof response.json === 'function') return await response.json();
      if (typeof response.text === 'function') {
        var text = await response.text();
        return text ? JSON.parse(text) : null;
      }
    } catch (error) {
      return null;
    }
    return null;
  }

  async function postJson(action, payload) {
    if (typeof fetch !== 'function') return { error: true };
    var options = {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      mode: 'cors',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(payload)
    };
    var response;
    try {
      response = await fetch(BASE + action, options);
    } catch (error) {
      return { error: true };
    }
    if (!response) return { error: true };
    var status = typeof response.status === 'number' ? response.status : 0;
    var ok = typeof response.ok === 'boolean' ? response.ok : (status >= 200 && status < 300);
    var data = await readBody(response);
    if (!ok) return { failure: status };
    return { data: data };
  }

  function start() {
    var root = document.getElementById('recovery-console');
    if (!root) return;
    var output = document.getElementById('recovery-output');
    var message = document.getElementById('recovery-message');
    var handleLabel = document.getElementById('recovery-handle-label');
    var handleOutput = document.getElementById('recovery-handle');
    var errorOutput = document.getElementById('recovery-error');
    var statusOutput = document.getElementById('recovery-status');
    var refreshButton = document.getElementById('recovery-status-refresh');
    if (!output || !message || !handleLabel || !handleOutput || !errorOutput) return;

    var forms = root.querySelectorAll('form[data-action]');
    var entries = [];
    for (var index = 0; index < forms.length; index++) {
      var form = forms[index];
      var name = form.getAttribute('data-action');
      if (name !== null && Object.prototype.hasOwnProperty.call(ACTIONS, name)) {
        entries.push({ form: form, name: name, action: ACTIONS[name] });
      }
    }
    var buttons = Array.prototype.slice.call(root.querySelectorAll('button[type="submit"]'));
    var busy = false;

    function resetOutput() {
      message.textContent = '';
      handleLabel.hidden = true;
      handleOutput.textContent = '';
      handleOutput.hidden = true;
      errorOutput.textContent = '';
      output.hidden = true;
    }

    function showError(text) {
      resetOutput();
      errorOutput.textContent = text;
      output.hidden = false;
    }

    function showSuccess(result) {
      resetOutput();
      message.textContent = result.message;
      if (result.handle) {
        handleLabel.hidden = false;
        handleOutput.textContent = result.handle;
        handleOutput.hidden = false;
      }
      output.hidden = false;
    }

    var statusSeq = 0;

    async function refreshStatus() {
      if (!statusOutput) return;
      var seq = ++statusSeq;
      if (refreshButton) refreshButton.disabled = true;
      statusOutput.setAttribute('aria-busy', 'true');
      var state = 'unavailable';
      var text = STATUS_UNAVAILABLE;
      try {
        var response = await postJson('status', {});
        if (seq !== statusSeq) return;
        if (response && !response.error) {
          if (Object.prototype.hasOwnProperty.call(response, 'failure')) {
            if (response.failure === 401) {
              state = 'signed-out';
              text = STATUS_SIGNED_OUT;
            }
          } else if (isRecord(response.data) && typeof response.data.state === 'string' &&
              Object.prototype.hasOwnProperty.call(STATUS_STATES, response.data.state)) {
            state = response.data.state;
            text = STATUS_STATES[response.data.state];
          }
        }
      } catch (error) {
        if (seq !== statusSeq) return;
      }
      if (seq !== statusSeq) return;
      statusOutput.setAttribute('data-state', state);
      statusOutput.textContent = text;
      statusOutput.setAttribute('aria-busy', 'false');
      if (refreshButton) refreshButton.disabled = false;
    }

    if (refreshButton) {
      refreshButton.addEventListener('click', function () {
        refreshStatus();
      });
    }

    function setDisabled(value) {
      for (var buttonIndex = 0; buttonIndex < buttons.length; buttonIndex++) {
        buttons[buttonIndex].disabled = value;
      }
    }

    async function run(entry, form) {
      if (busy) return;
      resetOutput();
      var input = entry.action.payload(form);
      if (input.error) {
        showError(input.error);
        return;
      }
      busy = true;
      setDisabled(true);
      var response;
      try {
        response = await postJson(entry.name, input.payload);
      } catch (error) {
        response = { error: true };
      } finally {
        busy = false;
        setDisabled(false);
      }
      if (response.error) {
        showError(NETWORK_ERROR);
        return;
      }
      if (Object.prototype.hasOwnProperty.call(response, 'failure')) {
        showError(statusMessage(response.failure));
        return;
      }
      var result = entry.action.result(response.data);
      if (result.error) {
        showError(result.error);
        return;
      }
      showSuccess(result);
      refreshStatus();
    }

    entries.forEach(function (entry) {
      entry.form.addEventListener('submit', function (event) {
        event.preventDefault();
        if (busy) return;
        run(entry, entry.form).catch(function () {
          busy = false;
          setDisabled(false);
          showError(GENERIC_ERROR);
        });
      });
    });

    refreshStatus();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}());
