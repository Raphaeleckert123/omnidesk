/*!
 * OmniDesk — widget de webchat.
 * Instalação: <script src="https://SUA-API/widget.js" data-channel="CHAVE_DO_CANAL" async></script>
 * Página de chat em tela cheia: acrescente data-mode="page" (veja chat.html).
 */
(function () {
  'use strict';
  var script = document.currentScript;
  if (!script) return;
  var BASE = new URL(script.src).origin;
  var CHANNEL = script.getAttribute('data-channel') || new URLSearchParams(location.search).get('channel');
  var PAGE = script.getAttribute('data-mode') === 'page';
  if (!CHANNEL || window.__omnideskLoaded) return;
  window.__omnideskLoaded = true;

  var STORE = 'omnidesk:' + CHANNEL;
  var state = { token: null, socket: null, ids: {}, open: false, color: '#2563eb', title: 'Atendimento' };
  try { state.token = JSON.parse(localStorage.getItem(STORE) || 'null'); } catch (e) {}

  // ---------- Interface (Shadow DOM isola o CSS do site do cliente) ----------
  var host = document.createElement('div');
  host.style.cssText = PAGE ? 'position:fixed;inset:0;' : 'position:fixed;bottom:20px;right:20px;z-index:2147483000;';
  if (PAGE) host.className = 'page';
  document.body.appendChild(host);
  var root = host.attachShadow({ mode: 'open' });
  root.innerHTML =
    '<style>' +
    ':host{all:initial;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}' +
    '*{box-sizing:border-box}' +
    '.launcher{width:60px;height:60px;border-radius:50%;border:0;color:#fff;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.25);display:flex;align-items:center;justify-content:center}' +
    '.launcher svg{width:28px;height:28px}' +
    '.panel{position:absolute;bottom:76px;right:0;width:360px;max-width:calc(100vw - 40px);height:520px;max-height:calc(100vh - 120px);background:#fff;border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.25);display:none;flex-direction:column;overflow:hidden}' +
    '.panel.open{display:flex}' +
    '.head{padding:16px;color:#fff;font-weight:600;font-size:15px;display:flex;justify-content:space-between;align-items:center}' +
    '.head button{background:none;border:0;color:#fff;font-size:22px;cursor:pointer;line-height:1}' +
    '.body{flex:1;overflow-y:auto;padding:14px;background:#f5f6f8;display:flex;flex-direction:column;gap:8px}' +
    '.msg{max-width:80%;padding:9px 12px;border-radius:14px;font-size:14px;line-height:1.4;white-space:pre-wrap;word-wrap:break-word}' +
    '.msg .who{font-size:11px;font-weight:600;opacity:.7;margin-bottom:2px}' +
    '.msg .time{font-size:10px;opacity:.6;margin-top:3px;text-align:right}' +
    '.in{align-self:flex-start;background:#fff;color:#111;border:1px solid #e5e7eb}' +
    '.out{align-self:flex-end;color:#fff}' +
    '.foot{display:flex;gap:8px;padding:10px;border-top:1px solid #e5e7eb;background:#fff}' +
    '.foot textarea{flex:1;resize:none;border:1px solid #d1d5db;border-radius:10px;padding:9px;font:inherit;font-size:14px;height:42px;outline:none}' +
    '.foot button,.form button{border:0;color:#fff;border-radius:10px;padding:0 16px;font-weight:600;cursor:pointer}' +
    '.form{padding:20px;display:flex;flex-direction:column;gap:10px;flex:1;background:#fff}' +
    '.form p{margin:0 0 6px;color:#374151;font-size:14px}' +
    '.form input{border:1px solid #d1d5db;border-radius:10px;padding:10px;font:inherit;font-size:14px;outline:none}' +
    '.form button{height:42px}' +
    '.err{color:#b91c1c;font-size:12px;min-height:14px}' +
    '.closed{font-size:12px;color:#6b7280;text-align:center;padding:4px}' +
    '.media{margin-bottom:4px}.media img{max-width:100%;max-height:220px;border-radius:10px;display:block}' +
    '.media audio{width:220px}.media video{max-width:100%;max-height:220px;border-radius:10px}' +
    '.media .doc{display:block;padding:8px 10px;border-radius:8px;background:rgba(0,0,0,.06);color:inherit;text-decoration:none;font-weight:500}' +
    // Tela cheia. Fonte de 16px nos campos evita o zoom automático do iPhone ao digitar.
    ':host(.page) .panel{position:static;display:flex;width:100%;max-width:720px;height:100%;max-height:none;margin:0 auto;border-radius:0}' +
    ':host(.page) .launcher,:host(.page) .x{display:none}' +
    ':host(.page) .foot textarea,:host(.page) .form input{font-size:16px}' +
    ':host(.page) .form{flex:none}' +
    '</style>' +
    '<div class="panel" part="panel">' +
    '  <div class="head"><span class="title"></span><button class="x" aria-label="Fechar">&times;</button></div>' +
    '  <form class="form" novalidate>' +
    '    <p>Para começar, informe seus dados:</p>' +
    '    <input name="name" placeholder="Seu nome" maxlength="120" required autocomplete="name">' +
    '    <input name="email" type="email" placeholder="Seu e-mail (opcional)" maxlength="200" autocomplete="email">' +
    '    <div class="err"></div>' +
    '    <button type="submit">Iniciar conversa</button>' +
    '  </form>' +
    '  <div class="body" role="log" aria-live="polite"></div>' +
    '  <div class="foot"><textarea placeholder="Digite sua mensagem..." maxlength="4000" aria-label="Mensagem"></textarea><button class="send">Enviar</button></div>' +
    '</div>' +
    '<button class="launcher" aria-label="Abrir chat"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2z"/></svg></button>';

  var $ = function (s) { return root.querySelector(s); };
  var panel = $('.panel'), launcher = $('.launcher'), form = $('.form'), body = $('.body'), foot = $('.foot');
  var textarea = $('textarea'), sendBtn = $('.send'), errEl = $('.err');

  function applyTheme() {
    $('.title').textContent = state.title;
    [launcher, $('.head'), sendBtn, $('.form button')].forEach(function (el) { el.style.background = state.color; });
  }

  function showChat(ready) {
    form.style.display = ready ? 'none' : 'flex';
    body.style.display = ready ? 'flex' : 'none';
    foot.style.display = ready ? 'flex' : 'none';
  }

  function fmtTime(iso) {
    var d = new Date(iso);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  // Todo conteúdo é inserido com textContent: sem risco de injeção de HTML.
  function addMessage(m) {
    if (!m || state.ids[m.id]) return;
    state.ids[m.id] = true;
    var el = document.createElement('div');
    var mine = m.senderType === 'contact';
    el.className = 'msg ' + (mine ? 'out' : 'in');
    if (mine) el.style.background = state.color;
    if (!mine && m.senderName) {
      var who = document.createElement('div'); who.className = 'who'; who.textContent = m.senderName; el.appendChild(who);
    }
    if (m.media) el.appendChild(renderMedia(m));
    if (m.body) { var txt = document.createElement('div'); txt.textContent = m.body; el.appendChild(txt); }
    var t = document.createElement('div'); t.className = 'time'; t.textContent = fmtTime(m.createdAt); el.appendChild(t);
    body.appendChild(el);
    body.scrollTop = body.scrollHeight;
  }

  // Anexos: só aceita links da própria API (evita links maliciosos).
  function renderMedia(m) {
    // Usa o endereço pelo qual o widget foi carregado (localhost, IP da rede ou domínio): PUBLIC_API_URL pode não abrir neste aparelho.
    var url = String(m.media.url || '').replace(/^https?:\/\/[^/]+(?=\/api\/media\/)/, BASE);
    var box = document.createElement('div');
    box.className = 'media';
    if (url.indexOf(BASE + '/api/media/') !== 0) return box;
    var el;
    if (m.type === 'image') {
      el = document.createElement('img'); el.src = url; el.alt = m.media.fileName;
      var link = document.createElement('a'); link.href = url; link.target = '_blank'; link.rel = 'noopener'; link.appendChild(el); el = link;
    } else if (m.type === 'audio' || m.type === 'video') {
      el = document.createElement(m.type); el.controls = true; el.src = url;
    } else {
      el = document.createElement('a'); el.href = url; el.target = '_blank'; el.rel = 'noopener'; el.className = 'doc';
      el.textContent = '📄 ' + m.media.fileName;
    }
    box.appendChild(el);
    return box;
  }

  function api(path, opts) {
    opts = opts || {};
    var headers = { 'Content-Type': 'application/json' };
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    return fetch(BASE + '/api/public/webchat' + path, { method: opts.method || 'GET', headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined })
      .then(function (r) {
        if (r.status === 401) { resetSession(); throw new Error('Sessão expirada'); }
        return r.json().then(function (data) {
          if (!r.ok) throw new Error((data && data.message && [].concat(data.message)[0]) || 'Erro ao conectar');
          return data;
        });
      });
  }

  function resetSession() {
    state.token = null;
    localStorage.removeItem(STORE);
    if (state.socket) { state.socket.disconnect(); state.socket = null; }
    body.textContent = ''; state.ids = {};
    showChat(false);
  }

  function loadSocketIo(cb) {
    if (window.io) return cb();
    var s = document.createElement('script');
    s.src = BASE + '/socket.io/socket.io.min.js';
    s.onload = cb;
    document.head.appendChild(s);
  }

  function connect() {
    if (!state.token || state.socket) return;
    loadSocketIo(function () {
      state.socket = window.io(BASE + '/webchat', { auth: { token: state.token }, transports: ['websocket', 'polling'] });
      state.socket.on('message', addMessage);
      state.socket.on('auth_error', resetSession);
      state.socket.on('connect', loadHistory); // recupera mensagens perdidas durante quedas
    });
  }

  function loadHistory() {
    return api('/messages').then(function (res) { res.messages.forEach(addMessage); }).catch(function () {});
  }

  function send() {
    var text = textarea.value.trim();
    if (!text) return;
    textarea.value = '';
    sendBtn.disabled = true;
    api('/messages', { method: 'POST', body: { body: text } })
      .then(addMessage)
      .catch(function (e) { textarea.value = text; alert(e.message); })
      .finally(function () { sendBtn.disabled = false; textarea.focus(); });
  }

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var name = form.name.value.trim(), email = form.email.value.trim();
    if (!name) { errEl.textContent = 'Informe seu nome.'; return; }
    errEl.textContent = '';
    var payload = { name: name };
    if (email) payload.email = email;
    api('/' + encodeURIComponent(CHANNEL) + '/session', { method: 'POST', body: payload })
      .then(function (res) {
        state.token = res.token;
        localStorage.setItem(STORE, JSON.stringify(res.token));
        showChat(true); connect(); textarea.focus();
      })
      .catch(function (e) { errEl.textContent = e.message; });
  });

  sendBtn.addEventListener('click', send);
  textarea.addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); send(); }
  });
  launcher.addEventListener('click', function () {
    state.open = !state.open;
    panel.classList.toggle('open', state.open);
    if (state.open && state.token) { connect(); textarea.focus(); }
  });
  $('.x').addEventListener('click', function () { state.open = false; panel.classList.remove('open'); });

  fetch(BASE + '/api/public/webchat/' + encodeURIComponent(CHANNEL) + '/config')
    .then(function (r) { if (!r.ok) throw new Error(); return r.json(); })
    .then(function (cfg) { state.color = cfg.color || state.color; state.title = cfg.name || state.title; applyTheme(); })
    .catch(function () { host.remove(); });

  applyTheme();
  showChat(!!state.token);
  if (PAGE && state.token) connect();
})();
