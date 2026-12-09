import test from "node:test";
import assert from "node:assert/strict";
import { urlKey, titleKey, triage } from "../../skills/rss-curation/scripts/triage.mjs";
import { openDb, insertArticle } from "../../skills/rss-curation/scripts/db.mjs";

test("urlKey ignores www, query, trailing slash", () => {
	assert.equal(urlKey("https://www.A.com/x/?utm=1"), urlKey("https://a.com/x"));
});

test("titleKey skips short titles", () => {
	assert.equal(titleKey("v1.2.0"), null);
});

test("triage drops stale and duplicates, auto-scores releases", () => {
	const path = `/tmp/triage-${process.pid}.db`;
	const db = openDb(path);
	const now = new Date().toISOString();
	const old = "2020-01-01T00:00:00.000Z";
	const add = (url, title, feedUrl, publishedAt) =>
		insertArticle(db, { url, title, feedUrl, feedName: feedUrl, publishedAt });
	add("https://a.com/post", "A reasonably long article title here", "f1", now);
	add("https://hn.com/1", "A reasonably long article title here", "f2", now);
	add("https://a.com/old", "Some old unrelated article title text", "f1", old);
	add("https://gh.com/r/1", "v1.0.0", "rel", now);
	add("https://gh.com/s/1", "v1.0.0", "rel", now);
	add("https://gh.com/s/2", "0.2.0-alpha.3", "rel", now);
	db.close();
	const cfg = { feeds: [{ url: "rel", tier: "release" }, { url: "f1" }, { url: "f2", tier: "aggregator" }] };
	const s = triage(path, cfg);
	assert.deepEqual(s, { stale: 1, duplicate: 1, prerelease: 1, release: 2, remaining: 1 });
});
