// Builds the clickable demo: the real member app (public/app) + a stand-in server (public/demo/mock.js),
// all in one HTML file. Usage: npm run build:demo -- <output.html>
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');
const out = process.argv[2] ?? path.join(root, 'dist/member-app-demo.html');

const css = read('public/app/app.css') + '\n' + read('public/demo/demo.css');
const mock = read('public/demo/mock.js');
const app = read('public/app/app.js');
for (const [name, js] of [['mock.js', mock], ['app.js', app]] as const) {
  if (/<\/script/i.test(js)) throw new Error(`${name} contains </script and cannot be inlined`);
}

const html = `<title>EvesLedger Member App</title>
<meta name="description" content="Clickable demo of the EvesLedger member app with example data">
<style>
${css}
</style>
<div class="demo-note">
  <p><strong>Clickable demo with example data.</strong> Nothing here is real money and no SMS is sent.</p>
  <p>Sign in with any Nigerian mobile number, for example 0803 123 4567. The code is <span class="demo-code">246810</span>.</p>
</div>
<header class="bar">
  <span class="brand"><span class="mark" aria-hidden="true"></span>EvesLedger</span>
  <button id="logout" class="link-btn on-dark" type="button" hidden>Sign out</button>
</header>
<div id="coop" class="coop"></div>
<main id="app" aria-live="polite"><p class="loading">Loading…</p></main>
<section class="demo-panel" aria-label="Demo controls">
  <h2>Try it</h2>
  <p>Pretend Ada transfers ₦10,000 to her account. Watch the overdue loan payment get paid first, then savings.</p>
  <div class="demo-actions">
    <button id="demo-pay" class="btn" type="button">Simulate a ₦10,000 transfer</button>
    <button id="demo-reset" class="btn ghost" type="button">Reset demo</button>
  </div>
  <p id="demo-sms" role="status"></p>
</section>
<script>
window.EL_DEMO = true;
window.EL_SLUG = 'nama-demo';
${mock}
</script>
<script>
${app}
</script>
`;
writeFileSync(out, html);
console.log(`wrote ${out} (${Math.round(html.length / 1024)} KB)`);
