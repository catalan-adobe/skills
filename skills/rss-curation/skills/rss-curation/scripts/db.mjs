import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS articles (
  id            INTEGER PRIMARY KEY,
  url           TEXT UNIQUE,
  title         TEXT,
  author        TEXT,
  feed_name     TEXT,
  feed_url      TEXT,
  published_at  TEXT,
  fetched_at    TEXT,
  summary       TEXT,
  content       TEXT,
  score         REAL,
  score_reason  TEXT,
  tags          TEXT,
  feedback      TEXT,
  starred       INTEGER DEFAULT 0
);

CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
  title, summary, content, tags,
  content=articles,
  content_rowid=id
);

CREATE TRIGGER IF NOT EXISTS articles_ai AFTER INSERT ON articles BEGIN
  INSERT INTO articles_fts(rowid, title, summary, content, tags)
  VALUES (new.id, new.title, new.summary, new.content, new.tags);
END;

CREATE TRIGGER IF NOT EXISTS articles_au AFTER UPDATE ON articles BEGIN
  INSERT INTO articles_fts(articles_fts, rowid, title, summary, content, tags)
  VALUES ('delete', old.id, old.title, old.summary, old.content, old.tags);
  INSERT INTO articles_fts(rowid, title, summary, content, tags)
  VALUES (new.id, new.title, new.summary, new.content, new.tags);
END;
`;

// Legacy digests render a Top Pick as "- **Link:** <id>" and an Also Noted entry as
// "- **#N \u00b7 title** (score) \u2014 <feed> \u00b7 <id> \u00b7 reason", where a missing feed
// name prints as "null". Entries are split on the "- **#N \u00b7 " marker so wrapped headlines
// stay in one entry. An article counts as shown only when its complete stored
// "<feed> \u00b7 <id> \u00b7 " pair follows an entry's "(score) \u2014 " marker, so rationale text,
// feed names containing the separator, and identifiers containing it all resolve exactly.
function wasShown(row, links, entries) {
	if (links.has(row.url)) return true;
	const pair = `${row.feed_name ?? "null"} \u00b7 ${row.url} \u00b7 `;
	return entries.some((e) => e.startsWith(pair));
}

function legacyEntries(text) {
	return text
		.split(/^(?=- \*\*#\d+ \u00b7 )/m)
		.slice(1)
		.map((entry) => entry.match(/^- \*\*#\d+ \u00b7 [\s\S]*?\*\* \([\d.]+\) \u2014 ([\s\S]*)$/))
		.filter(Boolean)
		.map((m) => m[1]);
}

function backfillDigested(db, dbPath) {
	const dir = path.join(path.dirname(path.resolve(dbPath)), "digests");
	if (!fs.existsSync(dir)) return;
	const text = fs
		.readdirSync(dir)
		.filter((f) => f.endsWith(".md"))
		.map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
		.join("\n");
	const links = new Set([...text.matchAll(/^- \*\*Link:\*\* (.+?)\s*$/gm)].map((m) => m[1]));
	const entries = legacyEntries(text);
	const mark = db.prepare("UPDATE articles SET digested_at = ? WHERE id = ?");
	const now = new Date().toISOString();
	const rows = db.prepare("SELECT id, url, feed_name FROM articles").all();
	for (const row of rows) if (wasShown(row, links, entries)) mark.run(now, row.id);
}

function migrate(db, dbPath) {
	const cols = db.pragma("table_info(articles)").map((c) => c.name);
	if (!cols.includes("digested_at")) {
		db.transaction(() => {
			db.exec("ALTER TABLE articles ADD COLUMN digested_at TEXT");
			backfillDigested(db, dbPath);
		})();
	}
	if (!cols.includes("starred")) {
		db.exec("ALTER TABLE articles ADD COLUMN starred INTEGER DEFAULT 0");
	}
}

export function openDb(dbPath) {
	const db = new Database(dbPath);
	db.pragma("journal_mode = WAL");
	db.exec(SCHEMA);
	migrate(db, dbPath);
	return db;
}

export function insertArticle(db, article) {
	const stmt = db.prepare(`
    INSERT OR IGNORE INTO articles
      (url, title, author, feed_name, feed_url,
       published_at, fetched_at, summary)
    VALUES
      (@url, @title, @author, @feedName, @feedUrl,
       @publishedAt, @fetchedAt, @summary)
  `);
	const result = stmt.run({
		url: article.url,
		title: article.title,
		author: article.author || null,
		feedName: article.feedName,
		feedUrl: article.feedUrl,
		publishedAt: article.publishedAt,
		fetchedAt: new Date().toISOString(),
		summary: article.summary || null,
	});
	const isNew = result.changes > 0;
	const id = isNew
		? Number(result.lastInsertRowid)
		: db.prepare("SELECT id FROM articles WHERE url = ?").get(article.url).id;
	return { id, isNew };
}

export function getUnscored(db) {
	return db
		.prepare(
			"SELECT * FROM articles WHERE score IS NULL ORDER BY published_at DESC",
		)
		.all();
}

export function writeScores(db, scores) {
	const stmt = db.prepare(`
    UPDATE articles
    SET score = @score, score_reason = @scoreReason, tags = @tags
    WHERE url = @url
  `);
	const tx = db.transaction((items) => {
		for (const item of items) {
			stmt.run({
				url: item.url,
				score: item.score,
				scoreReason: item.scoreReason,
				tags: JSON.stringify(item.tags),
			});
		}
	});
	tx(scores);
}

function escapeFtsQuery(raw) {
	return '"' + raw.replace(/"/g, '""') + '"';
}

export function searchArticles(db, query, limit = 20) {
	return db
		.prepare(
			`SELECT a.*, rank
       FROM articles_fts f
       JOIN articles a ON a.id = f.rowid
       WHERE articles_fts MATCH ?
       ORDER BY rank
       LIMIT ?`,
		)
		.all(escapeFtsQuery(query), limit);
}

export function recordFeedback(db, url, signal) {
	const result = db
		.prepare("UPDATE articles SET feedback = ? WHERE url = ?")
		.run(signal, url);
	return result.changes > 0;
}

export function setStarred(db, url, starred) {
	const result = db
		.prepare("UPDATE articles SET starred = ? WHERE url = ?")
		.run(starred ? 1 : 0, url);
	return result.changes > 0;
}

export function getStarred(db) {
	return db
		.prepare("SELECT * FROM articles WHERE starred = 1 ORDER BY score DESC")
		.all();
}

export function getFeedbackStats(db) {
	const ups = db
		.prepare(
			"SELECT * FROM articles WHERE feedback = 'up' ORDER BY published_at DESC",
		)
		.all();
	const downs = db
		.prepare(
			"SELECT * FROM articles WHERE feedback = 'down' ORDER BY published_at DESC",
		)
		.all();
	return { ups, downs };
}

export function getUndigested(db, minScore) {
	return db
		.prepare(
			`SELECT * FROM articles
       WHERE digested_at IS NULL AND score >= ?
       ORDER BY score DESC, published_at DESC`,
		)
		.all(minScore);
}

export function getDigestedOnDay(db, day) {
	return db
		.prepare(
			`SELECT * FROM articles
       WHERE digested_at IS NOT NULL
         AND substr(COALESCE(published_at, fetched_at), 1, 10) = ?`,
		)
		.all(day);
}

export function markDigested(db, ids) {
	const stmt = db.prepare("UPDATE articles SET digested_at = ? WHERE id = ?");
	const now = new Date().toISOString();
	db.transaction(() => ids.forEach((id) => stmt.run(now, id)))();
}
