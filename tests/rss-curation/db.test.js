import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DB_MOD = path.resolve(
	import.meta.dirname,
	"../../skills/rss-curation/scripts/db.mjs",
);

async function loadDb() {
	return import(`${DB_MOD}?t=${Date.now()}`);
}

describe("db", () => {
	let tmpDir;
	let dbPath;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rss-test-"));
		dbPath = path.join(tmpDir, "test.db");
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("openDb creates tables and FTS index", async () => {
		const { openDb } = await loadDb();
		const db = openDb(dbPath);
		const tables = db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
			)
			.all()
			.map((r) => r.name);
		assert.ok(tables.includes("articles"));
		assert.ok(tables.includes("articles_fts"));
		db.close();
	});

	it("insertArticle stores and deduplicates by URL", async () => {
		const { openDb, insertArticle } = await loadDb();
		const db = openDb(dbPath);
		const article = {
			url: "https://example.com/post-1",
			title: "Test Post",
			author: "Author",
			feedName: "Test Feed",
			feedUrl: "https://example.com/feed.xml",
			publishedAt: "2025-07-21T10:00:00Z",
			summary: "A test summary",
		};
		const first = insertArticle(db, article);
		assert.equal(first.isNew, true);
		assert.ok(first.id > 0);

		const second = insertArticle(db, article);
		assert.equal(second.isNew, false);
		db.close();
	});

	it("getUnscored returns only articles without scores", async () => {
		const { openDb, insertArticle, writeScores, getUnscored } = await loadDb();
		const db = openDb(dbPath);
		insertArticle(db, {
			url: "https://example.com/scored",
			title: "Scored",
			feedName: "F",
			feedUrl: "https://f.com/rss",
			publishedAt: "2025-07-21T10:00:00Z",
			summary: "scored article",
		});
		insertArticle(db, {
			url: "https://example.com/unscored",
			title: "Unscored",
			feedName: "F",
			feedUrl: "https://f.com/rss",
			publishedAt: "2025-07-21T11:00:00Z",
			summary: "unscored article",
		});
		writeScores(db, [
			{
				url: "https://example.com/scored",
				score: 8.0,
				scoreReason: "relevant",
				tags: ["ai"],
			},
		]);

		const unscored = getUnscored(db);
		assert.equal(unscored.length, 1);
		assert.equal(unscored[0].url, "https://example.com/unscored");
		db.close();
	});

	it("searchArticles finds matches via FTS", async () => {
		const { openDb, insertArticle, searchArticles } = await loadDb();
		const db = openDb(dbPath);
		insertArticle(db, {
			url: "https://example.com/webgpu",
			title: "WebGPU lands in Chrome",
			feedName: "Chrome Blog",
			feedUrl: "https://chrome.com/rss",
			publishedAt: "2025-07-21T10:00:00Z",
			summary: "WebGPU is now available in stable Chrome",
		});
		insertArticle(db, {
			url: "https://example.com/rust",
			title: "Rust 2025 edition",
			feedName: "Rust Blog",
			feedUrl: "https://rust.com/rss",
			publishedAt: "2025-07-21T11:00:00Z",
			summary: "The Rust 2025 edition is here",
		});

		const results = searchArticles(db, "WebGPU");
		assert.equal(results.length, 1);
		assert.equal(results[0].title, "WebGPU lands in Chrome");
		db.close();
	});

	it("recordFeedback and getFeedbackStats", async () => {
		const { openDb, insertArticle, recordFeedback, getFeedbackStats } =
			await loadDb();
		const db = openDb(dbPath);
		insertArticle(db, {
			url: "https://example.com/good",
			title: "Good Post",
			feedName: "F",
			feedUrl: "https://f.com/rss",
			publishedAt: "2025-07-21T10:00:00Z",
			summary: "good",
		});
		insertArticle(db, {
			url: "https://example.com/bad",
			title: "Bad Post",
			feedName: "F",
			feedUrl: "https://f.com/rss",
			publishedAt: "2025-07-21T11:00:00Z",
			summary: "bad",
		});

		recordFeedback(db, "https://example.com/good", "up");
		recordFeedback(db, "https://example.com/bad", "down");

		const stats = getFeedbackStats(db);
		assert.equal(stats.ups.length, 1);
		assert.equal(stats.downs.length, 1);
		assert.equal(stats.ups[0].title, "Good Post");
		db.close();
	});

	it("getUndigested returns scored articles above minScore until marked digested", async () => {
		const { openDb, insertArticle, writeScores, getUndigested, markDigested } =
			await loadDb();
		const db = openDb(dbPath);
		for (const name of ["high", "low", "unscored"]) {
			insertArticle(db, {
				url: `https://example.com/${name}`,
				title: name,
				feedName: "F",
				feedUrl: "https://f.com/rss",
				publishedAt: "2025-07-21T10:00:00Z",
			});
		}
		writeScores(db, [
			{ url: "https://example.com/high", score: 8.5, scoreReason: "r", tags: [] },
			{ url: "https://example.com/low", score: 3, scoreReason: "r", tags: [] },
		]);

		const pending = getUndigested(db, 6);
		assert.deepEqual(pending.map((a) => a.title), ["high"]);

		markDigested(db, pending.map((a) => a.id));
		assert.equal(getUndigested(db, 6).length, 0);
		db.close();
	});

	it("upgrade backfills digested_at from the legacy digest format", async () => {
		const legacy = path.join(tmpDir, "legacy");
		fs.mkdirSync(path.join(legacy, "digests"), { recursive: true });
		const A = "https://example.com";
		const entries = [
			{ url: `${A}/v1.2.10`, title: "top", feed: "F", score: 9, top: true },
			{ url: `${A}/v1.2.1`, title: "prefix sibling", feed: "F", score: 9 },
			{ url: `${A}/seen`, title: "seen title", feed: "F", score: 6, reason: `Related \u00b7 ${A}/mentioned \u00b7 background \u00b7 see (6) \u2014 F \u00b7 ${A}/quoted \u00b7 x` },
			{ url: `${A}/quoted`, title: "quoted", feed: "F", score: 6 },
			{ url: `${A}/rescored`, title: "rescored", feed: "F", score: 6, dbScore: 8 },
			{ url: `${A}/mentioned`, title: "mentioned", feed: "F", score: 6 },
			{ url: `${A}/wrapped`, title: "Two\nline headline", feed: "Feed \u00b7 X", score: 6.5, reason: "why" },
			{ url: "urn:uuid:1234", title: "guid", feed: "F", score: 6 },
			{ url: "Bulletin number 17", title: "spaced guid", feed: "F", score: 9, top: true },
			{ url: "Bulletin \u00b7 17", title: "sep guid", feed: "F", score: 6.5 },
			{ url: `${A}/unnamed`, title: "unnamed", feed: null, score: 6.5 },
			{ url: `${A}/news`, title: "news", feed: "News", score: 6.5 },
			{ url: `${A}/rel`, title: "rel", feed: "News \u00b7 Releases", score: 6.5 },
			{ url: `${A}/new`, title: "new", feed: "F", score: 9 },
		];
		const shownUrls = new Set([`${A}/v1.2.10`, `${A}/seen`, `${A}/rescored`, `${A}/wrapped`, "urn:uuid:1234", "Bulletin number 17", "Bulletin \u00b7 17", `${A}/unnamed`, `${A}/rel`]);
		const md = entries
			.filter((x) => shownUrls.has(x.url))
			.map((x, i) =>
				x.top
					? `### #${i + 1} \u00b7 ${x.title} (${x.score})\n\n- **Source:** ${x.feed} \u00b7 1d ago\n- **Why:** ${x.reason ?? "r"}\n- **Link:** ${x.url}\n`
					: `- **#${i + 1} \u00b7 ${x.title}** (${x.score}) \u2014 ${x.feed} \u00b7 ${x.url} \u00b7 ${x.reason ?? "r"}`,
			)
			.join("\n");
		fs.writeFileSync(path.join(legacy, "digests", "2025-01-01.md"), md + "\n");

		const legacyDb = path.join(legacy, "feeds.db");
		const { openDb: open, insertArticle, writeScores } = await loadDb();
		const old = open(legacyDb);
		for (const x of entries) {
			insertArticle(old, { url: x.url, title: x.title, feedName: x.feed, feedUrl: "f", publishedAt: "2025-01-01T00:00:00Z" });
		}
		writeScores(old, entries.map((x) => ({ url: x.url, score: x.dbScore ?? x.score, scoreReason: "r", tags: [] })));
		old.exec("ALTER TABLE articles DROP COLUMN digested_at");
		old.close();

		const { openDb, getUndigested } = await loadDb();
		const db = openDb(legacyDb);
		assert.deepEqual(
			getUndigested(db, 6).map((a) => a.url).sort(),
			[`${A}/mentioned`, `${A}/new`, `${A}/news`, `${A}/quoted`, `${A}/v1.2.1`].sort(),
		);
		db.close();
	});

	async function upgradeWith(archive, rows) {
		const legacy = fs.mkdtempSync(path.join(tmpDir, "up-"));
		fs.mkdirSync(path.join(legacy, "digests"));
		fs.writeFileSync(path.join(legacy, "digests", "2025-01-01.md"), archive);
		const legacyDb = path.join(legacy, "feeds.db");
		const { openDb, insertArticle, writeScores, getUndigested } = await loadDb();
		const old = openDb(legacyDb);
		for (const r of rows) {
			insertArticle(old, { url: r.url, title: r.title, feedName: "F", feedUrl: "f", publishedAt: "2025-01-01T00:00:00Z" });
		}
		writeScores(old, rows.map((r) => ({ url: r.url, score: 6.5, scoreReason: "r", tags: [] })));
		old.exec("ALTER TABLE articles DROP COLUMN digested_at");
		old.close();
		const db = openDb(legacyDb);
		const pending = getUndigested(db, 6).map((a) => a.url).sort();
		db.close();
		return pending;
	}

	it("upgrade marks an entry whose archive has no header before the first entry", async () => {
		const pending = await upgradeWith(
			"- **#1 \u00b7 first** (6.5) \u2014 F \u00b7 https://example.com/a \u00b7 r\n",
			[{ url: "https://example.com/a", title: "first" }],
		);
		assert.deepEqual(pending, []);
	});

	it("upgrade marks no row when one entry could belong to two rows", async () => {
		const pending = await upgradeWith(
			"- **#1 \u00b7 same title** (6.5) \u2014 F \u00b7 Bulletin \u00b7 17 \u00b7 further reading\n",
			[
				{ url: "Bulletin", title: "same title" },
				{ url: "Bulletin \u00b7 17", title: "same title" },
			],
		);
		assert.deepEqual(pending, ["Bulletin", "Bulletin \u00b7 17"]);
	});

	it("upgrade uses the archived title to pick between prefix-matching rows", async () => {
		const pending = await upgradeWith(
			"- **#1 \u00b7 shown one** (6.5) \u2014 F \u00b7 Bulletin \u00b7 17 \u00b7 further reading\n",
			[
				{ url: "Bulletin", title: "other title" },
				{ url: "Bulletin \u00b7 17", title: "shown one" },
			],
		);
		assert.deepEqual(pending, ["Bulletin"]);
	});

	it("upgrade marks an unambiguous entry even if its headline was edited", async () => {
		const pending = await upgradeWith(
			"- **#1 \u00b7 a typo in the headline** (6.5) \u2014 F \u00b7 https://example.com/a \u00b7 r\n",
			[{ url: "https://example.com/a", title: "the fixed headline" }],
		);
		assert.deepEqual(pending, []);
	});

	it("upgrade handles CRLF line endings when the headline breaks a tie", async () => {
		const pending = await upgradeWith(
			"- **#1 \u00b7 two\r\nline headline** (6.5) \u2014 F \u00b7 Bulletin \u00b7 17 \u00b7 r\r\n",
			[
				{ url: "Bulletin", title: "other" },
				{ url: "Bulletin \u00b7 17", title: "two\nline headline" },
			],
		);
		assert.deepEqual(pending, ["Bulletin"]);
	});

	it("upgrade does not mark a separator-bearing identifier from rationale text alone", async () => {
		const pending = await upgradeWith(
			"- **#1 \u00b7 shown title** (6.5) \u2014 F \u00b7 Bulletin \u00b7 17 \u00b7 further reading\n",
			[{ url: "Bulletin \u00b7 17", title: "different title" }],
		);
		assert.deepEqual(pending, ["Bulletin \u00b7 17"]);
	});

	it("upgrade survives a null title on one of several candidates", async () => {
		const pending = await upgradeWith(
			"- **#1 \u00b7 shown one** (6.5) \u2014 F \u00b7 Bulletin \u00b7 17 \u00b7 more\n",
			[
				{ url: "Bulletin", title: null },
				{ url: "Bulletin \u00b7 17", title: "shown one" },
			],
		);
		assert.deepEqual(pending, ["Bulletin"]);
	});

	it("upgrade requires headline corroboration when the feed name contains the separator", async () => {
		const legacy = fs.mkdtempSync(path.join(tmpDir, "up-"));
		fs.mkdirSync(path.join(legacy, "digests"));
		fs.writeFileSync(
			path.join(legacy, "digests", "2025-01-01.md"),
			"- **#1 \u00b7 shown title** (6.5) \u2014 F \u00b7 Bulletin \u00b7 17 \u00b7 further reading\n",
		);
		const legacyDb = path.join(legacy, "feeds.db");
		const { openDb, insertArticle, writeScores, getUndigested } = await loadDb();
		const old = openDb(legacyDb);
		insertArticle(old, { url: "17", title: "different title", feedName: "F \u00b7 Bulletin", feedUrl: "f", publishedAt: "2025-01-01T00:00:00Z" });
		writeScores(old, [{ url: "17", score: 6.5, scoreReason: "r", tags: [] }]);
		old.exec("ALTER TABLE articles DROP COLUMN digested_at");
		old.close();

		const db = openDb(legacyDb);
		assert.deepEqual(getUndigested(db, 6).map((a) => a.url), ["17"]);
		db.close();
	});

	it("upgrade reads nullable columns the way the legacy renderer printed them", async () => {
		const legacy = fs.mkdtempSync(path.join(tmpDir, "up-"));
		fs.mkdirSync(path.join(legacy, "digests"));
		fs.writeFileSync(
			path.join(legacy, "digests", "2025-01-01.md"),
			"- **#1 \u00b7 null** (6.5) \u2014 F \u00b7 Bulletin \u00b7 17 \u00b7 r\n",
		);
		const legacyDb = path.join(legacy, "feeds.db");
		const { openDb, insertArticle, writeScores, getUndigested } = await loadDb();
		const old = openDb(legacyDb);
		insertArticle(old, { url: "Bulletin \u00b7 17", title: null, feedName: "F", feedUrl: "f", publishedAt: "2025-01-01T00:00:00Z" });
		insertArticle(old, { url: "Bulletin", title: "other", feedName: "F", feedUrl: "f", publishedAt: "2025-01-01T00:00:00Z" });
		old.exec("INSERT INTO articles (url, title, feed_name, feed_url, published_at, fetched_at, score) VALUES (NULL, 'nullurl', 'F', 'f', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z', 6.5)");
		writeScores(old, ["Bulletin \u00b7 17", "Bulletin"].map((url) => ({ url, score: 6.5, scoreReason: "r", tags: [] })));
		old.exec("ALTER TABLE articles DROP COLUMN digested_at");
		old.close();

		const db = openDb(legacyDb);
		const pending = getUndigested(db, 6).map((a) => a.title).sort();
		db.close();
		assert.deepEqual(pending, ["nullurl", "other"]);
	});

	it("upgrade marks a base-rendered entry whose identifier is the literal null", async () => {
		const legacy = fs.mkdtempSync(path.join(tmpDir, "up-"));
		fs.mkdirSync(path.join(legacy, "digests"));
		fs.writeFileSync(
			path.join(legacy, "digests", "2025-01-01.md"),
			"- **#1 \u00b7 nullurl** (6.5) \u2014 F \u00b7 null \u00b7 r\n",
		);
		const legacyDb = path.join(legacy, "feeds.db");
		const { openDb, insertArticle, writeScores, getUndigested } = await loadDb();
		const old = openDb(legacyDb);
		insertArticle(old, { url: "other", title: "other", feedName: "F", feedUrl: "f", publishedAt: "2025-01-01T00:00:00Z" });
		writeScores(old, [{ url: "other", score: 6.5, scoreReason: "r", tags: [] }]);
		old.exec("INSERT INTO articles (url, title, feed_name, feed_url, published_at, fetched_at, score) VALUES (NULL, 'nullurl', 'F', 'f', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z', 6.5)");
		old.exec("ALTER TABLE articles DROP COLUMN digested_at");
		old.close();

		const db = openDb(legacyDb);
		assert.deepEqual(getUndigested(db, 6).map((a) => a.title), ["other"]);
		db.close();
	});
});
