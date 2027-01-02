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
    ohead: $('ohead'), obody: $('obody'), ohcode: $('ohcode'), ohcopy: $('ohcopy'),
    queued: $('queued'), queuedtext: $('queuedtext'),
    drawer: $('drawer'), palette: $('palette'), palinput: $('palinput'),
    palrows: $('palrows'), palfoot: $('palfoot'), keysSheet: $('keyssheet'), keysgrid: $('keysgrid'),
    slash: $('slash'), sheet: $('sheet'), sheetrows: $('sheetrows'), sheetmark: $('sheetmark'),
    sheetreset: $('sheetreset'), sheetclose: $('sheetclose'),
    countretry: $('countretry'), live: $('live'),
    undo: $('undo'), undotext: $('undotext'), undobtn: $('undobtn'), dim: $('dim'), ctx: $('ctx'), attach: $('attach'), attachname: $('attachname'), attachx: $('attachx'),
    newchatkey: $('newchatkey')
  };

  const S = {
    models: [],
    loaded: [],            // from /api/ps: what is actually in memory
    modelsAt: 0,           // when the list was last fetched
    online: false,
    streaming: false,
    stopped: false,
    abort: null,
    stick: true,
    mode: 'json',          // 'json' -> 'text' fallback if the browser blocks the preflight
    checked: false,
    bootAt: Date.now(),
    image: null,           // one pasted or dropped image, base64, for the next message (1.5)
    imageName: '',
    queued: '',            // one message waiting for the reply to close (1.10)
    pending: ''            // typed before the first check answered (147)
  };

  /* ---------------- storage ---------------- */

  const SCHEMA = 2;

  function blankChat(model) {
    return {
      id: Math.random().toString(36).slice(2) + Date.now().toString(36),
      created: Date.now(),
      model: model || null,
      system: '',
      params: {},
      messages: []
    };
  }

  const store = { version: SCHEMA, rev: 0, settings: { model: null }, current: blankChat(), history: [] };

  // every step additive and idempotent; none of them throws (section 92)
  function migrate(data) {
    if (!data || typeof data !== 'object') return data;
    if (!data.settings || typeof data.settings !== 'object') data.settings = { model: null };
    if (!Array.isArray(data.history)) data.history = [];
    const fix = (chat) => {
      if (!chat || typeof chat !== 'object') return;
      if (typeof chat.system !== 'string') chat.system = '';
      if (!chat.params || typeof chat.params !== 'object') chat.params = {};
    };
    fix(data.current);
    data.history.forEach(fix);
    if (!data.version || data.version < SCHEMA) data.version = SCHEMA;
    return data;
  }

  function loadStore() {
    let data = null;
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) data = JSON.parse(raw);
    } catch (err) {
      data = null;
    }
    if (!data || typeof data !== 'object') return;
    const wasVersion = data.version || 1;
    data = migrate(data);
    if (data.settings && typeof data.settings === 'object') {
      store.settings.model = data.settings.model || null;
      if (typeof data.settings.type === 'number') store.settings.type = data.settings.type;
      if (typeof data.settings.dim === 'number') store.settings.dim = data.settings.dim;
      if (data.settings.slots && typeof data.settings.slots === 'object') store.settings.slots = data.settings.slots;
    }
    if (data.current && Array.isArray(data.current.messages)) {
      store.current = {
        id: data.current.id || blankChat().id,
        created: data.current.created || Date.now(),
        model: data.current.model || null,
        system: data.current.system || '',
        params: data.current.params || {},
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
    if (typeof store.settings.type !== 'number') store.settings.type = 0;
    if (typeof store.settings.dim !== 'number') store.settings.dim = 0;
    if (!store.settings.slots || typeof store.settings.slots !== 'object') store.settings.slots = {};
    store.rev = typeof data.rev === 'number' ? data.rev : 0;
    if (wasVersion !== SCHEMA) saveStore(true); // the shape on disk is the shape it loads
  }

  // throttled, and flushed at the two moments a write cannot be deferred
  let saveTimer = 0;
  function saveStore(now) {
    if (!now) {
      if (!saveTimer) {
        saveTimer = setTimeout(() => {
          saveTimer = 0;
          saveStore(true);
        }, 1000);
      }
      return true;
    }
    saveTimer = 0;
    try {
      store.rev = (store.rev || 0) + 1;
      localStorage.setItem(KEY, JSON.stringify(store));
      return true;
    } catch (err) {
      storageNotice();
      return false;
    }
  }

  document.addEventListener('pagehide', () => saveStore(true));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) saveStore(true);
  });

  // 10.19: a save that fails says so, once, at the foot of the thread
  let warned = false;
  function storageNotice() {
    if (warned || !ui.thread) return;
    warned = true;
    const row = document.createElement('div');
    row.className = 'notice mono';
    row.textContent = 'NOT SAVED · THIS CHAT WILL BE GONE AFTER A RELOAD';
    ui.thread.appendChild(row);
  }

  const messages = () => store.current.messages;

  /* 119: a second tab writes the same key. Keep both, never overwrite blind. */
  function mergeExternal(incoming) {
    const seen = new Map();
    const keep = (chat) => {
      if (!chat || !Array.isArray(chat.messages) || !chat.id) return;
      const prev = seen.get(chat.id);
      if (!prev || chat.messages.length > prev.messages.length) seen.set(chat.id, chat);
    };
    store.history.forEach(keep);
    keep(store.current);
    (incoming.history || []).forEach(keep);
    keep(incoming.current);

    const mine = store.current;
    const merged = seen.get(mine.id);
    if (merged && merged.messages.length > mine.messages.length && !S.streaming) {
      store.current = merged;
      renderThread();
    }
    const others = Array.from(seen.values())
      .filter((c) => c.id !== store.current.id)
      .sort((a, b) => (b.created || 0) - (a.created || 0));
    store.history = others.slice(0, MAX_HISTORY);
    store.rev = Math.max(store.rev || 0, incoming.rev || 0);

    let next = '';
    try {
      next = JSON.stringify(store);
    } catch (err) {
      return;
    }
    if (next === localStorage.getItem(KEY)) return; // nothing new: stop the loop here
    saveStore();
    if (!S.streaming) {
      renderThread();
      paintPicker();
    }
  }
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

  // 6.9: depth is kept, not thrown away
  function buildList(lines, start) {
    const first = lines[start].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    const baseIndent = first[1].length;
    const ordered = /\d/.test(first[2]);
    let i = start;
    let out = ordered ? '<ol>' : '<ul>';
    while (i < lines.length) {
      const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
      if (!m) {
        if (lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && /<\/li>$/.test(out)) {
          out = out.replace(/<\/li>$/, ' ' + inlineFmt(lines[i].trim()) + '</li>');
          i += 1;
          continue;
        }
        break;
      }
      const indent = m[1].length;
      if (indent < baseIndent) break;
      if (indent > baseIndent + 1) {
        const sub = buildList(lines, i);
        out = out.replace(/<\/li>$/, sub.out + '</li>');
        i = sub.next;
        continue;
      }
      out += '<li>' + inlineFmt(m[3]) + '</li>';
      i += 1;
    }
    out += ordered ? '</ol>' : '</ul>';
    return { out, next: i };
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
        const built = buildList(lines, i);
        html += built.out;
        i = built.next;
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
    copy.tabIndex = -1; // 149: the row is reachable from its own turn, not from the page
    acts.appendChild(copy);
    const retry = document.createElement('button');
    retry.textContent = 'RETRY';
    retry.dataset.retry = '1';
    retry.tabIndex = -1;
    if (!isLastAssistant) retry.classList.add('gone');
    acts.appendChild(retry);
    return acts;
  }

  function userNode(text, index) {
    const turn = document.createElement('div');
    turn.className = 'turn u';
    if (typeof index === 'number') turn.dataset.idx = String(index);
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
    if (typeof options.index === 'number') turn.dataset.idx = String(options.index);
    const body = document.createElement('div');
    body.className = 'body';
    if (options.error) {
      body.innerHTML = '<p class="err">' + esc(text) + '</p>';
    } else {
      body.innerHTML = renderMarkdown(text);
    }
    turn.appendChild(body);
    if (options.stopped || options.retried) {
      const mark = document.createElement('div');
      mark.className = 'mark mono';
      mark.textContent = options.stopped ? 'STOPPED' : 'REPLACED';
      turn.appendChild(mark);
    }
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
        ui.thread.appendChild(userNode(msg.content, i));
      } else {
        ui.thread.appendChild(
          assistantNode(msg.content, {
            error: msg.error,
            stopped: msg.stopped,
            retried: msg.retried,
            index: i,
            acts: i === lastAssistant
          })
        );
      }
    });
    if (S.restoreScroll != null) {
      ui.thread.scrollTop = S.restoreScroll;
      S.restoreScroll = null;
      S.stick = nearBottom();
      ui.thread.classList.toggle('faded', ui.thread.scrollTop > 6);
      return;
    }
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

  let retryTimer = 0;
  let retryStep = 0;
  const BACKOFF = [2000, 4000, 8000, 30000];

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
      S.modelsAt = Date.now();
      retryStep = 0;
      clearTimeout(retryTimer);
      setOnline(true, names);
      fetchLoaded();
    } catch (err) {
      setOnline(false, []);
      // 147: a cold start is not a dead server. Ask again, quietly, backing off.
      clearTimeout(retryTimer);
      const wait = BACKOFF[Math.min(retryStep, BACKOFF.length - 1)];
      retryStep += 1;
      retryTimer = setTimeout(fetchModels, wait);
    } finally {
      guard.done();
    }
  }

  // 146: the count beside the chip is about memory, so it asks the endpoint that knows
  async function fetchLoaded() {
    try {
      const res = await fetch(OLLAMA + '/api/ps', { mode: 'cors', cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      S.loaded = (data.models || []).map((m) => m && (m.name || m.model)).filter(Boolean);
      paintPicker();
    } catch (err) {
      /* older Ollama builds have no /api/ps; the count just stays installed-only */
    }
  }

  // 146: the list is asked for again at the moments he is looking at it
  function refreshModelsSoon() {
    if (S.streaming) return;
    if (!S.online || Date.now() - S.modelsAt > 30000) fetchModels();
  }

  function setOnline(online, models) {
    const was = S.online;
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
      S.loaded = [];
    }
    paintPicker();
    paintConnection();
    if (ui.menu.hidden === false) buildMenu();
    drainQueue();
  }

  function paintPicker() {
    const current = model();
    ui.chipname.textContent = current ? current.toUpperCase() : 'NO MODEL';
    ui.input.placeholder = current ? 'Message ' + current + '…' : 'Pick a model to start…';
    ui.countretry.hidden = !(S.checked && !S.online);
    if (!S.checked) {
      ui.count.textContent = 'CHECKING…';
      ui.count.classList.remove('clickable');
    } else if (!S.online) {
      ui.count.textContent = 'OFFLINE';
      ui.count.classList.remove('clickable');
    } else {
      const n = S.models.length;
      const loaded = S.loaded.length;
      const installed = n === 1 ? '1 MODEL' : n + ' MODELS';
      ui.count.textContent = loaded ? installed + ' · ' + loaded + ' LOADED' : installed;
      ui.count.classList.remove('clickable');
      // 4.4: while the bar has focus, the status also says what this chat costs
      if (document.activeElement === ui.input) ui.count.textContent = meterText();
    }
  }

  // 4.4: what this conversation costs, shown while the bar has focus and not otherwise
  function meterText() {
    const used = Math.round(messages().reduce((n, m) => n + (m.content ? m.content.length : 0), 0) / 4);
    const ctx = (store.current.params && store.current.params.ctx) || 8192;
    const short = (n) => (n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K' : String(n));
    return short(used) + ' / ' + Math.round(ctx / 1024) + 'K TOKENS';
  }

  // 147: for the first ten seconds the app is waiting, not reporting
  function paintConnection() {
    const offline = S.checked && !S.online;
    const waiting = offline && Date.now() - S.bootAt < 10000;
    ui.offline.hidden = !offline;
    if (offline) {
      ui.ohead.textContent = waiting ? 'WAITING FOR OLLAMA' : "OLLAMA ISN'T ANSWERING";
      ui.obody.textContent = waiting
        ? 'A cold start can take a few seconds. Still trying.'
        : 'Start Ollama on this computer, then try again.';
    }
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
    S.models.forEach((name, i) => {
      const opt = document.createElement('button');
      opt.className = 'opt mono' + (name === current ? ' on' : '');
      opt.id = 'opt-' + i;
      opt.dataset.model = name;
      opt.setAttribute('role', 'option');
      opt.setAttribute('aria-selected', name === current ? 'true' : 'false');
      const slot = Object.keys(store.settings.slots || {}).find((k) => store.settings.slots[k] === name);
      opt.innerHTML = '<span class="dot"></span><span class="nm">' + esc(name.toUpperCase()) + '</span>' +
        (slot ? '<span class="slot mono">' + slot + '</span>' : '');
      ui.menu.appendChild(opt);
    });
  }

  function openMenu() {
    buildMenu();
    ui.menu.hidden = false;
    ui.chip.setAttribute('aria-expanded', 'true');
    const current = ui.menu.querySelector('.opt.on') || ui.menu.querySelector('.opt');
    if (current) current.classList.add('cursor');
    markCursor();
  }

  // 4.26: the row the cursor is on is the one the menu announces
  function markCursor() {
    const at = ui.menu.querySelector('.opt.cursor');
    if (at) ui.menu.setAttribute('aria-activedescendant', at.id);
    else ui.menu.removeAttribute('aria-activedescendant');
  }

  function closeMenu() {
    ui.menu.hidden = true;
    ui.chip.setAttribute('aria-expanded', 'false');
    ui.menu.removeAttribute('aria-activedescendant');
    ui.menu.querySelectorAll('.cursor').forEach((n) => n.classList.remove('cursor'));
  }

  function chooseModel(name) {
    if (!name) return;
    store.settings.model = name;
    store.current.model = name;
    saveStore(true);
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

  async function streamChat(sentModel, onDelta, signal) {
    const p = store.current.params || {};
    const options = {};
    if (typeof p.temp === 'number') options.temperature = p.temp;
    if (typeof p.ctx === 'number') options.num_ctx = p.ctx;
    if (typeof p.seed === 'number') options.seed = p.seed;
    if (typeof p.max === 'number') options.num_predict = p.max;

    const history = messages()
      .filter((m) => !m.error && !m.retried && m.content)
      .map((m) => ({ role: m.role, content: m.content, images: m.images }));
    const system = store.current.system;
    const payload = {
      model: sentModel,
      messages: system ? [{ role: 'system', content: system }, ...history] : history,
      stream: true
    };
    if (Object.prototype.hasOwnProperty.call(p, 'think')) payload.think = p.think;
    if (Object.keys(options).length) payload.options = options;
    if (typeof S.keepAlive !== 'undefined' && S.keepAlive !== null) payload.keep_alive = S.keepAlive;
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
        if (event.done) {
          // the numbers the last frame carries, kept rather than thrown away
          if (event.prompt_eval_count) S.lastPrompt = event.prompt_eval_count;
          if (event.prompt_eval_cached_count) S.lastCached = event.prompt_eval_cached_count;
          if (event.eval_count && event.eval_duration) S.lastSpeed = (event.eval_count / event.eval_duration) * 1e9;
          return;
        }
      }
    }
  }

  const chatById = (id) =>
    store.current.id === id ? store.current : store.history.find((c) => c.id === id) || null;

  async function runChat(opts) {
    const append = !!(opts && opts.append);
    if (S.streaming) return;
    if (!model()) {
      openMenu();
      return;
    }

    // 143: the reply belongs to the chat that asked for it, by identity, not by position
    const chatId = store.current.id;
    const sentModel = model();

    S.streaming = true;
    S.stopped = false;
    S.abort = new AbortController();
    paintConnection();
    setSendIcon(true);

    const turn = assistantNode('', { streaming: true });
    turn.setAttribute('aria-live', 'off');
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
      await streamChat(sentModel, (chunk) => {
        text += chunk;
        if (!frame) frame = requestAnimationFrame(paint);
      }, S.abort.signal);
    } catch (err) {
      if (err && err.name === 'AbortError') {
        S.stopped = true; // 150: a stopped reply is its own state, not a finished one
      } else {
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
      turn.removeAttribute('aria-live');
      announce(text || failure || '');
      if (S.stopped && text) {
        const mark = document.createElement('div');
        mark.className = 'mark mono';
        mark.textContent = 'STOPPED';
        turn.appendChild(mark);
      }
      turn.appendChild(actsNode(null, true));

      const target = chatById(chatId);
      if (target) {
        const tail = target.messages[target.messages.length - 1];
        if (append && tail && tail.role === 'assistant' && !failure && text) {
          tail.content += text;
          delete tail.continued;
          if (target === store.current) {
            turn.dataset.idx = String(target.messages.length - 1);
            turn.remove(); // the grown message is rendered by the rebuild below
            renderThread();
          }
        } else {
          const record = { role: 'assistant', content: text || failure || '', model: sentModel };
          if (!text && failure) record.error = true;
          if (S.stopped && text) record.stopped = true;
          if (text || failure) target.messages.push(record);
          if (target === store.current) turn.dataset.idx = String(target.messages.length - 1);
        }
      }
      saveStore(true);

      S.streaming = false;
      S.stopped = false;
      S.abort = null;
      setSendIcon(false);
      paintConnection();
      refreshActs();
      if (S.stick) ui.thread.scrollTop = ui.thread.scrollHeight;
      drainQueue();
    }
  }

  // 6.20: the finished reply is spoken once, by a region that does not repaint
  function announce(text) {
    if (!text || !ui.live) return;
    ui.live.textContent = '';
    setTimeout(() => {
      ui.live.textContent = text.length > 600 ? text.slice(0, 600) + '…' : text;
    }, 40);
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
    if (text.startsWith('/') && runSlash()) return;
    // 1.10 / 147: never drop a sentence he has already written
    if (S.streaming || !S.checked || !S.online) {
      queueMessage(text);
      if (!S.checked) paintPicker();
      return;
    }
    const pending = { role: 'user', content: text };
    if (S.image) {
      pending.images = [S.image];
      S.image = null;
      S.imageName = '';
      paintAttach();
    applyType();
    applyDim();
    }
    messages().push(pending);
    saveStore(true);
    ui.thread.appendChild(userNode(text, messages().length - 1));
    ui.input.value = '';
    grow();
    stick();
    runChat();
  }

  function paintAttach() {
    ui.attach.hidden = !S.image;
    if (S.image) ui.attachname.textContent = 'IMAGE · ' + (S.imageName || 'pasted').toUpperCase();
  }

  function takeFile(file) {
    if (!file) return;
    if (!/^image\//.test(file.type)) return;
    const reader = new FileReader();
    reader.onload = () => {
      const data = String(reader.result || '');
      S.image = data.slice(data.indexOf(',') + 1);
      S.imageName = file.name || 'pasted image';
      paintAttach();
    applyType();
    applyDim();
      ui.input.focus();
    };
    reader.readAsDataURL(file);
  }

  function queueMessage(text) {
    S.queued = text;
    ui.input.value = '';
    grow();
    paintQueue();
  }

  function paintQueue() {
    if (!ui.queued) return;
    ui.queued.hidden = !S.queued;
    if (S.queued) ui.queuedtext.textContent = S.queued;
  }

  function drainQueue() {
    if (!S.queued || S.streaming || !S.online || !S.checked) return;
    const next = S.queued;
    S.queued = '';
    paintQueue();
    ui.input.value = next;
    grow();
    submit();
  }

  function stopStream() {
    if (S.abort) S.abort.abort();
  }

  // 6.2: ask the model to keep going from where it stopped
  async function continueLast() {
    if (S.streaming) return;
    const list = messages();
    if (!list.length || list[list.length - 1].role !== 'assistant') return;
    if (!model()) return openMenu();
    const last = list[list.length - 1];
    last.continued = true;
    runChat({ append: true });
  }

  function retryLast() {
    if (S.streaming) return;
    const list = messages();
    if (!list.length) return;
    // 150: an incomplete reply is dropped; a complete one is kept and replaced
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].role !== 'assistant') break;
      if (list[i].stopped || list[i].error) list.splice(i, 1);
      else list[i].retried = true;
    }
    const lastUser = list.map((m) => m.role).lastIndexOf('user');
    if (lastUser === -1) return;
    saveStore(true);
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
        system: store.current.system,
        params: store.current.params,
        scroll: ui.thread.scrollTop,
        messages: store.current.messages.slice()
      });
      store.history = store.history.slice(0, MAX_HISTORY);
    }
    store.current = blankChat(model());
    saveStore(true);
    ui.thread.innerHTML = '';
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


  /* ---------------- one registry, every surface ---------------- */

  function transcript() {
    return messages()
      .map((m) => (m.role === 'user' ? '## ' : '') + m.content)
      .join('\n\n');
  }

  function clearThread() {
    if (S.streaming) return;
    store.current.messages = [];
    saveStore(true);
    renderThread();
    ui.input.focus();
  }

  function exportChat() {
    const first = messages().find((m) => m.role === 'user');
    const title = (first ? first.content : 'localchat').slice(0, 60).replace(/[\\/:*?"<>|]+/g, ' ').trim();
    const body = '# ' + title + '\n\n' + transcript() + '\n';
    const blob = new Blob([body], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const d = new Date();
    const stamp = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    a.href = url;
    a.download = 'localchat-' + stamp + '.md';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  // 9.3: type size in steps, remembered
  function setType(step) {
    const v = Math.max(-2, Math.min(4, step));
    store.settings.type = v;
    saveStore(true);
    applyType();
    flashNote('TYPE ' + (v === 0 ? 'NORMAL' : (v > 0 ? '+' + v : String(v))));
  }

  function stepType(delta) {
    setType((store.settings.type || 0) + delta);
  }

  function applyType() {
    document.documentElement.style.setProperty('--tscale', String(1 + (store.settings.type || 0) * 0.06));
  }

  // 9.7: the night dimmer, in steps below normal
  function stepDim(delta) {
    const v = ((store.settings.dim || 0) + delta + 4) % 4;
    store.settings.dim = v;
    saveStore(true);
    applyDim();
    flashNote(v === 0 ? 'NO DIM' : 'DIM ' + v);
  }

  function applyDim() {
    ui.dim.style.opacity = String((store.settings.dim || 0) * 0.14);
  }

  // 2.6: nine slots, pinned once, then a single chord
  function pinSlot() {
    const m = model();
    if (!m) return openMenu();
    const slots = store.settings.slots || (store.settings.slots = {});
    const used = Object.keys(slots).map(Number);
    let slot = 1;
    while (slot <= 9 && used.includes(slot) && slots[slot] !== m) slot += 1;
    if (slot > 9) slot = 1;
    slots[slot] = m;
    saveStore(true);
    if (ui.menu.hidden === false) buildMenu();
    flashNote('PINNED ' + m.toUpperCase() + ' TO ' + slot);
  }

  function useSlot(n) {
    const slots = store.settings.slots || {};
    const name = slots[n];
    if (!name) {
      flashNote('SLOT ' + n + ' IS EMPTY');
      return;
    }
    if (S.models.length && !S.models.includes(name)) {
      flashNote('SLOT ' + n + ' IS NOT INSTALLED');
      return;
    }
    chooseModel(name);
    flashNote('SLOT ' + n + ' · ' + name.toUpperCase());
  }

  // 4.8: keep it warm, or let it go
  async function modelLife(keep) {
    const m = model();
    if (!m) return openMenu();
    try {
      await fetch(OLLAMA + '/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: m, keep_alive: keep, stream: false })
      });
      flashNote(keep === 0 ? 'MODEL UNLOADED' : 'MODEL KEPT WARM');
      setTimeout(fetchLoaded, 600);
    } catch (err) {
      flashNote('COULD NOT REACH OLLAMA');
    }
  }

  // 3.6: a copy of a chat, to carry on with a different model
  function duplicateChat(id) {
    const source = chatById(id);
    if (!source) return;
    const copy = {
      id: Math.random().toString(36).slice(2) + Date.now().toString(36),
      created: Date.now(),
      model: source.model,
      system: source.system || '',
      params: Object.assign({}, source.params || {}),
      title: (source.title || chatTitle(source)) + ' copy',
      messages: source.messages.map((m) => Object.assign({}, m))
    };
    store.history.unshift(copy);
    store.history = store.history.slice(0, MAX_HISTORY);
    saveStore(true);
    if (!ui.drawer.hidden) paintDrawer();
    flashNote('CHAT DUPLICATED');
  }

  /* the drawer's right-click menu */
  let ctxId = null;
  function openCtx(x, y, id) {
    ctxId = id;
    ui.ctx.innerHTML =
      '<button class="ctxrow" data-act="dup">DUPLICATE</button>' +
      '<button class="ctxrow" data-act="ren">RENAME</button>' +
      '<button class="ctxrow" data-act="del">DELETE</button>';
    ui.ctx.style.left = Math.min(x, window.innerWidth - 150) + 'px';
    ui.ctx.style.top = Math.min(y, window.innerHeight - 110) + 'px';
    ui.ctx.hidden = false;
  }

  function closeCtx() {
    ui.ctx.hidden = true;
    ctxId = null;
  }

  function toggleFocus() {
    document.body.classList.toggle('focus');
  }

  const COMMANDS = [
    { id: 'new', title: 'New chat', keys: 'ctrl k', run: () => newChat() },
    { id: 'drawer', title: 'Open history', keys: 'ctrl h', run: () => toggleDrawer() },
    { id: 'palette', title: 'Command palette', keys: 'ctrl /', run: () => openPalette() },
    { id: 'keys', title: 'Keyboard shortcuts', keys: '?', run: () => openKeys() },
    { id: 'model', title: 'Switch model', keys: 'ctrl m', run: () => { refreshModelsSoon(); openMenu(); } },
    { id: 'params', title: 'Parameters for this chat', keys: 'ctrl ,', run: () => openSheet() },
    { id: 'find', title: 'Search every chat', keys: 'ctrl f', run: () => openSearch('') },
    { id: 'focus', title: 'Focus mode', keys: 'ctrl shift f', run: () => toggleFocus() },
    { id: 'export', title: 'Export this chat', keys: 'ctrl e', run: () => exportChat() },
    { id: 'copyall', title: 'Copy the whole thread', keys: 'ctrl shift c', run: () => copyText(transcript()) },
    { id: 'print', title: 'Print', keys: 'ctrl p', run: () => window.print() },
    { id: 'continue', title: 'Continue the last reply', keys: 'ctrl enter', run: () => continueLast() },
    { id: 'switch', title: 'Quick switch', keys: 'ctrl shift k', run: () => openSwitcher() },
    { id: 'jump', title: 'Jump to a turn', keys: 'ctrl g', run: () => openJump() },
    { id: 'last', title: 'Open the last chat', keys: 'ctrl shift o', run: () => openLastChat() },
    { id: 'typeup', title: 'Type size up', keys: 'ctrl =', run: () => stepType(1) },
    { id: 'typedown', title: 'Type size down', keys: 'ctrl -', run: () => stepType(-1) },
    { id: 'typereset', title: 'Reset type size', keys: 'ctrl 0', run: () => setType(0) },
    { id: 'dim', title: 'Dim the page', keys: 'ctrl shift down', run: () => stepDim(1) },
    { id: 'slots', title: 'Switch to a slotted model (Ctrl 1-9)', keys: 'ctrl 1', run: () => useSlot(1) },
    { id: 'pin', title: 'Pin this model to a slot', keys: '', run: () => pinSlot() },
    { id: 'warm', title: 'Warm the model', keys: '', run: () => modelLife(-1) },
    { id: 'unload', title: 'Unload the model', keys: '', run: () => modelLife(0) },
    { id: 'clear', title: 'Clear the thread', keys: '', run: () => clearThread() }
  ];

  const chordOf = (event) => [
    event.ctrlKey || event.metaKey ? 'ctrl' : '',
    event.ctrlKey || event.metaKey ? (event.shiftKey ? 'shift' : '') : '',
    event.key.toLowerCase().replace('arrow', '')
  ].filter(Boolean).join(' ');

  function fuzzy(command, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return 0;
    const t = command.title.toLowerCase();
    let at = 0;
    let first = -1;
    for (const ch of q) {
      at = t.indexOf(ch, at);
      if (at === -1) return -1;
      if (first === -1) first = at;
      at += 1;
    }
    // earlier first match wins; a run of matches beats a scatter
    return first * 100 + (at - first - q.length);
  }

  /* ---------------- the history drawer (3.1) ---------------- */

  const DAY = 864e5;
  function dayLabel(ts) {
    const d = new Date(ts);
    const now = new Date();
    const mid = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const n = Math.round((mid(now) - mid(d)) / DAY);
    if (n === 0) return 'TODAY';
    if (n === 1) return 'YESTERDAY';
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }).toUpperCase();
  }

  function paintDrawer() {
    const rows = [];
    const all = store.history.slice();
    const cur = {
      id: store.current.id,
      created: store.current.created,
      model: store.current.model,
      messages: store.current.messages
    };
    if (cur.messages.length) all.unshift(cur);
    if (!all.length) {
      ui.drawer.innerHTML = '<div class="dh">NO SAVED CHATS YET</div>';
      return;
    }
    let lastDay = null;
    all.forEach((chat) => {
      const day = dayLabel(chat.created);
      if (day !== lastDay) {
        rows.push('<div class="dh">' + day + '</div>');
        lastDay = day;
      }
      const first = chat.messages.find((m) => m.role === 'user') || chat.messages[0];
      const title = (chat.title || (first && first.content) || 'empty chat').replace(/\s+/g, ' ').slice(0, 46);
      rows.push(
        '<div class="dr' + (chat.id === store.current.id ? ' on' : '') + '" data-id="' + chat.id +
        '"><span class="dt">' + esc(title) + '</span><span class="m">' + esc((chat.model || '').toUpperCase()) + '</span></div>'
      );
    });
    ui.drawer.innerHTML = rows.join('');
    drawerSel = 0;
    markDrawerSel();
  }

  let drawerSel = 0;
  const drawerRows = () => Array.from(ui.drawer.querySelectorAll('.dr'));

  function markDrawerSel() {
    drawerRows().forEach((row, i) => row.classList.toggle('sel', i === drawerSel));
  }

  // 3.1: delete, with five seconds to take it back
  let undoTimer = 0;
  function deleteChat(id) {
    if (id === store.current.id) {
      flashNote('THAT IS THE CHAT YOU ARE IN');
      return;
    }
    const at = store.history.findIndex((c) => c.id === id);
    if (at === -1) return;
    const [gone] = store.history.splice(at, 1);
    saveStore(true);
    paintDrawer();
    ui.undotext.textContent = 'CHAT DELETED';
    ui.undo.hidden = false;
    clearTimeout(undoTimer);
    const put = () => {
      store.history.splice(at, 0, gone);
      store.history = store.history.slice(0, MAX_HISTORY);
      saveStore(true);
      paintDrawer();
    };
    ui.undobtn.onclick = () => {
      put();
      ui.undo.hidden = true;
      clearTimeout(undoTimer);
    };
    undoTimer = setTimeout(() => {
      ui.undo.hidden = true;
    }, 5000);
  }

  // 3.2: double-click to rename
  function startRename(row) {
    const id = row.dataset.id;
    const chat = chatById(id);
    if (!chat) return;
    const span = row.querySelector('.dt');
    const input = document.createElement('input');
    input.className = 'rename mono';
    input.value = span.textContent;
    span.replaceWith(input);
    input.focus();
    input.select();
    const done = (save) => {
      if (save && input.value.trim()) chat.title = input.value.trim().slice(0, 60);
      saveStore(true);
      paintDrawer();
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        done(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        done(false);
      }
      event.stopPropagation();
    });
    input.addEventListener('blur', () => done(true));
  }

  function openChat(id) {
    if (id === store.current.id) return;
    if (store.current.messages.length) {
      store.history.unshift({
        id: store.current.id,
        created: store.current.created,
        model: store.current.model,
        system: store.current.system,
        params: store.current.params,
        scroll: ui.thread.scrollTop,
        messages: store.current.messages.slice()
      });
    }
    const i = store.history.findIndex((c) => c.id === id);
    if (i === -1) return;
    store.current = store.history.splice(i, 1)[0];
    store.history = store.history.slice(0, MAX_HISTORY);
    S.restoreScroll = typeof store.current.scroll === 'number' ? store.current.scroll : null;
    saveStore(true);
    renderThread();
    paintDrawer();
    paintPicker();
  }

  function toggleDrawer() {
    const opening = ui.drawer.hidden;
    ui.drawer.hidden = !opening;
    if (opening) {
      paintDrawer();
      ui.drawer.scrollTop = 0;
    }
  }

  /* ---------------- the palette (2.1) ---------------- */

  let palRows = [];
  let palHits = [];
  let palAt = 0;
  let palMode = 'commands';

  // 3.5: forty chats and five megabytes are both finite, so both are counted
  function storeLine() {
    let bytes = 0;
    try {
      bytes = JSON.stringify(store).length;
    } catch (err) {
      bytes = 0;
    }
    const chats = store.history.length + (store.current.messages.length ? 1 : 0);
    return chats + ' OF ' + MAX_HISTORY + ' CHATS · ' + (bytes / 1048576).toFixed(1) + ' MB OF 5 MB';
  }

  function chatTitle(chat) {
    const first = chat.messages.find((m) => m.role === 'user');
    return ((first && first.content) || 'empty chat').replace(/\s+/g, ' ').slice(0, 46);
  }

  function searchAll(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const chats = [store.current, ...store.history];
    const hits = [];
    chats.forEach((chat) => {
      chat.messages.forEach((m, i) => {
        const at = m.content.toLowerCase().indexOf(q);
        if (at === -1) return;
        const from = Math.max(0, at - 34);
        hits.push({
          chatId: chat.id,
          index: i,
          role: m.role,
          title: chatTitle(chat),
          snippet: (from ? '…' : '') + m.content.slice(from, at + q.length + 60).replace(/\s+/g, ' ')
        });
      });
    });
    return hits.slice(0, 24);
  }

  function paintPalette() {
    const query = ui.palinput.value;
    if (palMode === 'chats') {
      const q = query.trim().toLowerCase();
      palHits = [store.current, ...store.history]
        .filter((c) => c.messages.length)
        .filter((c) => !q || chatTitle(c).toLowerCase().includes(q))
        .slice(0, 24)
        .map((c) => ({ chatId: c.id, title: chatTitle(c), model: c.model || '' }));
      if (palAt >= palHits.length) palAt = 0;
      ui.palrows.innerHTML = palHits
        .map((h, i) =>
          '<button class="palrow mono' + (i === palAt ? ' cursor' : '') + '" data-i="' + i + '">' +
          '<span class="t">' + esc(h.title) + '</span><span class="k">' + esc((h.model || '').toUpperCase()) +
          '</span></button>'
        )
        .join('');
      const n = palHits.length;
      ui.palfoot.textContent = (n === 1 ? '1 CHAT' : n + ' CHATS') + ' · ↑↓ MOVE · ENTER OPEN';
      return;
    }
    if (palMode === 'jump') {
      const n = messages().length;
      ui.palrows.innerHTML = '<div class="palfoot mono">' + n + ' TURNS IN THIS CHAT</div>';
      ui.palfoot.textContent = 'TYPE A NUMBER · ENTER TO JUMP';
      palHits = [];
      return;
    }
    if (palMode === 'search') {
      palHits = searchAll(query);
      if (palAt >= palHits.length) palAt = 0;
      ui.palrows.innerHTML = palHits
        .map((h, i) =>
          '<button class="palrow mono' + (i === palAt ? ' cursor' : '') + '" data-i="' + i + '">' +
          '<span class="t">' + esc(h.snippet) + '</span><span class="k">' + esc(h.role === 'user' ? 'YOU' : 'AI') +
          '</span></button>'
        )
        .join('');
      const n = palHits.length;
      ui.palfoot.textContent = (n === 1 ? '1 MESSAGE' : n + ' MESSAGES') + ' · ↑↓ MOVE · ENTER OPEN';
      return;
    }
    const scored = COMMANDS.map((c) => ({ c, score: fuzzy(c, query) })).filter((r) => r.score >= 0);
    scored.sort((a, b) => a.score - b.score);
    palRows = scored.map((r) => r.c);
    if (palAt >= palRows.length) palAt = 0;
    ui.palrows.innerHTML = palRows
      .map((c, i) =>
        '<button class="palrow mono' + (i === palAt ? ' cursor' : '') + '" data-id="' + c.id + '">' +
        '<span class="t">' + esc(c.title) + '</span><span class="k">' + esc(c.keys.toUpperCase()) + '</span></button>'
      )
      .join('');
    const n = palRows.length;
    ui.palfoot.textContent = (n === 1 ? '1 MATCH' : n + ' MATCHES') + ' · ↑↓ MOVE · ENTER RUN · ' + storeLine();
  }

  function openPalette() {
    palMode = 'commands';
    ui.palinput.placeholder = 'TYPE A COMMAND';
    ui.palette.hidden = false;
    document.body.classList.add('pal-open');
    ui.palinput.value = '';
    palAt = 0;
    paintPalette();
    ui.palinput.focus();
  }

  // 2.2: the same overlay, chats instead of actions
  function openSwitcher() {
    palMode = 'chats';
    ui.palinput.placeholder = 'SWITCH CHAT';
    ui.palette.hidden = false;
    document.body.classList.add('pal-open');
    ui.palinput.value = '';
    palAt = 0;
    paintPalette();
    ui.palinput.focus();
  }

  // 2.7: one mono field, a number, and that turn is under the bar
  function openJump() {
    palMode = 'jump';
    ui.palinput.placeholder = 'TURN NUMBER';
    ui.palette.hidden = false;
    document.body.classList.add('pal-open');
    ui.palinput.value = '';
    palAt = 0;
    paintPalette();
    ui.palinput.focus();
  }

  function openLastChat() {
    const last = store.history[0];
    if (last) {
      openChat(last.id);
      return;
    }
    if (store.current.messages.length) flashNote('THIS IS THE ONLY CHAT');
  }

  function openSearch(query) {
    palMode = 'search';
    ui.palinput.placeholder = 'SEARCH EVERY CHAT';
    ui.palette.hidden = false;
    document.body.classList.add('pal-open');
    ui.palinput.value = query || '';
    palAt = 0;
    paintPalette();
    ui.palinput.focus();
  }

  function closePalette() {
    ui.palette.hidden = true;
    document.body.classList.remove('pal-open');
    ui.input.focus();
  }

  function runPaletteRow() {
    if (palMode === 'jump') {
      const n = parseInt(ui.palinput.value, 10);
      if (!n) return;
      closePalette();
      focusTurnAt(Math.min(n - 1, messages().length - 1));
      flashTurn(Math.min(n - 1, messages().length - 1));
      return;
    }
    if (palMode === 'chats') {
      const hit = palHits[palAt];
      if (!hit) return;
      closePalette();
      openChat(hit.chatId);
      return;
    }
    if (palMode === 'search') {
      const hit = palHits[palAt];
      if (!hit) return;
      closePalette();
      openChat(hit.chatId);
      setTimeout(() => flashTurn(hit.index), 60);
      return;
    }
    const cmd = palRows[palAt];
    if (!cmd) return;
    closePalette();
    cmd.run();
  }

  function flashTurn(index) {
    const node = ui.thread.querySelector('.turn[data-idx="' + index + '"]');
    if (!node) return;
    node.scrollIntoView({ block: 'center' });
    node.classList.add('hit');
    setTimeout(() => node.classList.remove('hit'), 1300);
  }

  /* ---------------- the keys sheet (2.3) ---------------- */

  function openKeys() {
    const rows = COMMANDS.filter((c) => c.keys)
      .slice()
      .sort((a, b) => a.keys.localeCompare(b.keys))
      .map((c) =>
        '<div class="keyrow"><span class="kk mono">' + esc(c.keys.toUpperCase()) +
        '</span><span class="kd">' + esc(c.title) + '</span></div>'
      )
      .join('');
    ui.keysgrid.innerHTML = rows;
    ui.keysSheet.hidden = false;
  }

  function closeKeys() {
    ui.keysSheet.hidden = true;
  }


  /* ---------------- slash commands (1.1) ---------------- */

  const SLASH = [
    { word: 'model', hint: 'switch model', arg: 'name', run: (a) => runModelArg(a) },
    { word: 'params', hint: 'parameters for this chat', run: () => openSheet() },
    { word: 'think', hint: 'off, low, medium, high', arg: 'level', run: (a) => setThink(a) },
    { word: 'system', hint: 'set the system prompt, empty clears', arg: 'text', run: (a) => setSystem(a) },
    { word: 'clear', hint: 'clear the thread', run: () => clearThread() },
    { word: 'export', hint: 'write this chat as markdown', run: () => exportChat() },
    { word: 'search', hint: 'search every chat', arg: 'query', run: (a) => openSearch(a) },
    { word: 'stop', hint: 'stop the reply', run: () => stopStream() },
    { word: 'tokens', hint: 'counts for the last exchange', run: () => showTokens() }
  ];

  let slashRows = [];
  let slashAt = 0;

  function slashQuery() {
    const v = ui.input.value;
    if (!v.startsWith('/')) return null;
    return v.slice(1);
  }

  function paintSlash() {
    const q = slashQuery();
    if (q === null || /\s/.test(q)) {
      ui.slash.hidden = true;
      return;
    }
    slashRows = SLASH.filter((c) => !q || c.word.startsWith(q.toLowerCase()));
    if (slashAt >= slashRows.length) slashAt = 0;
    if (!slashRows.length) {
      ui.slash.hidden = true;
      return;
    }
    ui.slash.innerHTML = slashRows
      .map((c, i) =>
        '<button class="slashrow mono' + (i === slashAt ? ' cursor' : '') + '" data-word="' + c.word + '">' +
        '<span class="sw">/' + c.word + '</span><span class="sh">' + esc(c.hint) + '</span></button>'
      )
      .join('');
    ui.slash.hidden = false;
  }

  function runSlash() {
    const raw = ui.input.value.trim();
    if (!raw.startsWith('/')) return false;
    const parts = raw.slice(1).split(/\s+/);
    const word = parts[0].toLowerCase();
    const arg = raw.slice(1 + parts[0].length).trim();
    const cmd = SLASH.find((c) => c.word === word);
    if (!cmd) return false;
    ui.input.value = '';
    grow();
    ui.slash.hidden = true;
    cmd.run(arg);
    return true;
  }

  function runModelArg(arg) {
    if (!arg) return openMenu();
    const hit = S.models.find((m) => m === arg) || S.models.find((m) => m.startsWith(arg));
    if (hit) chooseModel(hit);
  }

  function setThink(level) {
    const v = (level || '').toLowerCase();
    if (!['off', 'low', 'medium', 'high'].includes(v)) return;
    store.current.params = store.current.params || {};
    store.current.params.think = v === 'off' ? false : v;
    saveStore(true);
    paintSheetMark();
    flashNote('REASONING ' + v.toUpperCase());
  }

  function setSystem(text) {
    store.current.system = text || '';
    saveStore(true);
    paintSheetMark();
    flashNote(text ? 'SYSTEM PROMPT SET' : 'SYSTEM PROMPT CLEARED');
  }

  function showTokens() {
    const bits = [];
    if (S.lastPrompt) bits.push('PROMPT ' + S.lastPrompt);
    if (S.lastCached) bits.push('CACHED ' + S.lastCached);
    if (S.lastSpeed) bits.push(Math.round(S.lastSpeed) + ' TOK/S');
    flashNote(bits.length ? bits.join(' · ') : 'NO COUNTS YET');
  }

  // one hairline line in the thread, then gone
  function flashNote(text) {
    const row = document.createElement('div');
    row.className = 'note mono';
    row.textContent = text;
    ui.thread.appendChild(row);
    if (S.stick) ui.thread.scrollTop = ui.thread.scrollHeight;
    setTimeout(() => row.remove(), 4000);
  }

  /* ---------------- parameters sheet (4.2) ---------------- */

  const PARAMS = [
    { key: 'temp', label: 'TEMPERATURE', min: 0, max: 2, step: 0.05, show: (v) => Number(v).toFixed(2) },
    { key: 'top_p', label: 'TOP P', min: 0, max: 1, step: 0.05, show: (v) => Number(v).toFixed(2) },
    { key: 'ctx', label: 'CONTEXT', min: 512, max: 32768, step: 512, show: (v) => Math.round(v / 1024) + 'k' },
    { key: 'max', label: 'MAX TOKENS', min: 128, max: 8192, step: 128, show: (v) => String(Math.round(v)) },
    { key: 'seed', label: 'SEED', text: true, show: (v) => (v === '' || v == null ? 'RAND' : String(v)) }
  ];

  function paramDefaults(key) {
    return { temp: 0.8, top_p: 0.9, ctx: 8192, max: 2048, seed: '' }[key];
  }

  function paintSheet() {
    const p = store.current.params || {};
    ui.sheetrows.innerHTML = PARAMS.map((spec) => {
      const raw = typeof p[spec.key] === 'undefined' ? paramDefaults(spec.key) : p[spec.key];
      if (spec.text) {
        return '<div class="prow"><span class="pl mono">' + spec.label +
          '</span><input class="pseed mono" data-key="' + spec.key + '" type="text" inputmode="numeric" value="' +
          esc(raw === '' ? '' : String(raw)) + '" placeholder="RAND"></div>';
      }
      return '<div class="prow"><span class="pl mono">' + spec.label +
        '</span><input class="prange" data-key="' + spec.key + '" type="range" min="' + spec.min + '" max="' + spec.max +
        '" step="' + spec.step + '" value="' + Number(raw) + '">' +
        '<span class="pv mono" id="pv-' + spec.key + '">' + spec.show(raw) + '</span></div>';
    }).join('');
    paintSheetMark();
  }

  function paintSheetMark() {
    const p = store.current.params || {};
    const bits = [];
    if (typeof p.temp === 'number') bits.push('T ' + Number(p.temp).toFixed(2).replace(/0$/, ''));
    if (p.think === false) bits.push('NO THINK');
    else if (typeof p.think === 'string') bits.push(String(p.think).toUpperCase());
    if (store.current.system) bits.push('SYS');
    ui.sheetmark.textContent = bits.join(' · ');
  }

  function openSheet() {
    paintSheet();
    ui.sheet.hidden = false;
    ui.sheetrows.querySelector('input')?.focus();
  }

  function closeSheet() {
    ui.sheet.hidden = true;
    ui.input.focus();
  }

  function setParam(key, value) {
    store.current.params = store.current.params || {};
    if (value === '' || value === null || typeof value === 'undefined') delete store.current.params[key];
    else store.current.params[key] = value;
    saveStore(true);
    paintSheetMark();
  }

  /* ---------------- wiring ---------------- */

  let scrollTimer = 0;
  ui.thread.addEventListener('scroll', () => {
    S.stick = nearBottom();
    ui.thread.classList.toggle('faded', ui.thread.scrollTop > 6);
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      const chat = chatById(store.current.id);
      if (chat) chat.scroll = ui.thread.scrollTop;
      saveStore();
    }, 400);
  });

  ui.thread.addEventListener('click', (event) => {
    const copyBtn = event.target.closest('[data-copy]');
    if (copyBtn) {
      // 148: the store holds the reply as it was written; the DOM holds the rendering
      const turn = copyBtn.closest('.turn');
      const idx = turn && turn.dataset.idx;
      const msg = idx != null ? messages()[Number(idx)] : null;
      const fallback = turn ? turn.querySelector('.bub') || turn.querySelector('.body') : null;
      copyText(msg ? msg.content : fallback ? fallback.textContent : '', copyBtn);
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
    // Up in an empty bar brings the last thing he said back for editing
    if (event.key === 'ArrowUp' && !ui.input.value.trim() && ui.slash.hidden) {
      const list = messages();
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].role === 'user') {
          event.preventDefault();
          ui.input.value = list[i].content;
          grow();
          return;
        }
      }
    }
    if (!ui.slash.hidden) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const n = slashRows.length;
        if (n) {
          slashAt = event.key === 'ArrowDown' ? (slashAt + 1) % n : (slashAt - 1 + n) % n;
          paintSlash();
        }
        return;
      }
      if ((event.key === 'Tab' || event.key === 'Enter') && slashRows[slashAt]) {
        const word = slashRows[slashAt].word;
        const cmd = SLASH.find((c) => c.word === word);
        if (event.key === 'Tab' || (cmd && cmd.arg)) {
          event.preventDefault();
          ui.input.value = '/' + word + ' ';
          grow();
          ui.slash.hidden = true;
          return;
        }
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submit();
    }
  });

  ui.chip.addEventListener('click', (event) => {
    event.stopPropagation();
    if (ui.menu.hidden) {
      refreshModelsSoon();
      openMenu();
    } else closeMenu();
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

  ui.ohcopy.addEventListener('click', () => copyText(ui.ohcode.textContent, ui.ohcopy));

  // a single click opens; a double click renames, so the open waits to see which it is
  let rowClick = 0;
  ui.drawer.addEventListener('click', (event) => {
    const row = event.target.closest('.dr');
    if (!row || event.target.classList.contains('rename')) return;
    const id = row.dataset.id;
    clearTimeout(rowClick);
    rowClick = setTimeout(() => {
      openChat(id);
      if (!ui.drawer.hidden) toggleDrawer();
    }, 220);
  });

  ui.drawer.addEventListener('contextmenu', (event) => {
    const row = event.target.closest('.dr');
    if (!row) return;
    event.preventDefault();
    openCtx(event.clientX, event.clientY, row.dataset.id);
  });

  ui.ctx.addEventListener('click', (event) => {
    const btn = event.target.closest('.ctxrow');
    if (!btn || !ctxId) return;
    const id = ctxId;
    const act = btn.dataset.act;
    closeCtx();
    if (act === 'dup') duplicateChat(id);
    else if (act === 'del') deleteChat(id);
    else if (act === 'ren') {
      const row = drawerRows().find((r) => r.dataset.id === id);
      if (row) startRename(row);
    }
  });

  document.addEventListener('click', (event) => {
    if (!ui.ctx.hidden && !event.target.closest('#ctx')) closeCtx();
  });

  ui.drawer.addEventListener('dblclick', (event) => {
    const row = event.target.closest('.dr');
    if (!row) return;
    clearTimeout(rowClick);
    startRename(row);
  });

  ui.palinput.addEventListener('input', () => {
    palAt = 0;
    paintPalette();
  });

  ui.palrows.addEventListener('click', (event) => {
    const row = event.target.closest('.palrow');
    if (!row) return;
    if (palMode === 'search') {
      palAt = Number(row.dataset.i);
      runPaletteRow();
      return;
    }
    const at = palRows.findIndex((c) => c.id === row.dataset.id);
    if (at === -1) return;
    palAt = at;
    runPaletteRow();
  });

  // the bar's slash menu
  ui.input.addEventListener('input', paintSlash);

  ui.slash.addEventListener('click', (event) => {
    const row = event.target.closest('.slashrow');
    if (!row) return;
    ui.input.value = '/' + row.dataset.word + ' ';
    grow();
    ui.input.focus();
    ui.slash.hidden = true;
  });

  // the parameters sheet
  ui.sheetrows.addEventListener('input', (event) => {
    const el = event.target;
    const key = el.dataset.key;
    if (!key) return;
    const spec = PARAMS.find((x) => x.key === key);
    if (spec.text) {
      const v = el.value.replace(/[^0-9]/g, '');
      el.value = v;
      setParam(key, v === '' ? '' : Number(v));
      return;
    }
    setParam(key, Number(el.value));
    const out = document.getElementById('pv-' + key);
    if (out && spec) out.textContent = spec.show(Number(el.value));
  });

  ui.sheetreset.addEventListener('click', () => {
    store.current.params = {};
    store.current.system = '';
    saveStore(true);
    paintSheet();
    paintSheetMark();
  });

  ui.sheetclose.addEventListener('click', closeSheet);

  // 4.27: the retry beside the status is a real button
  ui.countretry.addEventListener('click', () => {
    ui.count.textContent = 'CHECKING…';
    fetchModels();
  });

  // 4.4: the meter appears while the bar has focus
  ui.input.addEventListener('focus', paintPicker);
  ui.input.addEventListener('blur', paintPicker);

  // 1.5: a paste or a drop is an attachment
  ui.input.addEventListener('paste', (event) => {
    const items = (event.clipboardData && event.clipboardData.files) || [];
    if (!items.length) return;
    event.preventDefault();
    takeFile(items[0]);
  });

  ['dragenter', 'dragover'].forEach((name) =>
    ui.bar.addEventListener(name, (event) => {
      event.preventDefault();
      ui.bar.classList.add('dropping');
    })
  );
  ['dragleave', 'drop'].forEach((name) =>
    ui.bar.addEventListener(name, (event) => {
      event.preventDefault();
      ui.bar.classList.remove('dropping');
    })
  );
  ui.bar.addEventListener('drop', (event) => {
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) takeFile(file);
  });

  ui.attachx.addEventListener('click', () => {
    S.image = null;
    S.imageName = '';
    paintAttach();
    applyType();
    applyDim();
    ui.input.focus();
  });

  ui.keysSheet.addEventListener('click', closeKeys);

  ui.oretry.addEventListener('click', () => {
    ui.count.textContent = 'CHECKING…';
    fetchModels();
  });

  ui.newchat.addEventListener('click', newChat);

  /* 149: the thread is one tab stop; arrows walk the turns inside it */
  function turnList() {
    return Array.from(ui.thread.querySelectorAll('.turn'));
  }

  function focusTurnAt(index) {
    const list = turnList();
    if (!list.length) return;
    const at = Math.max(0, Math.min(index, list.length - 1));
    list.forEach((node, i) => {
      node.classList.toggle('focus-turn', i === at);
      node.querySelectorAll('.acts button').forEach((btn) => {
        btn.tabIndex = i === at && !btn.classList.contains('gone') ? 0 : -1;
      });
    });
    const node = list[at];
    node.tabIndex = -1;
    node.focus({ preventScroll: true });
    const box = ui.thread.getBoundingClientRect();
    const r = node.getBoundingClientRect();
    if (r.top < box.top + 8) ui.thread.scrollTop -= box.top + 8 - r.top;
    else if (r.bottom > box.bottom - 8) ui.thread.scrollTop += r.bottom - box.bottom + 8;
  }

  function currentTurnIndex() {
    const list = turnList();
    const active = document.activeElement;
    return list.findIndex((n) => n === active || n.contains(active));
  }

  ui.thread.addEventListener('keydown', (event) => {
    const list = turnList();
    if (!list.length) return;
    const at = currentTurnIndex();
    const page = Math.max(80, ui.thread.clientHeight - 80);
    const go = (i) => { event.preventDefault(); focusTurnAt(i); };
    switch (event.key) {
      case 'ArrowDown': return go(at < 0 ? 0 : at + 1);
      case 'ArrowUp': return go(at < 0 ? list.length - 1 : at - 1);
      case 'PageDown': event.preventDefault(); ui.thread.scrollTop += page; return;
      case 'PageUp': event.preventDefault(); ui.thread.scrollTop -= page; return;
      case 'Home': return go(0);
      case 'End': return go(list.length - 1);
      default: return;
    }
  });

  document.addEventListener('click', (event) => {
    if (!ui.menu.hidden && !event.target.closest('.picker')) closeMenu();
  });

  document.addEventListener('keydown', (event) => {
    // the palette owns every key while it is open
    if (!ui.palette.hidden) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closePalette();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const count = palMode === 'search' ? palHits.length : palRows.length;
        if (count) {
          palAt = event.key === 'ArrowDown' ? (palAt + 1) % count : (palAt - 1 + count) % count;
          paintPalette();
        }
      } else if (event.key === 'Enter') {
        event.preventDefault();
        runPaletteRow();
      }
      return;
    }
    if (!ui.keysSheet.hidden && event.key !== 'Shift') {
      closeKeys();
      return;
    }
    if (!ui.drawer.hidden && !event.target.classList.contains('rename')) {
      const rows = drawerRows();
      if (event.key === 'Escape') {
        event.preventDefault();
        toggleDrawer();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (rows.length) {
          drawerSel = event.key === 'ArrowDown' ? (drawerSel + 1) % rows.length : (drawerSel - 1 + rows.length) % rows.length;
          markDrawerSel();
          rows[drawerSel].scrollIntoView({ block: 'nearest' });
        }
        return;
      }
      if (event.key === 'Enter' && rows[drawerSel]) {
        event.preventDefault();
        const id = rows[drawerSel].dataset.id;
        openChat(id);
        toggleDrawer();
        return;
      }
      if (event.key === 'Delete' && rows[drawerSel]) {
        event.preventDefault();
        deleteChat(rows[drawerSel].dataset.id);
        return;
      }
    }

    // one loop decides every chord
    const chord = chordOf(event);
    // 2.6: ctrl and a digit is a slot, and the digit decides which one
    const slot = chord.match(/^ctrl ([1-9])$/);
    if (slot) {
      event.preventDefault();
      useSlot(Number(slot[1]));
      return;
    }
    const hit = COMMANDS.find((c) => c.keys && c.keys === chord);
    if (hit) {
      event.preventDefault();
      hit.run();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      newChat();
      return;
    }
    const typing = event.target === ui.input || event.target === ui.palinput;
    if (event.key === 'F1' || (!typing && event.key === '?')) {
      event.preventDefault();
      openKeys();
      return;
    }
    if (event.key === 'Escape') {
      if (!ui.slash.hidden) {
        ui.slash.hidden = true;
        return;
      }
      if (!ui.sheet.hidden) {
        closeSheet();
        return;
      }
      if (S.image) {
        S.image = null;
        S.imageName = '';
        paintAttach();
    applyType();
    applyDim();
        return;
      }
      if (!ui.menu.hidden) closeMenu();
      else if (S.queued) {
        S.queued = '';
        paintQueue();
      } else if (S.streaming) stopStream();
      else if (document.activeElement && document.activeElement !== ui.input) ui.input.focus();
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
      markCursor();
      opts[next].scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && at >= 0) {
      event.preventDefault();
      chooseModel(opts[at].dataset.model);
    }
  });

  window.addEventListener('resize', () => {
    if (S.stick) ui.thread.scrollTop = ui.thread.scrollHeight;
  });

  // 146: coming back to the tab is a moment he is looking at the model list
  window.addEventListener('focus', refreshModelsSoon);

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      if (S.stick) ui.thread.scrollTop = ui.thread.scrollHeight;
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshModelsSoon();
  });

  window.addEventListener('storage', (event) => {
    if (event.key !== KEY || !event.newValue) return;
    let incoming = null;
    try {
      incoming = JSON.parse(event.newValue);
    } catch (err) {
      return;
    }
    if (!incoming || typeof incoming !== 'object') return;
    if ((incoming.rev || 0) <= (store.rev || 0)) return;
    mergeExternal(incoming);
  });

  /* ---------------- boot ---------------- */

  // the hint is a command he can paste, in the shell his machine actually has
  function allowCommand(origin) {
    const ua = navigator.userAgent || '';
    const plat = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
    if (/windows|win32|win64/i.test(ua) || /^win/i.test(plat)) return 'setx OLLAMA_ORIGINS "' + origin + '"';
    if (/macintosh|mac os|iphone|ipad/i.test(ua) || /^mac/i.test(plat)) return 'launchctl setenv OLLAMA_ORIGINS "' + origin + '"';
    return 'export OLLAMA_ORIGINS="' + origin + '"';
  }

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
    // 10.20: a copy opened from disk has no origin worth printing
    ui.ohint.hidden = !/^https?:/i.test(location.origin);
    paintAttach();
    applyType();
    applyDim();
    ui.ohcode.textContent = allowCommand(location.origin);
    grow();
    ui.input.focus();
    fetchModels();
  }

  boot();
})();
