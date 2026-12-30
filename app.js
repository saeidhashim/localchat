/* localchat — single screen chat client for a local Ollama.
   No backend: the page talks to http://127.0.0.1:11434 directly and keeps
   every conversation in localStorage. */
(() => {
  'use strict';

  const OLLAMA = 'http://127.0.0.1:11434';
  const KEY = 'localchat.v1';
  const MAX_HISTORY = 40;

  const $ = (id) => document.getElementById(id);
  const ui = {
    thread: $('thread'), input: $('input'), send: $('send'), chip: $('chip'),
    chipname: $('chipname'), count: $('count'), menu: $('menu'), host: $('host'),
    newchat: $('newchat'), keys: $('keys'),
    offline: $('offline'), oretry: $('oretry'), ohint: $('ohint'), bar: $('bar'),
    newchatkey: $('newchatkey')
  };

  const S = {
    models: [],
    online: false,
    streaming: false,
    abort: null,
    stick: true,
    mode: 'json',          // 'json' -> 'text' fallback if the browser blocks the preflight
    checked: false
  };

  /* ---------------- storage ---------------- */

  function blankChat(model) {
    return {
      id: Math.random().toString(36).slice(2) + Date.now().toString(36),
      created: Date.now(),
      model: model || null,
      messages: []
    };
  }

  const store = { version: 1, settings: { model: null }, current: blankChat(), history: [] };

  function loadStore() {
    let data = null;
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) data = JSON.parse(raw);
    } catch (err) {
      data = null;
    }
    if (!data || typeof data !== 'object') return;
    if (data.settings && typeof data.settings === 'object') {
      store.settings.model = data.settings.model || null;
    }
    if (data.current && Array.isArray(data.current.messages)) {
      store.current = {
        id: data.current.id || blankChat().id,
        created: data.current.created || Date.now(),
        model: data.current.model || null,
        messages: data.current.messages.filter(
          (m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string'
        )
      };
    }
    if (Array.isArray(data.history)) {
      store.history = data.history
        .filter((c) => c && Array.isArray(c.messages))
        .slice(0, MAX_HISTORY);
    }
    if (!store.current.model) store.current.model = store.settings.model;
  }

  function saveStore() {
    try {
      localStorage.setItem(KEY, JSON.stringify(store));
    } catch (err) {
      /* quota or private mode: the session still works, it just won't persist */
    }
  }

  const messages = () => store.current.messages;
  const model = () => store.settings.model || store.current.model || null;

  /* ---------------- text ---------------- */

  function esc(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function inlineFmt(text) {
    let out = esc(text);
    out = out.replace(/`([^`\n]+)`/g, (m, code) => '<code>' + code + '</code>');
    out = out.replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    out = out.replace(/(^|[^_\w])_([^_\n]+)_(?![\w_])/g, '$1<em>$2</em>');
    out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    out = out.replace(
      /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    return out;
  }

  function codeBlock(lang, code) {
    return (
      '<div class="code"><div class="codehead mono"><span>' + esc(lang || 'code') +
      '</span><button class="mono" data-copycode="1">COPY</button></div><pre><code>' +
      esc(code) + '</code></pre></div>'
    );
  }

  function splitRow(row) {
    return row.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
  }

  function renderMarkdown(src) {
    const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
    let html = '';
    let para = [];
    let i = 0;

    const flush = () => {
      if (para.length) {
        const text = para.join('\n').trim();
        if (text) html += '<p>' + inlineFmt(text) + '</p>';
      }
      para = [];
    };

    while (i < lines.length) {
      const line = lines[i];

      const fence = line.match(/^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/);
      if (fence) {
        flush();
        const mark = fence[1][0];
        const lang = fence[2] || '';
        i += 1;
        const body = [];
        const closeRe = new RegExp('^\\s*' + (mark === '`' ? '`{3,}' : '~{3,}') + '\\s*$');
        while (i < lines.length && !closeRe.test(lines[i])) {
          body.push(lines[i]);
          i += 1;
        }
        i += 1;
        html += codeBlock(lang, body.join('\n'));
        continue;
      }

      const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
      if (heading) {
        flush();
        const level = Math.min(heading[1].length, 4);
        html += '<h' + level + '>' + inlineFmt(heading[2].trim()) + '</h' + level + '>';
        i += 1;
        continue;
      }

      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
        flush();
        html += '<hr>';
        i += 1;
        continue;
      }

      if (/^\s{0,3}>\s?/.test(line)) {
        flush();
        const quoted = [];
        while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
          quoted.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
          i += 1;
        }
        html += '<blockquote>' + renderMarkdown(quoted.join('\n')) + '</blockquote>';
        continue;
      }

      if (
        line.includes('|') &&
        i + 1 < lines.length &&
        /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1])
      ) {
        flush();
        const head = splitRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          rows.push(splitRow(lines[i]));
          i += 1;
        }
        html +=
          '<table><thead><tr>' + head.map((c) => '<th>' + inlineFmt(c) + '</th>').join('') +
          '</tr></thead><tbody>' +
          rows.map((r) => '<tr>' + r.map((c) => '<td>' + inlineFmt(c) + '</td>').join('') + '</tr>').join('') +
          '</tbody></table>';
        continue;
      }

      const item = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
      if (item) {
        flush();
        const ordered = /\d/.test(item[2]);
        const baseIndent = item[1].length;
        html += ordered ? '<ol>' : '<ul>';
        while (i < lines.length) {
          const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
          if (m) {
            const sub = m[1].length > baseIndent + 1 ? ' class="sub"' : '';
            html += '<li' + sub + '>' + inlineFmt(m[3]) + '</li>';
            i += 1;
          } else if (lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && /<\/li>$/.test(html)) {
            html = html.replace(/<\/li>$/, ' ' + inlineFmt(lines[i].trim()) + '</li>');
            i += 1;
          } else {
            break;
          }
        }
        html += ordered ? '</ol>' : '</ul>';
        continue;
      }

      if (!line.trim()) {
        flush();
        i += 1;
        continue;
      }

      para.push(line);
      i += 1;
    }
    flush();
    return html;
  }

  /* ---------------- rendering ---------------- */

  function actsNode(msg, isLastAssistant) {
    const acts = document.createElement('div');
    acts.className = 'acts mono';
    const copy = document.createElement('button');
    copy.textContent = 'COPY';
    copy.dataset.copy = '1';
    acts.appendChild(copy);
    const retry = document.createElement('button');
    retry.textContent = 'RETRY';
    retry.dataset.retry = '1';
    if (!isLastAssistant) retry.classList.add('gone');
    acts.appendChild(retry);
    return acts;
  }

  function userNode(text) {
    const turn = document.createElement('div');
    turn.className = 'turn u';
    const bub = document.createElement('div');
    bub.className = 'bub';
    bub.textContent = text;
    turn.appendChild(bub);
    return turn;
  }

  function assistantNode(text, opts) {
    const options = opts || {};
    const turn = document.createElement('div');
    turn.className = 'turn a';
    const body = document.createElement('div');
    body.className = 'body';
    if (options.error) {
      body.innerHTML = '<p class="err">' + esc(text) + '</p>';
    } else {
      body.innerHTML = renderMarkdown(text);
    }
    turn.appendChild(body);
    if (!options.streaming) turn.appendChild(actsNode(null, !!options.acts));
    return turn;
  }

  function setCaret(body) {
    const existing = body.querySelector('.cur');
    if (existing) existing.remove();
    const last = body.lastElementChild;
    const caret = document.createElement('span');
    caret.className = 'cur';
    if (last && last.tagName === 'P') last.appendChild(caret);
    else body.appendChild(caret);
  }

  function clearCaret(body) {
    const existing = body.querySelector('.cur');
    if (existing) existing.remove();
  }

  function renderThread() {
    ui.thread.innerHTML = '';
    const list = messages();
    const lastAssistant = (() => {
      for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].role === 'assistant') return i;
      return -1;
    })();
    list.forEach((msg, i) => {
      if (msg.role === 'user') {
        ui.thread.appendChild(userNode(msg.content));
      } else {
        ui.thread.appendChild(
          assistantNode(msg.content, { error: msg.error, acts: i === lastAssistant })
        );
      }
    });
    stick();
  }

  function stick() {
    ui.thread.scrollTop = ui.thread.scrollHeight;
    S.stick = true;
    ui.thread.classList.toggle('faded', ui.thread.scrollTop > 6);
  }

  function nearBottom() {
    return ui.thread.scrollHeight - ui.thread.scrollTop - ui.thread.clientHeight < 40;
  }

  /* ---------------- ollama ---------------- */

  function withTimeout(ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    return { signal: ctrl.signal, done: () => clearTimeout(timer) };
  }

  async function fetchModels() {
    const guard = withTimeout(4000);
    try {
      const res = await fetch(OLLAMA + '/api/tags', {
        signal: guard.signal,
        mode: 'cors',
        cache: 'no-store'
      });
      if (!res.ok) throw new Error('http ' + res.status);
      const data = await res.json();
      const names = (data.models || [])
        .map((m) => m && (m.name || m.model))
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b));
      setOnline(true, names);
    } catch (err) {
      setOnline(false, []);
    } finally {
      guard.done();
    }
  }

  function setOnline(online, models) {
    S.online = online;
    S.checked = true;
    if (online) {
      S.models = models;
      const wanted = model();
      if (!wanted || !models.includes(wanted)) {
        const next = models[0] || null;
        store.settings.model = next;
        store.current.model = next;
        saveStore();
      }
    } else {
      S.models = [];
    }
    paintPicker();
    paintConnection();
    if (ui.menu.hidden === false) buildMenu();
  }

  function paintPicker() {
    const current = model();
    ui.chipname.textContent = current ? current.toUpperCase() : 'NO MODEL';
    ui.input.placeholder = current ? 'Message ' + current + '…' : 'Pick a model to start…';
    if (!S.checked) {
      ui.count.textContent = 'CHECKING…';
      ui.count.classList.remove('clickable');
    } else if (!S.online) {
      ui.count.textContent = 'OFFLINE · RETRY';
      ui.count.classList.add('clickable');
    } else {
      const n = S.models.length;
      ui.count.textContent = n === 1 ? '1 MODEL LOADED' : n + ' MODELS LOADED';
      ui.count.classList.remove('clickable');
    }
  }

  function paintConnection() {
    const offline = S.checked && !S.online;
    ui.offline.hidden = !offline;
    ui.send.disabled = S.streaming ? false : (!S.online && S.checked) || !model();
  }

  /* ---------------- model menu ---------------- */

  function buildMenu() {
    ui.menu.innerHTML = '';
    if (!S.models.length) {
      const empty = document.createElement('div');
      empty.className = 'menu-empty mono';
      empty.textContent = S.online ? 'NO MODELS INSTALLED' : 'OLLAMA NOT REACHABLE';
      ui.menu.appendChild(empty);
      return;
    }
    const current = model();
    S.models.forEach((name) => {
      const opt = document.createElement('button');
      opt.className = 'opt mono' + (name === current ? ' on' : '');
      opt.dataset.model = name;
      opt.setAttribute('role', 'option');
      opt.innerHTML = '<span class="dot"></span><span class="nm">' + esc(name.toUpperCase()) + '</span>';
      ui.menu.appendChild(opt);
    });
  }

  function openMenu() {
    buildMenu();
    ui.menu.hidden = false;
    ui.chip.setAttribute('aria-expanded', 'true');
    const current = ui.menu.querySelector('.opt.on') || ui.menu.querySelector('.opt');
    if (current) current.classList.add('cursor');
  }

  function closeMenu() {
    ui.menu.hidden = true;
    ui.chip.setAttribute('aria-expanded', 'false');
    ui.menu.querySelectorAll('.cursor').forEach((n) => n.classList.remove('cursor'));
  }

  function chooseModel(name) {
    if (!name) return;
    store.settings.model = name;
    store.current.model = name;
    saveStore();
    paintPicker();
    closeMenu();
    ui.input.focus();
  }

  /* ---------------- chat ---------------- */

  async function post(path, payload, signal) {
    const body = JSON.stringify(payload);
    const attempt = (mode) =>
      fetch(OLLAMA + path, {
        method: 'POST',
        headers: { 'Content-Type': mode === 'text' ? 'text/plain;charset=UTF-8' : 'application/json' },
        body,
        signal,
        mode: 'cors',
        cache: 'no-store'
      });

    try {
      return await attempt(S.mode);
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      if (S.mode === 'json') {
        // Some Chrome builds refuse the CORS preflight to a local address.
        // A plain-text body is a "simple request" and skips the preflight;
        // Ollama parses the JSON body either way.
        S.mode = 'text';
        return await attempt('text');
      }
      throw err;
    }
  }

  async function streamChat(onDelta, signal) {
    const payload = {
      model: model(),
      messages: messages().map((m) => ({ role: m.role, content: m.content })),
      stream: true
    };
    const res = await post('/api/chat', payload, signal);
    if (!res.ok) {
      let detail = '';
      try {
        const data = await res.json();
        detail = data && data.error ? String(data.error) : '';
      } catch (err) {
        detail = '';
      }
      if (res.status === 404) throw new Error(detail || "That model isn't installed any more.");
      throw new Error(detail || 'Ollama returned HTTP ' + res.status + '.');
    }
    if (!res.body) throw new Error('This browser cannot stream responses.');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch (err) {
          continue;
        }
        if (event.error) throw new Error(String(event.error));
        const chunk = event.message && event.message.content;
        if (chunk) onDelta(chunk);
        if (event.done) return;
      }
    }
  }

  async function runChat() {
    if (S.streaming) return;
    if (!model()) {
      openMenu();
      return;
    }

    S.streaming = true;
    S.abort = new AbortController();
    paintConnection();
    setSendIcon(true);

    const turn = assistantNode('', { streaming: true });
    ui.thread.appendChild(turn);
    const body = turn.firstChild;
    let text = '';
    let failure = null;
    let frame = 0;

    const paint = () => {
      frame = 0;
      body.innerHTML = renderMarkdown(text);
      setCaret(body);
      if (S.stick) ui.thread.scrollTop = ui.thread.scrollHeight;
    };

    try {
      await streamChat((chunk) => {
        text += chunk;
        if (!frame) frame = requestAnimationFrame(paint);
      }, S.abort.signal);
    } catch (err) {
      if (!err || err.name !== 'AbortError') {
        failure = err && err.message ? err.message : 'Something went wrong.';
        if (!S.online || /fetch|network|Failed/i.test(failure)) {
          failure = "Ollama isn't answering at 127.0.0.1:11434.";
          S.online = false;
          paintConnection();
          paintPicker();
        }
      }
    } finally {
      if (frame) cancelAnimationFrame(frame);
      body.innerHTML = renderMarkdown(text);
      turn.innerHTML = '';
      turn.appendChild(body);
      if (!text && failure) {
        body.innerHTML = '<p class="err">' + esc(failure) + '</p>';
      }
      clearCaret(body);
      turn.appendChild(actsNode(null, true));

      if (text) messages().push({ role: 'assistant', content: text });
      else if (failure) messages().push({ role: 'assistant', content: failure, error: true });
      saveStore();

      S.streaming = false;
      S.abort = null;
      setSendIcon(false);
      paintConnection();
      refreshActs();
      if (S.stick) ui.thread.scrollTop = ui.thread.scrollHeight;
    }
  }

  function refreshActs() {
    const turns = ui.thread.querySelectorAll('.turn.a');
    turns.forEach((turn, index) => {
      const retry = turn.querySelector('[data-retry]');
      if (retry) retry.classList.toggle('gone', index !== turns.length - 1);
    });
  }

  function setSendIcon(streaming) {
    ui.send.classList.toggle('stop', streaming);
    ui.send.innerHTML = streaming
      ? '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="M4 12h15M13 6l6 6-6 6"/></svg>';
    ui.send.setAttribute('aria-label', streaming ? 'Stop' : 'Send');
    ui.send.disabled = false;
  }

  function submit() {
    const text = ui.input.value.trim();
    if (!text) return;
    if (S.streaming) return;
    if (!S.online) {
      paintConnection();
      return;
    }
    messages().push({ role: 'user', content: text });
    saveStore();
    ui.thread.appendChild(userNode(text));
    ui.input.value = '';
    grow();
    stick();
    runChat();
  }

  function stopStream() {
    if (S.abort) S.abort.abort();
  }

  function retryLast() {
    if (S.streaming) return;
    const list = messages();
    while (list.length && list[list.length - 1].role === 'assistant') list.pop();
    if (!list.length || list[list.length - 1].role !== 'user') return;
    saveStore();
    renderThread();
    runChat();
  }

  function newChat() {
    if (S.streaming) stopStream();
    if (messages().length) {
      store.history.unshift({
        id: store.current.id,
        created: store.current.created,
        model: store.current.model,
        messages: store.current.messages.slice()
      });
      store.history = store.history.slice(0, MAX_HISTORY);
    }
    store.current = blankChat(model());
    saveStore();
    ui.thread.innerHTML = '';
    ui.input.value = '';
    grow();
    ui.input.focus();
  }

  /* ---------------- misc ui ---------------- */

  async function copyText(text, btn) {
    if (!text) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch (err) {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      document.body.appendChild(area);
      area.select();
      try {
        ok = document.execCommand('copy');
      } catch (e) {
        ok = false;
      }
      area.remove();
    }
    if (btn) {
      const label = btn.textContent;
      btn.textContent = ok ? 'COPIED' : 'COPY FAILED';
      setTimeout(() => {
        btn.textContent = label;
      }, 1200);
    }
  }

  function grow() {
    ui.input.style.height = 'auto';
    ui.input.style.height = Math.min(ui.input.scrollHeight, 132) + 'px';
  }

  /* ---------------- wiring ---------------- */

  ui.thread.addEventListener('scroll', () => {
    S.stick = nearBottom();
    ui.thread.classList.toggle('faded', ui.thread.scrollTop > 6);
  });

  ui.thread.addEventListener('click', (event) => {
    const copyBtn = event.target.closest('[data-copy]');
    if (copyBtn) {
      const turn = copyBtn.closest('.turn');
      const bubble = turn.querySelector('.bub');
      const body = turn.querySelector('.body');
      copyText(bubble ? bubble.textContent : body ? body.innerText : '', copyBtn);
      return;
    }
    const codeBtn = event.target.closest('[data-copycode]');
    if (codeBtn) {
      const pre = codeBtn.closest('.code').querySelector('pre');
      copyText(pre ? pre.innerText : '', codeBtn);
      return;
    }
    const retryBtn = event.target.closest('[data-retry]');
    if (retryBtn) retryLast();
  });

  ui.send.addEventListener('click', () => {
    if (S.streaming) stopStream();
    else submit();
  });

  ui.input.addEventListener('input', grow);
  ui.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submit();
    }
  });

  ui.chip.addEventListener('click', (event) => {
    event.stopPropagation();
    if (ui.menu.hidden) openMenu();
    else closeMenu();
  });

  ui.menu.addEventListener('click', (event) => {
    const opt = event.target.closest('.opt');
    if (opt) chooseModel(opt.dataset.model);
  });

  ui.count.addEventListener('click', () => {
    if (!S.checked || !S.online) {
      ui.count.textContent = 'CHECKING…';
      fetchModels();
    }
  });

  ui.oretry.addEventListener('click', () => {
    ui.count.textContent = 'CHECKING…';
    fetchModels();
  });

  ui.newchat.addEventListener('click', newChat);

  document.addEventListener('click', (event) => {
    if (!ui.menu.hidden && !event.target.closest('.picker')) closeMenu();
  });

  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      newChat();
      return;
    }
    if (event.key === 'Escape') {
      if (!ui.menu.hidden) closeMenu();
      else if (S.streaming) stopStream();
      return;
    }
    if (ui.menu.hidden) return;
    const opts = Array.from(ui.menu.querySelectorAll('.opt'));
    if (!opts.length) return;
    const at = opts.findIndex((n) => n.classList.contains('cursor'));
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = event.key === 'ArrowDown' ? (at + 1) % opts.length : (at - 1 + opts.length) % opts.length;
      opts.forEach((n) => n.classList.remove('cursor'));
      opts[next].classList.add('cursor');
      opts[next].scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && at >= 0) {
      event.preventDefault();
      chooseModel(opts[at].dataset.model);
    }
  });

  window.addEventListener('resize', () => {
    if (S.stick) ui.thread.scrollTop = ui.thread.scrollHeight;
  });

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      if (S.stick) ui.thread.scrollTop = ui.thread.scrollHeight;
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && S.checked && !S.online) fetchModels();
  });

  /* ---------------- boot ---------------- */

  function boot() {
    if (/Mac/i.test(navigator.platform)) {
      ui.keys.textContent = '↵';
      ui.newchatkey.textContent = '⌘ K';
    }
    loadStore();
    if (!store.settings.model) store.settings.model = store.current.model;
    renderThread();
    paintPicker();
    paintConnection();
    ui.ohint.textContent = 'ALLOW THIS SITE: OLLAMA_ORIGINS=' + location.origin;
    ui.ohint.hidden = /^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(location.origin);
    grow();
    ui.input.focus();
    fetchModels();
  }

  boot();
})();
