// EvesLedger member app. Plain JS, no framework. All text is added as text nodes, never parsed as HTML.
'use strict';
(() => {
  const slug = document.body.dataset.slug || window.EL_SLUG;
  const main = document.getElementById('app');
  const coopLine = document.getElementById('coop');
  const logoutBtn = document.getElementById('logout');
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // ---------------------------------------------------------------- storage (may be blocked: never fail on it)
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  };
  const K = { token: `el:${slug}:token`, phone: `el:${slug}:phone`, summary: `el:${slug}:summary`, coop: `el:${slug}:coop`, device: 'el:device' };

  function deviceId() {
    let d = store.get(K.device);
    if (!d) {
      const b = new Uint8Array(16);
      crypto.getRandomValues(b);
      d = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
      store.set(K.device, d);
    }
    return d;
  }

  // ---------------------------------------------------------------- tiny DOM helper
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const show = (...nodes) => { main.replaceChildren(...nodes.filter((n) => n !== null && n !== undefined && n !== false)); };
  const prettyDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${d} ${MONTHS[m - 1]} ${y}`; };
  const groupAcct = (n) => n.replace(/^(\d{3})(\d{3})(\d+)$/, '$1 $2 $3');

  // ---------------------------------------------------------------- API
  class Offline extends Error {}
  async function api(method, path, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000); // slow data: be patient, but not forever
    const headers = { Accept: 'application/json' };
    const token = store.get(K.token);
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal, credentials: 'omit' });
    } catch {
      throw new Offline('offline');
    } finally {
      clearTimeout(timer);
    }
    let data = null;
    try { data = await res.json(); } catch { /* empty body */ }
    return { status: res.status, data };
  }

  function errorText(r) {
    if (r.status === 423) return 'Too many wrong codes. Please wait 15 minutes, then try again.';
    if (r.status === 401 && r.data && r.data.error === 'expired') return 'That code has expired. Tap "Send a new code".';
    if (r.status === 401) return 'That code is not right. Check the SMS and try again.';
    if (r.status === 400) return 'Please check what you typed and try again.';
    return 'Something went wrong. Please try again.';
  }

  function busy(button, on, text) {
    button.disabled = on;
    if (on) { button.dataset.label = button.textContent; button.textContent = text || 'Please wait…'; }
    else if (button.dataset.label) button.textContent = button.dataset.label;
  }

  // ---------------------------------------------------------------- screens
  function phoneScreen(message) {
    logoutBtn.hidden = true;
    const input = h('input', { id: 'phone', type: 'tel', inputmode: 'tel', autocomplete: 'tel', placeholder: '0803 123 4567', required: true, value: store.get(K.phone) || '' });
    const btn = h('button', { class: 'btn', type: 'submit' }, 'Send me a code');
    const form = h('form', { novalidate: true, onsubmit: async (e) => {
      e.preventDefault();
      const phone = input.value.trim();
      if (phone.replace(/\D/g, '').length < 10) { phoneScreen('Please enter your full phone number.'); return; }
      busy(btn, true, 'Sending…');
      try {
        const r = await api('POST', '/auth/member/start', { cooperativeId: coop.id, phone });
        if (r.status === 200) { store.set(K.phone, phone); codeScreen(phone); }
        else phoneScreen(r.status === 400 ? 'That does not look like a Nigerian mobile number.' : errorText(r));
      } catch { phoneScreen('No connection. Check your data or Wi-Fi and try again.'); }
    } },
      h('div', { class: 'field' }, h('label', { for: 'phone' }, 'Your phone number'), input),
      btn,
    );
    show(
      h('h1', null, 'Sign in'),
      h('p', { class: 'lead' }, 'Use the phone number your cooperative has for you. We will text you a 6-digit code.'),
      message ? h('p', { class: 'msg error', role: 'alert' }, message) : null,
      form,
    );
    input.focus();
  }

  function codeForm({ heading, lead, submitText, onCode, extra, message, info }) {
    const input = h('input', { id: 'code', class: 'code', type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]*', maxlength: '6', required: true });
    const btn = h('button', { class: 'btn', type: 'submit' }, submitText);
    input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, 6); });
    const form = h('form', { novalidate: true, onsubmit: async (e) => {
      e.preventDefault();
      if (input.value.length !== 6) { input.focus(); return; }
      busy(btn, true, 'Checking…');
      await onCode(input.value, () => busy(btn, false));
    } },
      h('div', { class: 'field' }, h('label', { for: 'code' }, '6-digit code'), input),
      btn,
    );
    show(
      h('h1', null, heading),
      h('p', { class: 'lead' }, lead),
      message ? h('p', { class: 'msg error', role: 'alert' }, message) : null,
      info ? h('p', { class: 'msg info' }, info) : null,
      form,
      extra,
    );
    input.focus();
  }

  function codeScreen(phone, message, info) {
    codeForm({
      heading: 'Enter your code',
      lead: `We sent a 6-digit code by SMS to ${phone}. It works for 10 minutes.`,
      submitText: 'Sign in',
      message, info,
      onCode: async (code) => {
        try {
          const r = await api('POST', '/auth/member/verify', { cooperativeId: coop.id, phone, code, deviceId: deviceId() });
          if (r.status === 200 && r.data.status === 'ok') { store.set(K.token, r.data.token); home(); }
          else if (r.status === 200 && r.data.status === 'email_code_required') emailScreen(phone);
          else codeScreen(phone, errorText(r));
        } catch { codeScreen(phone, 'No connection. Check your data or Wi-Fi and try again.'); }
      },
      extra: h('div', { class: 'row' },
        h('button', { class: 'link-btn', type: 'button', onclick: async () => {
          try { await api('POST', '/auth/member/start', { cooperativeId: coop.id, phone }); codeScreen(phone, null, 'A new code is on its way.'); }
          catch { codeScreen(phone, 'No connection. Check your data or Wi-Fi and try again.'); }
        } }, 'Send a new code'),
        h('button', { class: 'link-btn', type: 'button', onclick: () => phoneScreen() }, 'Use a different number'),
      ),
    });
  }

  function emailScreen(phone, message) {
    codeForm({
      heading: 'New phone or browser',
      lead: 'To keep your money safe, we sent another 6-digit code to your email. Enter it to finish signing in.',
      submitText: 'Finish signing in',
      message,
      onCode: async (code) => {
        try {
          const r = await api('POST', '/auth/member/confirm-device', { cooperativeId: coop.id, phone, code, deviceId: deviceId() });
          if (r.status === 200) { store.set(K.token, r.data.token); home(); }
          else emailScreen(phone, r.status === 401 ? 'That email code is not right, or it has expired.' : errorText(r));
        } catch { emailScreen(phone, 'No connection. Check your data or Wi-Fi and try again.'); }
      },
      extra: h('div', { class: 'row' }, h('button', { class: 'link-btn', type: 'button', onclick: () => phoneScreen() }, 'Start again')),
    });
  }

  function renderHome(s, { offlineSince } = {}) {
    logoutBtn.hidden = false;
    const first = s.name.split(' ')[0];
    const copyBtn = s.payInto ? h('button', { class: 'btn gold', type: 'button', onclick: async () => {
      const n = s.payInto.accountNumber;
      try { await navigator.clipboard.writeText(n); } catch {
        const t = h('input', { value: n, readonly: true }); document.body.append(t); t.select();
        try { document.execCommand('copy'); } catch { /* ignore */ } t.remove();
      }
      copyBtn.textContent = 'Copied ✓';
      setTimeout(() => { copyBtn.textContent = 'Copy account number'; }, 2500);
    } }, 'Copy account number') : null;

    const hero = h('section', { class: 'hero', 'aria-label': 'Your savings' },
      h('p', { class: 'hello' }, `Hello, ${first}`),
      h('p', { class: 'label' }, 'Your savings'),
      h('p', { class: 'big' }, s.savings.display),
      s.payInto
        ? h('div', { class: 'pay' },
            h('p', { class: 'label' }, 'To pay in, transfer to your own account:'),
            h('p', { class: 'acct' }, groupAcct(s.payInto.accountNumber)),
            h('p', { class: 'bank' }, [s.payInto.bankName, s.payInto.accountName].filter(Boolean).join(' · ')),
            copyBtn)
        : h('div', { class: 'pay' }, h('p', { class: 'bank' }, 'Your payment account number is being set up. Ask your cooperative secretary.')),
    );

    let loan = null;
    if (s.loan) {
      const n = s.loan.next;
      loan = h('section', { class: 'card', 'aria-label': 'Your loan' },
        h('h2', null, 'Loan balance'),
        h('p', { class: 'big' }, s.loan.display),
        s.loan.overdueDisplay ? h('p', { class: 'next' }, h('span', { class: 'badge bad' }, `Overdue ${s.loan.overdueDisplay}`)) : null,
        n && n.overdue ? h('p', { class: 'next' }, `${n.display} was due on ${prettyDate(n.dueDate)}. Please pay as soon as you can.`) : null,
        n && !n.overdue ? h('p', { class: 'next' }, `Next payment ${n.display} due ${prettyDate(n.dueDate)} `, h('span', { class: 'badge due' }, 'Upcoming')) : null,
        h('p', { class: 'help' }, 'Money you pay in clears any overdue loan payment first. The rest goes to your savings.'),
      );
    }

    const list = s.recent.length
      ? h('ul', { class: 'tx' }, s.recent.map((t) =>
          h('li', null,
            h('span', { class: 'what' }, t.label, h('span', { class: 'when' }, `${prettyDate(t.date)}${t.account === 'loan' ? ' · Loan' : ''}`)),
            h('span', { class: `amt ${t.sign === '+' ? 'in' : t.sign ? 'out' : ''}` }, `${t.sign}${t.display}`),
          )))
      : h('p', { class: 'muted' }, 'No payments yet. Your first payment will show here.');

    const updated = h('div', { class: 'updated' },
      h('span', null, offlineSince ? `Offline. Showing what we saved at ${offlineSince}.` : `Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`),
      h('button', { class: 'link-btn', type: 'button', onclick: () => home() }, 'Refresh'),
    );

    show(
      offlineSince ? h('p', { class: 'msg info' }, 'You are offline. These figures may be out of date.') : null,
      hero,
      loan,
      h('section', { class: 'card', 'aria-label': 'Recent activity' }, h('h2', null, 'Recent activity'), list),
      updated,
      h('p', { class: 'help' }, `Money you send to your account goes straight into ${s.cooperative}'s own bank account. EvesLedger only keeps the record. You get an SMS receipt for every payment. Questions? Ask your cooperative secretary.`),
    );
  }

  async function home() {
    if (!store.get(K.token)) { phoneScreen(); return; }
    const cached = store.get(K.summary);
    if (cached && !main.querySelector('.hero')) { try { renderHome(JSON.parse(cached).s); } catch { /* ignore */ } }
    try {
      const r = await api('GET', '/me/summary');
      if (r.status === 401 || r.status === 403) { store.del(K.token); store.del(K.summary); phoneScreen('Please sign in again.'); return; }
      if (r.status !== 200) throw new Offline('server');
      store.set(K.summary, JSON.stringify({ at: new Date().toISOString(), s: r.data }));
      renderHome(r.data);
    } catch {
      if (cached) {
        const c = JSON.parse(cached);
        renderHome(c.s, { offlineSince: new Date(c.at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) });
      } else show(h('p', { class: 'msg error' }, 'No connection. Check your data or Wi-Fi and try again.'), h('button', { class: 'btn', type: 'button', onclick: () => home() }, 'Try again'));
    }
  }

  logoutBtn.addEventListener('click', async () => {
    try { await api('POST', '/auth/logout'); } catch { /* signing out locally anyway */ }
    store.del(K.token); store.del(K.summary);
    phoneScreen();
  });

  // ---------------------------------------------------------------- start
  let coop = null;
  async function boot() {
    try { coop = JSON.parse(store.get(K.coop) || 'null'); } catch { coop = null; }
    try {
      const r = await api('GET', `/public/coops/${encodeURIComponent(slug)}`);
      if (r.status === 200) { coop = r.data; store.set(K.coop, JSON.stringify(coop)); }
      else if (r.status === 404) { show(h('p', { class: 'msg error' }, 'We could not find this cooperative. Check the link you were sent.')); return; }
    } catch { /* offline: use the saved one */ }
    if (!coop) { show(h('p', { class: 'msg error' }, 'No connection. Check your data or Wi-Fi and try again.')); return; }
    coopLine.textContent = coop.name;
    home();
  }

  if (window.EL_DEMO) window.EL_refresh = () => { if (store.get(K.token)) home(); };
  else if ('serviceWorker' in navigator) navigator.serviceWorker.register('/app/sw.js', { scope: '/app/' }).catch(() => undefined);
  boot();
})();
