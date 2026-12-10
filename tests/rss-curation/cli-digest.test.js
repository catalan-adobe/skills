import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLI = path.resolve(import.meta.dirname, "../../skills/rss-curation/scripts/rss-feed.mjs");
const DB_MOD = path.resolve(import.meta.dirname, "../../skills/rss-curation/scripts/db.mjs");

describe("digest CLI", () => {
	let tmpDir;
	let dbPath;

	beforeEach(async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rss-cli-digest-"));
		dbPath = path.join(tmpDir, "t.db");
		const { openDb, insertArticle, writeScores } = await import(`${DB_MOD}?t=${Date.now()}`);
		const db = openDb(dbPath);
		insertArticle(db, { url: "https://a.com/x", title: "Some article", feedName: "F", feedUrl: "f", publishedAt: "2025-07-21T10:00:00Z" });
		writeScores(db, [{ url: "https://a.com/x", score: 9, scoreReason: "r", tags: [] }]);
		db.close();
	});

	afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

	for (const dateArgs of [["--date", "1970-01-01"], ["--date=1970-01-01"]]) {
	it(`rejects the removed ${dateArgs.join(" ")} and leaves articles pending`, async () => {
		const res = spawnSync("node", [CLI, "digest", "--db", dbPath, ...dateArgs], { encoding: "utf8" });

		assert.notEqual(res.status, 0);
		assert.match(res.stderr, /--date was removed/);
		const { openDb, getUndigested } = await import(`${DB_MOD}?t=${Date.now()}`);
		const db = openDb(dbPath);
		assert.equal(getUndigested(db, 6).length, 1);
		db.close();
	});
	}

	it("honors --min-score=VALUE the same as --min-score VALUE", async () => {
		const res = spawnSync("node", [CLI, "digest", "--db", dbPath, "--min-score=10"], { encoding: "utf8" });

		assert.equal(res.status, 0);
		assert.match(res.stdout, /No new articles above the threshold/);
		const { openDb, getUndigested } = await import(`${DB_MOD}?t=${Date.now()}`);
		const db = openDb(dbPath);
		assert.equal(getUndigested(db, 6).length, 1);
		db.close();
	});

	for (const args of [["--min-score"], ["--min-score", "-1"], ["--min-score", "abc"], ["--min-score=abc"], ["--min-score="]]) {
		it(`rejects ${args.join(" ")} and leaves articles pending`, async () => {
			const res = spawnSync("node", [CLI, "digest", "--db", dbPath, ...args], { encoding: "utf8" });

			assert.notEqual(res.status, 0);
			assert.match(res.stderr, /--min-score must be a number >= 0/);
			const { openDb, getUndigested } = await import(`${DB_MOD}?t=${Date.now()}`);
			const db = openDb(dbPath);
			assert.equal(getUndigested(db, 6).length, 1);
			db.close();
		});
	}

	it("rejects an --out with no value instead of swallowing the next flag", async () => {
		const res = spawnSync("node", [CLI, "digest", "--db", dbPath, "--out", "--date=1970-01-01"], {
			encoding: "utf8",
			cwd: tmpDir,
		});

		assert.notEqual(res.status, 0);
		assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.startsWith("--")), []);
		const { openDb, getUndigested } = await import(`${DB_MOD}?t=${Date.now()}`);
		const db = openDb(dbPath);
		assert.equal(getUndigested(db, 6).length, 1);
		db.close();
	});
});
