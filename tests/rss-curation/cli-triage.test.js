import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLI = path.resolve(import.meta.dirname, "../../skills/rss-curation/scripts/rss-feed.mjs");
const DB_MOD = path.resolve(import.meta.dirname, "../../skills/rss-curation/scripts/db.mjs");

describe("triage CLI flags", () => {
	let tmpDir;
	let dbPath;
	let cfg;

	beforeEach(async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rss-cli-triage-"));
		dbPath = path.join(tmpDir, "t.db");
		cfg = path.join(tmpDir, "config.yaml");
		fs.writeFileSync(cfg, "feeds:\n  - name: F\n    url: f\n");
		const { openDb, insertArticle } = await import(`${DB_MOD}?t=${Date.now()}`);
		const db = openDb(dbPath);
		const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
		insertArticle(db, { url: "https://a.com/x", title: "Some article", feedName: "F", feedUrl: "f", publishedAt: twoDaysAgo });
		db.close();
	});

	afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

	for (const args of [["--max-age-days"], ["--max-age-days", "-5"], ["--max-age-days", "abc"]]) {
		it(`rejects ${args.join(" ")} without changing scores`, async () => {
			const res = spawnSync("node", [CLI, "triage", "--config", cfg, "--db", dbPath, ...args], { encoding: "utf8" });
			assert.notEqual(res.status, 0);
			assert.match(res.stderr, /--max-age-days must be a number >= 0/);
			const { openDb } = await import(`${DB_MOD}?t=${Date.now()}`);
			const db = openDb(dbPath);
			assert.equal(db.prepare("SELECT score FROM articles").get().score, null);
			db.close();
		});
	}
});
