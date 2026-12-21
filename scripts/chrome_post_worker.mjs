import fs from 'node:fs/promises';
import readline from 'node:readline';
import net from 'node:net';

const [port, browserDataDir] = process.argv.slice(2);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let socket;
let sessionId;
let nextId = 1;
const pending = new Map();

function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!socket) {
      reject(new Error('Brave CDP socket is not connected'));
      return;
    }
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

async function openSocket(url) {
  socket = new WebSocket(url);
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const entry = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('Brave WebSocket connection failed')), { once: true });
  });
}

async function connect() {
  const activePort = (await fs.readFile(`${browserDataDir}/DevToolsActivePort`, 'utf8'))
    .trim().split(/\r?\n/);
  const wsUrl = `ws://127.0.0.1:${activePort[0]}${activePort[1]}`;
  await openSocket(wsUrl);
  let targetId;
  try {
    const created = await cdp('Target.createTarget', { url: 'about:blank', background: false });
    targetId = created.targetId;
  } catch {
    const targets = await cdp('Target.getTargets');
    const target = targets.targetInfos.find((item) => item.type === 'page' && /reddit\.com/i.test(item.url))
      || targets.targetInfos.find((item) => item.type === 'page');
    if (!target) throw new Error('no browser page target was found');
    targetId = target.targetId;
  }
  const attached = await cdp('Target.attachToTarget', { targetId, flatten: true });
  sessionId = attached.sessionId;
  await cdp('Page.enable');
  await cdp('Runtime.enable');
}

const challengeExpression = `(() => {
  const text = document.body?.innerText || '';
  const visible = (node) => {
    const style = getComputedStyle(node);
    return style.display !== 'none' && style.visibility !== 'hidden' && node.getClientRects().length > 0;
  };
  const challengeText = /verify you are human|complete (?:the )?captcha|captcha required|network security error|suspicious activity|automated queries/i;
  const challengeWidget = [...document.querySelectorAll('iframe, [role="dialog"], [class*="captcha" i], [id*="captcha" i]')]
    .some((node) => visible(node) && /captcha|recaptcha|hcaptcha|verify/i.test(node.id + ' ' + node.className + ' ' + (node.getAttribute('src') || '') + ' ' + (node.innerText || '')));
  return challengeText.test(text) || challengeWidget;
})()`;

async function waitForReplyText(draft, retries = 3) {
  const expression = `(async () => {
    const normalize = (value) => value.replace(/\\s+/g, ' ').trim();
    const expected = normalize(${JSON.stringify(draft)});
    for (let attempt = 0; attempt <= ${retries}; attempt += 1) {
      if (${challengeExpression}) return { challenge: true };
      if (normalize(document.body?.innerText || '').includes(expected)) return { visible: true };
      if (attempt < ${retries}) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return { visible: false };
  })()`;
  return (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value || {};
}

async function post(url, draft) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    socket = undefined;
    sessionId = undefined;
    await connect();
  }
  await cdp('Page.navigate', { url });
  await sleep(3000);

  const alreadyVisible = await waitForReplyText(draft, 0);
  if (alreadyVisible.challenge) return { ok: false, challenge: true };
  if (alreadyVisible.visible) return { ok: true, alreadyVisible: true };

  const submitExpression = `(async () => {
    if (${challengeExpression}) return { ok: false, challenge: true };
    const visible = (node) => {
        const style = getComputedStyle(node);
        return style.display !== 'none' && style.visibility !== 'hidden' && node.getClientRects().length > 0;
    };
    const findEditor = () => [...document.querySelectorAll('textarea[name="comment"], textarea[name="text"], textarea[placeholder*="comment" i], [contenteditable="true"][name="body"][data-lexical-editor="true"], [contenteditable="true"]')]
      .find(visible);
    let editor = findEditor();
    if (!editor) {
      window.scrollTo(0, Math.min(900, document.body.scrollHeight));
      await new Promise((resolve) => setTimeout(resolve, 500));
      const reply = [...document.querySelectorAll('button, [role="button"]')]
        .find((button) => visible(button) && /^(reply|respond)$/i.test((button.innerText || button.getAttribute('aria-label') || '').trim()));
      if (reply) {
        reply.click();
        await new Promise((resolve) => setTimeout(resolve, 900));
        editor = findEditor();
      }
    }
    if (!editor) return { ok: false, reason: 'no visible Reddit comment editor was found' };
    const value = ${JSON.stringify(draft)};
    editor.click();
    editor.focus();
    if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(editor, value); else editor.value = value;
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    } else {
      document.execCommand('selectAll', false);
      if (!document.execCommand('insertText', false, value)) {
        editor.textContent = value;
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      }
    }
    editor.dispatchEvent(new Event('change', { bubbles: true }));
    const composer = editor.closest('form, shreddit-comment-composer, shreddit-composer, faceplate-form, comment-composer-host, [data-testid="comment-composer"]') || document;
    const buttons = [...composer.querySelectorAll('button, [role="button"]')];
    const submit = buttons.find((button) => {
      const label = (button.innerText || button.getAttribute('aria-label') || '').trim();
      return !button.disabled && /^(comment|reply|post)(\\s|$)/i.test(label);
    });
    if (!submit || submit.disabled) return { ok: false, reason: 'reply button was not found or is disabled' };
    submit.click();
    return { ok: true };
  })()`;
  const submitted = (await cdp('Runtime.evaluate', { expression: submitExpression, returnByValue: true })).result?.value;
  if (submitted?.challenge) return { ok: false, challenge: true };
  if (!submitted?.ok) {
    const existing = await waitForReplyText(draft, 3);
    if (existing.challenge) return { ok: false, challenge: true };
    if (existing.visible) return { ok: true };
    return { ok: false, reason: submitted?.reason || 'Reddit rejected the reply' };
  }

  await sleep(500);
  const verified = await waitForReplyText(draft, 3);
  if (verified.challenge) return { ok: false, challenge: true };
  if (!verified.visible) return { ok: false, reason: 'Reddit did not show the exact reply text after submission' };
  return { ok: true };
}

async function handleLine(line) {
  try {
    const request = JSON.parse(line);
    return await post(request.url, request.draft);
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

const mode = process.argv[4];
if (mode === '--server') {
  const infoPath = process.argv[5];
  let busy = Promise.resolve();
  const server = net.createServer((client) => {
    let buffer = '';
    client.setEncoding('utf8');
    client.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        busy = busy.then(async () => {
          const result = await handleLine(line);
          client.write(`${JSON.stringify(result)}\n`);
          client.end();
        });
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  await fs.writeFile(infoPath, String(server.address().port));
  await new Promise(() => {});
} else {
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    if (line.trim()) process.stdout.write(`${JSON.stringify(await handleLine(line))}\n`);
  }
}
