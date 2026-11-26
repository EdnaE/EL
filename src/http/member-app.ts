import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { sha256Hex } from '../lib/crypto.js';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public/app');
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

const STATIC: Record<string, string> = {
  'app.js': 'text/javascript; charset=utf-8',
  'app.css': 'text/css; charset=utf-8',
  'icon.svg': 'image/svg+xml',
};

/**
 * Member web app (PWA). Plain HTML/CSS/JS, no framework, no inline scripts (CSP script-src 'self').
 * Files are read once at start-up; the version hash busts caches on every deploy.
 */
export function registerMemberApp(app: FastifyInstance) {
  const files = Object.fromEntries(Object.keys(STATIC).map((f) => [f, readFileSync(path.join(DIR, f))]));
  const version = sha256Hex(Buffer.concat(Object.values(files))).slice(0, 10);
  const shell = readFileSync(path.join(DIR, 'index.html'), 'utf8').replaceAll('{{V}}', version);
  const sw = readFileSync(path.join(DIR, 'sw.js'), 'utf8').replaceAll('{{V}}', version);

  app.get<{ Params: { file: string } }>('/app/static/:file', async (req, reply) => {
    const type = STATIC[req.params.file];
    if (!type) return reply.code(404).send({ error: 'not found' });
    // ?v=<hash> on every reference, so these can be cached for a year
    return reply.header('content-type', type).header('cache-control', 'public, max-age=31536000, immutable').send(files[req.params.file]);
  });

  app.get('/app/sw.js', async (_req, reply) =>
    reply.header('content-type', 'text/javascript; charset=utf-8').header('cache-control', 'no-cache').header('service-worker-allowed', '/app/').send(sw),
  );

  app.get<{ Params: { slug: string } }>('/app/:slug/manifest.webmanifest', async (req, reply) => {
    if (!SLUG_RE.test(req.params.slug)) return reply.code(404).send({ error: 'not found' });
    return reply.header('content-type', 'application/manifest+json').header('cache-control', 'no-cache').send({
      name: 'EvesLedger',
      short_name: 'EvesLedger',
      start_url: `/app/${req.params.slug}`,
      scope: '/app/',
      display: 'standalone',
      background_color: '#f6f3fa',
      theme_color: '#3a0d63',
      icons: [{ src: '/app/static/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
    });
  });

  app.get<{ Params: { slug: string } }>('/app/:slug', async (req, reply) => {
    if (!SLUG_RE.test(req.params.slug)) return reply.code(404).type('text/plain').send('Not found');
    // the slug is validated against a strict pattern before it is placed into the page
    return reply.type('text/html; charset=utf-8').header('cache-control', 'no-cache').send(shell.replaceAll('{{SLUG}}', req.params.slug));
  });
}
