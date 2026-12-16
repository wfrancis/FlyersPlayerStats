'use strict';

// The web process can only read final reports. Installation runs locally on the
// scorebook host over the existing deployment connection, never over HTTP.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const hash = data => createHash('sha256').update(data).digest('hex');
const normalize = name => String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
const root = dbPath => path.join(path.dirname(dbPath), 'game-reports');
const metadata = (dbPath, id) => path.join(root(dbPath), id + '.json');

function lookup(dbPath, teamName, game) {
  if (!dbPath || dbPath === ':memory:' || !Number.isSafeInteger(game.id)) return null;
  try {
    const report = JSON.parse(fs.readFileSync(metadata(dbPath, game.id), 'utf8'));
    if (report.team !== teamName || report.date !== game.date || report.id !== game.id ||
        normalize(report.opponent) !== normalize(game.opponent) ||
        !/^[a-f0-9]{64}$/.test(report.version) || !Number.isSafeInteger(report.pages)) return null;
    return report;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Cannot load report metadata for game', game.id);
    return null;
  }
}

function registerReports(api, store, id, dbPath, teamName) {
  const reportFor = game => lookup(dbPath, teamName, game);
  for (const ext of ['pdf', 'png']) {
    api.get('/games/:id/report.' + ext, (req, res) => {
      const game = store.getGameRow(id(req));
      const report = reportFor(game);
      if (!report) return res.status(404).json({ error: 'No report for this game.' });
      const opponent = game.opponent.replace(/[^a-zA-Z0-9]+/g, '-');
      res.set('Content-Disposition', `inline; filename="Foothills-${opponent}-${game.date}.${ext}"`);
      res.sendFile(report.version + '.' + ext, { root: root(dbPath), cacheControl: false });
    });
  }
  return function gameResponse(detail) {
    // A batch of taps returns { applied, game: detail }.
    const game = detail.game.game || detail.game;
    const report = reportFor(game);
    if (report) {
      game.reportPages = report.pages;
      game.reportVersion = report.version;
    }
    return detail;
  };
}

// Compare the PDF credits with the same signed event totals used by the board.
// Do not open a writable scorebook or run schema migrations during publication.
function checkGame(db, data) {
  const { id, date, opponent, credits, score } = data;
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid game ID');
  const game = db.prepare('SELECT id, date, opponent FROM games WHERE id = ?').get(id);
  if (!game || game.date !== date || normalize(game.opponent) !== normalize(opponent)) {
    throw new Error('Scorebook ID, date and opponent must match');
  }
  const rows = db.prepare(`
    SELECT p.number,
      SUM(CASE WHEN e.stat='g' THEN e.delta ELSE 0 END) AS goals,
      SUM(CASE WHEN e.stat='a' THEN e.delta ELSE 0 END) AS assists,
      SUM(CASE WHEN e.stat='pm' THEN e.delta ELSE 0 END) AS pm
    FROM players p LEFT JOIN stat_events e ON e.game_id=?1 AND e.player_id=p.id
    WHERE e.player_id IS NOT NULL OR EXISTS (
      SELECT 1 FROM game_players gp WHERE gp.game_id=?1 AND gp.player_id=p.id
    ) GROUP BY p.id`).all(id);
  const against = db.prepare("SELECT COALESCE(SUM(delta),0) AS n FROM stat_events WHERE game_id=? AND stat='opp'").get(id).n;
  if (!rows.length || rows.length !== Object.keys(credits).length ||
      !Array.isArray(score) || score[0] !== rows.reduce((s, r) => s + r.goals, 0) || score[1] !== against) {
    throw new Error('Score or roster differs from the scorebook');
  }
  for (const row of rows) {
    const credit = credits[row.number];
    if (!credit || credit[0] !== row.goals || credit[1] !== row.assists || credit[2] !== row.pm) {
      throw new Error('Check goals, assists and plus/minus for jersey ' + row.number);
    }
  }
  return game;
}

function writeAtomic(file, bytes) {
  const tmp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function publish(dbPath, team, data) {
  if (!dbPath || !team || team !== data.team) throw new Error('Verify the scorebook installation');
  const pdf = Buffer.from(data.pdf, 'base64');
  const preview = Buffer.from(data.preview, 'base64');
  if (!Number.isSafeInteger(data.pages) || data.pages < 4 ||
      pdf.toString('ascii', 0, 5) !== '%PDF-' || hash(pdf) !== data.pdfSha256 ||
      !preview.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
      hash(preview) !== data.previewSha256) throw new Error('Invalid report or preview');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let game;
  try {
    db.exec('BEGIN');
    game = checkGame(db, data);
  } finally {
    db.close();
  }
  const version = hash(data.pdfSha256 + data.previewSha256);
  const entry = { ...game, team, version, pages: data.pages };
  const dir = root(dbPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = [['pdf', pdf, data.pdfSha256], ['png', preview, data.previewSha256]];
  for (const [ext, bytes, digest] of files) {
    const filename = path.join(dir, version + '.' + ext);
    if (!fs.existsSync(filename) || hash(fs.readFileSync(filename)) !== digest) writeAtomic(filename, bytes);
    if (hash(fs.readFileSync(filename)) !== digest) throw new Error('Failed to verify ' + ext);
  }
  // Switch both files together only after checking their contents. Retries are safe.
  const changed = lookup(dbPath, team, game)?.version !== version;
  if (changed) writeAtomic(metadata(dbPath, game.id), JSON.stringify(entry));
  return { id: game.id, version, pages: entry.pages, changed };
}

if (require.main === module) {
  try {
    const data = JSON.parse(fs.readFileSync(0, 'utf8'));
    console.log(JSON.stringify(publish(process.env.DB_PATH, process.env.TEAM_NAME, data)));
  } catch (err) {
    console.error('Report publication failed:', err.message);
    process.exitCode = 1;
  }
}

module.exports = { registerReports, publish };
