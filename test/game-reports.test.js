'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { publish } = require('../game-reports');

const digest = file => createHash('sha256').update(file).digest('hex');
const team = 'Test Team';

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorebook-reports-'));
  const db = path.join(dir, 'stats.db');
  const app = createApp({ dbPath: db, teamName: team, teamCode: 'view', adminCode: 'edit' });
  const player = app.store.createPlayer({ number: 42, name: 'Test Skater' });
  const game = { date: '2026-10-01', opponent: 'Blue 12UA' };
  const id = app.store.createGame(game);
  const second = app.store.createGame(game);
  app.store.addTaps(id, [{ player_id: player.id, delta: 1, stat: 'g' }, { player_id: player.id, delta: -1, stat: 'pm' }]);
  const pdf = Buffer.from('%PDF-test');
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const data = {
    ...game, id, team, pages: 4, credits: { 42: [1, 0, -1] }, score: [1, 0],
    pdf: pdf.toString('base64'), preview: png.toString('base64'),
    pdfSha256: digest(pdf), previewSha256: digest(png),
  };
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => {
    server.close();
    app.coloradoRefresh?.close();
    app.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  let cookie = '';
  const get = (url, headers = {}) => fetch(base + url, { headers: { cookie, ...headers } });
  const login = async code => {
    const r = await fetch(base + '/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
    });
    assert.equal(r.status, 200);
    cookie = r.headers.get('set-cookie').split(';')[0];
  };
  const config = await (await get('/api/config')).json();
  const codes = 'role' in config ? ['view', 'edit'] : ['view'];
  return { db, get, login, data, id, second, store: app.store, codes };
}

test('only logged-in team members can view the PDF and its preview', async t => {
  const { db, data, get, login, id, second, store, codes } = await setup(t);
  const game = '/api/games/' + id;
  assert.ok(publish(db, team, data).changed);
  for (const ext of ['png', 'pdf']) {
    assert.equal((await get(game + '/report.' + ext)).status, 401);
  }
  assert.equal((await get('/game-reports/' + id + '.json')).status, 404);
  for (const code of codes) {
    await login(code);
    const meta = (await (await get(game)).json()).game;
    assert.equal(meta.reportPages, 4);
    assert.equal(meta.reportVersion, digest(data.pdfSha256 + data.previewSha256));
    for (const [ext, kind, sha] of [['pdf', 'application/pdf', data.pdfSha256], ['png', 'image/png', data.previewSha256]]) {
      const response = await get(game + '/report.' + ext);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-disposition'), /^inline;/);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('content-type'), kind);
      assert.equal(digest(await response.bytes()), sha);
    }
    const range = await get(game + '/report.pdf', { Range: 'bytes=0-4' });
    assert.equal(range.status, 206);
    assert.equal(await range.text(), '%PDF-');
    assert.equal((await get('/api/games/' + second + '/report.pdf')).status, 404);
  }
  store.updateGame(id, { opponent: 'Another team' });
  assert.equal((await get(game + '/report.pdf')).status, 404);
  assert.equal((await (await get(game)).json()).game.reportPages, undefined);
});

test('mismatches leave the published pair intact and repeat installs are idempotent', async t => {
  const { db, data, get, login, id } = await setup(t);
  await login('view');
  const initial = publish(db, team, data);
  assert.equal(publish(db, team, data).changed, false);
  for (const fields of [
    { team: 'Other' }, { id: 999 }, { opponent: 'Other' }, { score: [0, 0] },
    { date: '2026-11-11' }, { credits: { 42: [1, 1, -1] } }, { credits: { 42: [1, 0, 1] } },
    { credits: { 2: [1, 0, -1] } }, { previewSha256: 'bad' }, { pdfSha256: 'bad' },
  ]) assert.throws(() => publish(db, team, { ...data, ...fields }));
  const game = '/api/games/' + id;
  assert.equal((await (await get(game)).json()).game.reportVersion, initial.version);
  const pdf = Buffer.from('%PDF-revised');
  const next = publish(db, team, { ...data, pdf: pdf.toString('base64'), pdfSha256: digest(pdf) });
  assert.notEqual(next.version, initial.version);
  assert.equal((await (await get(game + '/report.pdf')).text()), '%PDF-revised');
});
