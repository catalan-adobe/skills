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

	it("lists scored articles above the threshold, regardless of fetch date", async () => {
		const { generateDigest } = await import(`${DIGEST_MOD}?t=${Date.now()}`);
		const md = generateDigest(dbPath, "2026-01-02", { outDir });

		assert.ok(md.includes("# RSS Digest \u2014 2026-01-02"));
		assert.ok(md.includes("Top Pick Article"));
		assert.ok(md.includes("9.2"));
		assert.ok(md.includes("Also Noted"));
		assert.ok(md.includes("Also Noted Article"));
		assert.ok(!md.includes("Low Score Noise"));
	});

	it("writes the digest file named by the given date", async () => {
		const { generateDigest } = await import(`${DIGEST_MOD}?t=${Date.now()}`);
		generateDigest(dbPath, "2026-01-02", { outDir });

		const content = fs.readFileSync(path.join(outDir, "2026-01-02.md"), "utf8");
		assert.ok(content.includes("Top Pick Article"));
	});

	it("does not repeat articles already digested", async () => {
		const { generateDigest } = await import(`${DIGEST_MOD}?t=${Date.now()}`);
		generateDigest(dbPath, "2026-01-02", { outDir });

		assert.equal(generateDigest(dbPath, "2026-01-03", { outDir }), null);
		assert.ok(!fs.existsSync(path.join(outDir, "2026-01-03.md")));
	});

	it("keeps both batches when two digests share a date", async () => {
		const { generateDigest } = await import(`${DIGEST_MOD}?t=${Date.now()}`);
		const { openDb, insertArticle, writeScores } = await import(`${DB_MOD}?t=${Date.now()}`);
		generateDigest(dbPath, "2026-01-02", { outDir });
		const db = openDb(dbPath);
		insertArticle(db, { url: "https://example.com/late", title: "Late Arrival", feedName: "F", feedUrl: "f", publishedAt: "2026-01-02T20:00:00Z" });
		writeScores(db, [{ url: "https://example.com/late", score: 8, scoreReason: "r", tags: [] }]);
		db.close();

		const md = generateDigest(dbPath, "2026-01-02", { outDir });

		assert.ok(md.includes("Late Arrival") && !md.includes("Top Pick Article"));
		assert.ok(fs.readFileSync(path.join(outDir, "2026-01-02.md"), "utf8").includes("Top Pick Article"));
		assert.ok(fs.readFileSync(path.join(outDir, "2026-01-02-2.md"), "utf8").includes("Late Arrival"));
	});

	it("respects minScore", async () => {
		const { generateDigest } = await import(`${DIGEST_MOD}?t=${Date.now()}`);
		const md = generateDigest(dbPath, "2026-01-02", { outDir, minScore: 9 });

		assert.ok(md.includes("Top Pick Article"));
		assert.ok(!md.includes("Also Noted Article"));
	});
});
