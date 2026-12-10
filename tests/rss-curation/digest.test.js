import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DB_MOD = path.resolve(
	import.meta.dirname,
	"../../skills/rss-curation/scripts/db.mjs",
);
const DIGEST_MOD = path.resolve(
	import.meta.dirname,
	"../../skills/rss-curation/scripts/digest.mjs",
);

describe("digest", () => {
	let tmpDir;
	let dbPath;
	let outDir;

	beforeEach(async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rss-digest-"));
		dbPath = path.join(tmpDir, "test.db");
		outDir = path.join(tmpDir, "digests");

		const { openDb, insertArticle, writeScores } = await import(
			`${DB_MOD}?t=${Date.now()}`
		);
		const db = openDb(dbPath);
		insertArticle(db, {
			url: "https://example.com/top",
			title: "Top Pick Article",
			feedName: "Tech Blog",
			feedUrl: "https://tech.com/rss",
			publishedAt: "2025-07-21T10:00:00Z",
			summary: "This is a top article about AI agents",
		});
		insertArticle(db, {
			url: "https://example.com/mid",
			title: "Also Noted Article",
			feedName: "Dev Blog",
			feedUrl: "https://dev.com/rss",
			publishedAt: "2025-07-21T11:00:00Z",
			summary: "A decent article about web perf",
		});
		insertArticle(db, {
			url: "https://example.com/low",
			title: "Low Score Noise",
			feedName: "Spam Feed",
			feedUrl: "https://spam.com/rss",
			publishedAt: "2025-07-21T12:00:00Z",
			summary: "Not interesting",
		});
		writeScores(db, [
			{
				url: "https://example.com/top",
				score: 9.2,
				scoreReason: "Directly relevant AI agent architecture",
				tags: ["ai", "agents"],
			},
			{
				url: "https://example.com/mid",
				score: 6.5,
				scoreReason: "Web performance topic",
				tags: ["web", "performance"],
			},
			{
				url: "https://example.com/low",
				score: 2.0,
				scoreReason: "Spam content",
				tags: ["spam"],
			},
		]);
		db.close();
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	const load = async () => ({
		...(await import(`${DIGEST_MOD}?t=${Date.now()}`)),
		...(await import(`${DB_MOD}?t=${Date.now()}`)),
	});
	const addScored = (m, article, score) => {
		const db = m.openDb(dbPath);
		m.insertArticle(db, { feedName: "F", feedUrl: "f", ...article });
		m.writeScores(db, [{ url: article.url, score, scoreReason: "r", tags: [] }]);
		db.close();
	};

	it("groups by publication day and writes one file per day", async () => {
		const m = await load();
		addScored(m, { url: "https://example.com/other-day", title: "Other Day", publishedAt: "2025-07-22T09:00:00Z" }, 8);
		const results = m.generateDigest(dbPath, { outDir });

		assert.deepEqual(Object.keys(results).sort(), ["2025-07-21", "2025-07-22"]);
		assert.ok(results["2025-07-21"].includes("# RSS Digest \u2014 2025-07-21"));
		assert.ok(results["2025-07-21"].includes("Top Pick Article"));
		assert.ok(results["2025-07-21"].includes("Also Noted Article"));
		assert.ok(!results["2025-07-21"].includes("Low Score Noise"));
		assert.ok(!results["2025-07-21"].includes("Other Day"));
		assert.ok(fs.readFileSync(path.join(outDir, "2025-07-22.md"), "utf8").includes("Other Day"));
		assert.ok(fs.existsSync(path.join(outDir, "2025-07-21.md")));
	});

	it("does not repeat articles already digested", async () => {
		const m = await load();
		m.generateDigest(dbPath, { outDir });

		assert.deepEqual(m.generateDigest(dbPath, { outDir }), {});
	});

	it("merges a late arrival into its day's file and returns only the new article", async () => {
		const m = await load();
		m.generateDigest(dbPath, { outDir });
		addScored(m, { url: "https://example.com/late", title: "Late Arrival", publishedAt: "2025-07-21T20:00:00Z" }, 8);

		const results = m.generateDigest(dbPath, { outDir });

		assert.deepEqual(Object.keys(results), ["2025-07-21"]);
		assert.ok(results["2025-07-21"].includes("Late Arrival"));
		assert.ok(!results["2025-07-21"].includes("Top Pick Article"));
		const file = fs.readFileSync(path.join(outDir, "2025-07-21.md"), "utf8");
		assert.ok(file.includes("Late Arrival") && file.includes("Top Pick Article"));
		assert.ok(file.includes("Also Noted Article"));
		assert.equal(fs.readdirSync(outDir).length, 1);
	});

	it("printed numbers resolve to the same article as the day's file", async () => {
		const m = await load();
		m.generateDigest(dbPath, { outDir });
		addScored(m, { url: "https://example.com/late-top", title: "Late Top", publishedAt: "2025-07-21T20:00:00Z" }, 9.5);
		addScored(m, { url: "https://example.com/late-mid", title: "Late Mid", publishedAt: "2025-07-21T21:00:00Z" }, 8);

		const printed = m.generateDigest(dbPath, { outDir })["2025-07-21"];
		const file = fs.readFileSync(path.join(outDir, "2025-07-21.md"), "utf8");

		const numbered = (md) => new Map([...md.matchAll(/#(\d+) \u00b7 ([^(*]+)/g)].map((x) => [x[2].trim(), Number(x[1])]));
		const inFile = numbered(file);
		assert.deepEqual([...inFile.keys()], ["Late Top", "Top Pick Article", "Late Mid", "Also Noted Article"]);
		assert.deepEqual([...inFile.values()], [1, 2, 3, 4]);
		assert.deepEqual([...numbered(printed).values()], [1, 3]);
		for (const [title, n] of numbered(printed)) assert.equal(inFile.get(title), n, title);
		assert.ok(!printed.includes("Top Pick Article"));
	});

	it("selects articles fetched on an earlier day under their publication day", async () => {
		const m = await load();
		addScored(m, { url: "https://example.com/backfill", title: "Fetched Earlier", publishedAt: "2025-07-20T10:00:00Z" }, 8);
		const db = m.openDb(dbPath);
		db.prepare("UPDATE articles SET fetched_at = '2020-01-01T00:00:00.000Z' WHERE url = ?").run("https://example.com/backfill");
		db.close();

		const results = m.generateDigest(dbPath, { outDir });

		assert.ok(results["2025-07-20"].includes("Fetched Earlier"));
		assert.equal(Object.values(results).filter((md) => md.includes("Fetched Earlier")).length, 1);
	});

	it("labels the cumulative file without the current threshold", async () => {
		const m = await load();
		m.generateDigest(dbPath, { outDir });
		addScored(m, { url: "https://example.com/late", title: "Late Arrival", publishedAt: "2025-07-21T20:00:00Z" }, 9);
		const printed = m.generateDigest(dbPath, { outDir, minScore: 9 })["2025-07-21"];

		const file = fs.readFileSync(path.join(outDir, "2025-07-21.md"), "utf8");
		assert.ok(!/\u2265\d/.test(file) && !file.includes("score 9"));
		assert.ok(printed.includes("\u22659/10"));
	});

	it("respects minScore", async () => {
		const m = await load();
		const results = m.generateDigest(dbPath, { outDir, minScore: 9 });

		assert.ok(results["2025-07-21"].includes("Top Pick Article"));
		assert.ok(!results["2025-07-21"].includes("Also Noted Article"));
	});

	it("does not write files when outDir is not given", async () => {
		const m = await load();
		assert.ok(m.generateDigest(dbPath)["2025-07-21"]);
		assert.ok(!fs.existsSync(outDir));
	});
});
