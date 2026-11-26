// Stand-in for the EvesLedger server, used only by the clickable demo page.
// Amounts are whole kobo (integers) so the demo never does float maths on money.
'use strict';
(() => {
  const CODE = '246810';
  const TODAY = '2026-11-26';
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const naira = (k) => {
    const neg = k < 0; const a = Math.abs(k);
    const whole = String(Math.floor(a / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return `${neg ? '-' : ''}₦${whole}.${String(a % 100).padStart(2, '0')}`;
  };
  const pretty = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${d} ${MONTHS[m - 1]} ${y}`; };

  // Same story as `npm run seed:demo`
  function fresh() {
    return {
      savings: 4450000,
      instalments: [
        { due: '2026-10-25', amount: 1050000, paid: 1050000 },
        { due: '2026-11-25', amount: 1050000, paid: 0 },
        { due: '2026-12-25', amount: 1050000, paid: 0 },
        { due: '2027-01-25', amount: 1050000, paid: 0 },
        { due: '2027-02-25', amount: 1050000, paid: 0 },
        { due: '2027-03-25', amount: 1050000, paid: 0 },
      ],
      recent: [
        { date: '2026-11-20', label: 'Payment received', account: 'savings', sign: '+', k: 500000 },
        { date: '2026-10-01', label: 'Salary deduction', account: 'savings', sign: '+', k: 950000 },
        { date: '2026-10-01', label: 'Loan repayment', account: 'loan', sign: '', k: 1050000 },
        { date: '2026-09-27', label: 'Payment received', account: 'savings', sign: '+', k: 1500000 },
        { date: '2026-09-05', label: 'Loan interest', account: 'loan', sign: '', k: 300000 },
        { date: '2026-09-05', label: 'Loan paid out', account: 'loan', sign: '', k: 6000000 },
        { date: '2026-08-28', label: 'Payment received', account: 'savings', sign: '+', k: 1500000 },
      ],
    };
  }
  let state = fresh();
  let tokenSeq = 0;

  function summary() {
    const loanK = state.instalments.reduce((a, i) => a + i.amount - i.paid, 0);
    const unpaid = state.instalments.filter((i) => i.paid < i.amount);
    const overdueK = unpaid.filter((i) => i.due < TODAY).reduce((a, i) => a + i.amount - i.paid, 0);
    const next = unpaid[0];
    return {
      name: 'Ada Obi',
      cooperative: 'NAMA Staff Cooperative (demo)',
      savings: { value: (state.savings / 100).toFixed(4), display: naira(state.savings) },
      loan: loanK > 0 ? {
        value: (loanK / 100).toFixed(4), display: naira(loanK),
        next: next ? { dueDate: next.due, display: naira(next.amount - next.paid), overdue: next.due < TODAY } : null,
        overdueDisplay: overdueK > 0 ? naira(overdueK) : null,
      } : null,
      payInto: { accountNumber: '9930012345', bankName: 'Wema Bank', accountName: 'NAMA COOP/ADA OBI' },
      recent: state.recent.slice(0, 20).map((r, i) => ({ id: String(i), date: r.date, label: r.label, account: r.account, sign: r.sign, display: naira(r.k) })),
    };
  }

  /** The repayment split, as the server does it: overdue instalments first (oldest first), rest to savings. */
  function simulateTransfer(k) {
    let left = k; let toLoan = 0;
    for (const i of state.instalments) {
      if (left === 0) break;
      if (i.due >= TODAY || i.paid >= i.amount) continue;
      const pay = Math.min(i.amount - i.paid, left);
      i.paid += pay; left -= pay; toLoan += pay;
    }
    state.savings += left;
    if (left > 0) state.recent.unshift({ date: TODAY, label: 'Payment received', account: 'savings', sign: '+', k: left });
    if (toLoan > 0) state.recent.unshift({ date: TODAY, label: 'Loan repayment', account: 'loan', sign: '', k: toLoan });
    const s = summary();
    let sms = `NAMA Staff Cooperative (demo): ${naira(k)} received ${pretty(TODAY)}.`;
    if (toLoan > 0) sms += ` Loan ${naira(toLoan)}, savings ${naira(left)}.`;
    sms += ` Savings bal ${s.savings.display}.`;
    if (s.loan) sms += ` Loan bal ${s.loan.display}.`;
    return sms;
  }

  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const digits = (p) => String(p || '').replace(/\D/g, '');

  window.fetch = async (path, opts = {}) => {
    await wait(350); // feel like a real (slow) connection
    const method = (opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : {};
    const auth = (opts.headers && opts.headers.Authorization) || '';
    if (method === 'GET' && path === '/public/coops/nama-demo') return json(200, { id: 'demo', name: 'NAMA Staff Cooperative (demo)' });
    if (method === 'POST' && path === '/auth/member/start') {
      const d = digits(body.phone);
      return /^(0[789][01]\d{8}|234[789][01]\d{8}|[789][01]\d{8})$/.test(d) ? json(200, { status: 'if_registered_code_sent' }) : json(400, { error: 'invalid request' });
    }
    if (method === 'POST' && path === '/auth/member/verify') {
      return body.code === CODE ? json(200, { status: 'ok', token: `demo-${++tokenSeq}` }) : json(401, { error: 'invalid' });
    }
    if (method === 'GET' && path === '/me/summary') return auth.startsWith('Bearer demo-') ? json(200, summary()) : json(401, { error: 'sign in required' });
    if (method === 'POST' && path === '/auth/logout') return json(200, { status: 'signed_out' });
    return json(404, { error: 'not found' });
  };

  // ---------------------------------------------------------------- demo controls under the phone
  document.addEventListener('DOMContentLoaded', () => {
    const out = document.getElementById('demo-sms');
    const signedIn = () => { try { return Object.keys(localStorage).some((k) => k.endsWith(':token')); } catch { return true; } };
    document.getElementById('demo-pay').addEventListener('click', () => {
      if (!signedIn()) { out.textContent = 'Sign in first, using the code 246810.'; return; }
      out.textContent = `SMS receipt to 0803 123 4567: ${simulateTransfer(1000000)}`;
      if (window.EL_refresh) window.EL_refresh();
    });
    document.getElementById('demo-reset').addEventListener('click', () => {
      state = fresh();
      try { Object.keys(localStorage).filter((k) => k.startsWith('el:')).forEach((k) => localStorage.removeItem(k)); } catch { /* ignore */ }
      out.textContent = 'Demo reset.';
      location.reload();
    });
  });
})();
