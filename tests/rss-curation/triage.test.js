import fs from "node:fs";
import os from "node:os";
import pathMod from "node:path";
import { spawnSync } from "node:child_process";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { urlKey, titleKey, triage, isPrerelease } from "../../skills/rss-curation/scripts/triage.mjs";
import { openDb, insertArticle } from "../../skills/rss-curation/scripts/db.mjs";

const tmpDirs = [];
function tmpDbPath() {
	const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "triage-"));
	tmpDirs.push(dir);
	return pathMod.join(dir, "t.db");
}
after(() => tmpDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

test("urlKey ignores www, query, trailing slash", () => {
	assert.equal(urlKey("https://www.A.com/x/?utm_source=1"), urlKey("https://a.com/x"));
});

test("urlKey keeps identity query params, drops tracking ones", () => {
	assert.notEqual(
		urlKey("https://youtube.com/watch?v=AAA"),
		urlKey("https://youtube.com/watch?v=BBB"),
	);
	assert.equal(
		urlKey("https://youtube.com/watch?v=AAA&utm_source=x"),
		urlKey("https://youtube.com/watch?v=AAA"),
	);
});

test("titleKey skips short titles", () => {
	assert.equal(titleKey("v1.2.0"), null);
});

test("triage drops stale and duplicates, auto-scores releases", () => {
	const path = tmpDbPath();
	const db = openDb(path);
	const now = new Date().toISOString();
	const old = "2020-01-01T00:00:00.000Z";
	const add = (url, title, feedUrl, publishedAt) =>
		insertArticle(db, { url, title, feedUrl, feedName: feedUrl, publishedAt });
	add("https://a.com/post", "A reasonably long article title here", "f1", now);
	add("https://hn.com/1", "A reasonably long article title here", "f2", now);
	add("https://a.com/old", "Some old unrelated article title text", "f1", old);
	add("https://gh.com/r/1", "v1.0.0", "rel", now);
	add("https://gh.com/o/r/releases/tag/s1", "v1.0.0", "rel", now);
	add("https://gh.com/s/2", "0.2.0-alpha.3", "rel", now);
	db.close();
	const cfg = { feeds: [{ url: "rel", tier: "release" }, { url: "f1" }, { url: "f2", tier: "aggregator" }] };
	const s = triage(path, cfg);
	assert.deepEqual(s, { stale: 1, duplicate: 1, prerelease: 1, release: 2, remaining: 1 });
});

function run(articles, cfg, opts) {
	const path = tmpDbPath();
	const db = openDb(path);
	for (const a of articles) {
		insertArticle(db, { feedName: a.feedUrl, publishedAt: new Date().toISOString(), ...a });
	}
	db.close();
	const stats = triage(path, cfg, opts);
	const out = openDb(path);
	const scores = out.prepare("SELECT title, score FROM articles ORDER BY id").all();
	out.close();
	return { stats, scores };
}

test("same-feed recurring headline is not a duplicate; cross-feed is", () => {
	const title = "Weekly roundup of everything new";
	const { scores } = run(
		[
			{ url: "https://a.com/1", title, feedUrl: "f1" },
			{ url: "https://a.com/2", title, feedUrl: "f1" },
			{ url: "https://b.com/3", title, feedUrl: "f2" },
		],
		{ feeds: [{ url: "f1" }, { url: "f2" }] },
	);
	assert.deepEqual(scores.map((s) => s.score), [null, null, 0]);
});

test("prerelease detection covers rc1 and tag URLs, not stable releases", () => {
	const { scores } = run(
		[
			{ url: "https://gh.com/o/r/releases/tag/v4.0.0-rc1", title: "v4.0.0-rc1", feedUrl: "rel" },
			{ url: "https://gh.com/o/r/releases/tag/v4.0.0-beta.2", title: "Big release notes", feedUrl: "rel" },
			{ url: "https://gh.com/o/r/releases/tag/v4.0.0", title: "v4.0.0", feedUrl: "rel" },
		],
		{ feeds: [{ url: "rel", tier: "release" }] },
	);
	assert.deepEqual(scores.map((s) => s.score), [0, 0, 7]);
});

test("urlKey keeps ref and escapes values so params cannot collide", () => {
	assert.notEqual(
		urlKey("https://gitlab.com/api/files?ref=v1"),
		urlKey("https://gitlab.com/api/files?ref=v2"),
	);
	assert.notEqual(urlKey("https://a.com/p?a=x%26b%3Dy"), urlKey("https://a.com/p?a=x&b=y"));
});

test("isPrerelease reads the tag, not the repo name, and catches standalone tags", () => {
	assert.equal(isPrerelease("Nightly build", "https://gh.com/o/r/releases/tag/nightly"), true);
	assert.equal(isPrerelease("v2.0.0", "https://gh.com/o/widget-beta-tools/releases/tag/v2.0.0"), false);
	assert.equal(isPrerelease("v1.0.0", "https://gh.com/o/r/releases/tag/v1.0.0"), false);
});

test("short headlines are deduplicated across different feeds", () => {
	const { scores } = run(
		[
			{ url: "https://a.com/1", title: "WebGPU ships", feedUrl: "f1" },
			{ url: "https://b.com/2", title: "WebGPU ships", feedUrl: "f2" },
		],
		{ feeds: [{ url: "f1" }, { url: "f2" }] },
	);
	assert.deepEqual(scores.map((s) => s.score), [null, 0]);
});

test("distinct short technical titles are not duplicates", () => {
	const { scores } = run(
		[
			{ url: "https://a.com/1", title: "Learning C++", feedUrl: "f1" },
			{ url: "https://b.com/2", title: "Learning C#", feedUrl: "f2" },
		],
		{ feeds: [{ url: "f1" }, { url: "f2" }] },
	);
	assert.deepEqual(scores.map((s) => s.score), [null, null]);
});

test("isPrerelease reads tags from gitlab and namespaced release routes", () => {
	const title = "Release notes";
	assert.equal(isPrerelease(title, "https://gitlab.com/g/p/-/releases/v2.0.0-rc1"), true);
	assert.equal(isPrerelease(title, "https://github.com/o/r/releases/tag/pkg/v2.0.0-rc1"), true);
	assert.equal(isPrerelease(title, "https://gitlab.com/g/widget-beta-tools/-/releases/v2.0.0"), false);
});

test("isPrerelease handles repos named releases, channel tags and gitlab subgroups", () => {
	const title = "Release notes";
	assert.equal(isPrerelease(title, "https://github.com/org/releases/releases/tag/nightly"), true);
	assert.equal(isPrerelease(title, "https://github.com/org/r/releases/tag/pkg/nightly"), true);
	assert.equal(isPrerelease(title, "https://gitlab.com/group/releases/widget-beta-tools/-/releases/v2.0.0"), false);
});

test("titles that differ only by combining marks are not duplicates", () => {
	const { scores } = run(
		[
			{ url: "https://a.com/1", title: "\u0928\u092F\u093E \u092A\u0941\u0932 \u0915\u092C \u0916\u0941\u0932\u0947\u0917\u093E", feedUrl: "f1" },
			{ url: "https://b.com/2", title: "\u0928\u092F\u093E \u092A\u0942\u0932 \u0915\u092C \u0916\u0941\u0932\u0947\u0917\u093E", feedUrl: "f2" },
		],
		{ feeds: [{ url: "f1" }, { url: "f2" }] },
	);
	assert.deepEqual(scores.map((s) => s.score), [null, null]);
});

test("isPrerelease: generic /releases/<tag> route, and package names are not channels", () => {
	const title = "Release notes";
	assert.equal(isPrerelease(title, "https://example.com/o/r/releases/v3.0.0-rc1"), true);
	assert.equal(isPrerelease(title, "https://github.com/o/r/releases/tag/packages/rc-slider/v1.0.0"), false);
	assert.equal(isPrerelease(title, "https://github.com/o/r/releases/tag/pkg/nightly"), true);
});

const BUILD = "https://example.com/o/r/builds/1";
const GH = "https://github.com/o/r/releases/tag/";
const PRERELEASE_CASES = [
	// [title, url, expected]
	["widget/nightly", BUILD, true],
	["alpha release for foo/bar", BUILD, true],
	["Nightly build", BUILD, true],
	["packages/rc-slider/v1.0.0", BUILD, false],
	["@ui/rc-slider@1.2.3", BUILD, false],
	["rc-slider@1.2.3", BUILD, false],
	["@ui/rc-slider@1.2.3-rc.1", BUILD, true],
	["Release @ui/rc-slider v1.2.3", BUILD, false],
	["Release rc-slider v1.2.3", BUILD, false],
	["Release @ui/rc-slider v1.2.3-rc.1", BUILD, true],
	["core@3.0.0 and @ui/rc-slider@1.2.3", BUILD, false],
	["core@3.0.0-beta.1 and @ui/rc-slider@1.2.3", BUILD, true],
	["v1.2.0-rc.1@a88c31e", BUILD, true],
	["v1.2.0@a88c31e", BUILD, false],
	["Release", `${GH}@ui/rc-slider@1.2.3`, false],
	["Release", `${GH}@ui/rc-slider@1.2.3-beta.2`, true],
	["Release", `${GH}pkg/nightly`, true],
	["Release", `${GH}packages/rc-slider/v1.0.0`, false],
	["rc@1.2.8", BUILD, false],
	["@scope/beta@1.2.3", BUILD, false],
	["@scope/beta@1.2.3-beta.1", BUILD, true],
	["Release", `${GH}packages/beta/v1.2.3`, false],
	["Release", `${GH}packages/beta/v1.2.3-rc.1`, true],
	["react@canary", BUILD, true],
	["react@canary.4", BUILD, true],
	["canary@1.0.0", BUILD, false],
	["Release", `${GH}main-nightly`, true],
	["Release", `${GH}nightly-20250101`, true],
	["Release", `${GH}canary`, true],
	["Release notes: rc-slider 1.2.3", BUILD, false],
	// package name held fixed, version varied, and the other way round
	["Release @ops/deploy-canary v1.2.3", `${GH}@ops/deploy-canary@1.2.3`, false],
	["Release @ops/deploy-canary v1.2.3-rc.1", BUILD, true],
	["Release @ops/deploy-canary v1.2.3", BUILD, false],
	["v8-to-istanbul@9.3.0-rc.1", BUILD, true],
	["v8-to-istanbul@9.3.0", BUILD, false],
	// version tags with hashes and build metadata
	["Release", `${GH}v19.0.0-rc-f38c22b244-20240704`, true],
	["Release", `${GH}v3.0.0-beta+build.42`, true],
	["Release", `${GH}v3.0.0+build-beta.42`, false],
	["Release", `${GH}v3.0.0+beta`, false],
	// headline and tag on the same article: the tag names the package
	["Release rc v1.2.8", `${GH}rc@1.2.8`, false],
	["Release rc v1.2.8-rc.1", `${GH}rc@1.2.8-rc.1`, true],
	// dated rolling builds, with and without a revision
	["Release", `${GH}nightly-20250101`, true],
	["Nightly 20250101", BUILD, true],
	["Release", `${GH}nightly-20250101-abcd`, true],
	["Release", `${GH}nightly-20250101-1a2b3c4`, true],
	["Release", `${GH}nightly-20250101-xyzzy`, false],
	// dot-separated pre-release suffixes
	["Rails 8.0.0.rc1", BUILD, true],
	["Release", `${GH}v8.0.0.rc1`, true],
	["Rails 8.0.0", BUILD, false],
	["Release", `${GH}v8.0.0`, false],
	// namespaced tags with a scoped package
	["Release", `${GH}@scope/widget/v2.0.0-rc.1`, true],
	["Release", `${GH}@scope/widget/v2.0.0`, false],
	["Release", `${GH}@scope/widget`, false],
	["react@canary.4", BUILD, true],
	// round 13: package prefixes on rolling tags, namespaces, refs
	["Release", `${GH}rc-slider-nightly`, true],
	["Release", `${GH}rc-slider-nightly-20250101-abcd`, true],
	["Release", `${GH}beta-tools-nightly-20250101`, true],
	["Release", `${GH}rc-slider-1.2.3`, false],
	["Release", `${GH}rc-slider`, false],
	["Nightly build", `${GH}nightly/2025.01.01`, true],
	["Release", `${GH}nightly/2025.01.01`, false],
	["Release", `${GH}nightly/v2.0.0`, false],
	["Release", `${GH}nightly/v2.0.0-rc.1`, true],
	["v1.2.0-rc.1@refs/heads/main", BUILD, true],
	["v1.2.0@refs/heads/main", BUILD, false],
	["v1.2.0-rc.1@refs/tags/v1.2.0-rc.1", BUILD, true],
];

for (const [title, url, expected] of PRERELEASE_CASES) {
	test(`isPrerelease(${JSON.stringify(title)}, ${url.replace("https://", "")}) is ${expected}`, () => {
		assert.equal(isPrerelease(title, url), expected);
	});
}

test("triage stays fast on adversarial titles, tags and URLs", () => {
	const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "triage-adv-"));
	tmpDirs.push(dir);
	const mod = new URL("../../skills/rss-curation/scripts/triage.mjs", import.meta.url).href;
	const db = new URL("../../skills/rss-curation/scripts/db.mjs", import.meta.url).href;
	const script = `
		import { isPrerelease, urlKey, triage } from ${JSON.stringify(mod)};
		import { openDb, insertArticle } from ${JSON.stringify(db)};
		const B = "https://example.com/o/r/builds/1";
		const G = "https://github.com/o/r/releases/tag/";
		for (const n of [200, 20000]) {
			isPrerelease("rc" + "1".repeat(n) + "x", B);
			isPrerelease("Release", G + "nightly" + "1".repeat(n) + "x");
			isPrerelease("Release", G + "nightly" + "-1".repeat(n) + "x");
			isPrerelease("Release", G + "v1.0.0-rc" + ".1".repeat(n) + "x");
		}
		urlKey("https://a.com/" + "/".repeat(300000) + "x");
		isPrerelease("Release", "https://a.com/" + "releases/".repeat(100000) + "!");
		isPrerelease("Release", "https://a.com/" + "-/releases/".repeat(100000) + "!");
		isPrerelease("Release", "https://a.com/" + "releases/".repeat(100000) + "x%0Ay");
		isPrerelease("Release", "https://a.com/" + "-/releases/".repeat(100000) + "x%0Ay");
		const path = ${JSON.stringify(pathMod.join(dir, "adv.db"))};
		const d = openDb(path);
		const hostile = ["https://a.com/" + "/".repeat(200000) + "x", "https://a.com/" + "releases/".repeat(50000) + "x%0Ay"];
		hostile.forEach((url, i) => insertArticle(d, { url, title: "Hostile " + i + " long enough title", feedName: "H", feedUrl: "h", publishedAt: new Date().toISOString() }));
		d.close();
		triage(path, { feeds: [{ url: "h", tier: "release" }] });`;
	const res = spawnSync("node", ["--input-type=module", "-e", script], { timeout: 10000, encoding: "utf8" });
	assert.equal(res.error, undefined, "triage must not stall on publisher-controlled input");
	assert.equal(res.status, 0, res.stderr);
});

test("urlKey returns null for missing or invalid URLs so they never share a dedup key", () => {
	assert.equal(urlKey(null), null);
	assert.equal(urlKey(""), null);
	assert.equal(urlKey("not a url"), null);
});

test("articles without a usable URL are not deduplicated against each other", () => {
	const { stats } = run(
		[
			{ url: "", title: "First article without any link", feedUrl: "f1" },
			{ url: "not a url", title: "Second article without any link", feedUrl: "f1" },
		],
		{ feeds: [{ url: "f1" }] },
	);
	assert.equal(stats.duplicate, 0);
	assert.equal(stats.remaining, 2);
});
