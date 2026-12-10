import { openDb } from "./db.mjs";

const RELEASE_SCORE = 7;
const MIN_TITLE_LEN = 10;
// Pre-release detection reads the structure of a release name. It uses no backtracking regexes,
// because titles and tags come from publishers and must never stall triage.
//   - a version ("1.2.0-rc.1", "8.0.0.rc1", "v3.0.0-beta+build.42") is a pre-release when the
//     part after its numeric core holds a channel word; "+build" metadata is ignored;
//   - "<package>@<version>", "<version>@<revision>" and "<scope>/<package>/<version>" resolve to
//     the version, and "<package>@<channel>" ("react@canary") to the channel;
//   - a name with no version is a channel when it is one ("nightly", "widget/nightly"); in a
//     release tag it may also be "<words>-<channel>" followed only by numbers and one revision
//     ("main-nightly", "nightly-20250101-abcd");
//   - the package named by the release tag is never read as a channel, so a package called "rc"
//     with the tag "rc@1.2.8" is stable.
// Limit: without a tag naming the package, a bare package called exactly like a channel in a
// space-separated headline ("Release rc v1.2.3") reads as a channel.
const CHANNELS = new Set(["alpha", "beta", "rc", "nightly", "canary"]);
const STRICT_VERSION = /^v?\d+\.\d+/;
const NUMERIC = /^\d+$/;
const HEX_REVISION = /^[0-9a-f]{4,40}$/i;
const LEADING_PUNCTUATION = "(\"'[";
const TRAILING_PUNCTUATION = ".,;:!)\"']";
const TRACKING_PARAM = /^(utm_|mc_|fbclid$|gclid$|ref_src$)/i;

export function urlKey(raw) {
	try {
		const u = new URL(raw);
		const host = u.hostname.replace(/^www\./, "");
		const params = new URLSearchParams(
			[...u.searchParams].filter(([k]) => !TRACKING_PARAM.test(k)),
		);
		params.sort();
		const query = params.toString();
		return `${host}${u.pathname.replace(/\/+$/, "")}${query ? `?${query}` : ""}`;
	} catch {
		return raw;
	}
}

const TAG_ROUTES = [
	/\/-\/releases\/(.+?)\/?$/,
	/\/releases\/tag\/(.+?)\/?$/,
	/\/tag\/(.+?)\/?$/,
	/\/releases\/(.+?)\/?$/,
];

function releaseTag(url) {
	try {
		const pathname = decodeURIComponent(new URL(url).pathname);
		for (const route of TAG_ROUTES) {
			const m = pathname.match(route);
			if (m) return m[1];
		}
	} catch {
		return "";
	}
	return "";
}

function trimPunctuation(token) {
	let start = 0;
	let end = token.length;
	while (start < end && LEADING_PUNCTUATION.includes(token[start])) start++;
	while (end > start && TRAILING_PUNCTUATION.includes(token[end - 1])) end--;
	return token.slice(start, end);
}

function isChannelId(id) {
	let end = id.length;
	while (end > 0 && id.charCodeAt(end - 1) >= 48 && id.charCodeAt(end - 1) <= 57) end--;
	return CHANNELS.has(id.slice(0, end).toLowerCase());
}

// "canary", "canary4", "canary.4", "rc-1": a channel word followed only by numbers.
function isChannelName(name) {
	const [first, ...rest] = name.split(/[-._]/);
	return isChannelId(first) && rest.every((s) => NUMERIC.test(s));
}

function versionIsPrerelease(version) {
	const ids = version.split("+")[0].replace(/^v/i, "").split(/[-.]/);
	let i = 0;
	while (i < ids.length && NUMERIC.test(ids[i])) i++;
	return ids.slice(i).some(isChannelId);
}

function isRollingTag(name) {
	const segments = name.split(/[-._]/);
	const at = segments.findIndex(isChannelId);
	if (at === -1) return false;
	const tail = segments.slice(at + 1);
	return tail.every((s, k) => NUMERIC.test(s) || (k === tail.length - 1 && HEX_REVISION.test(s)));
}

function readName(token) {
	const name = trimPunctuation(token);
	const parts = name.split("/");
	const last = parts[parts.length - 1];
	const owner = parts.length > 1 ? parts[parts.length - 2] : undefined;
	if (parts.length === 2 && parts[0].startsWith("@") && !last.includes("@")) return { pkg: last };
	const at = last.lastIndexOf("@");
	if (at > 0) {
		const left = last.slice(0, at);
		const right = last.slice(at + 1);
		if (STRICT_VERSION.test(right)) return { pkg: left, version: right };
		if (STRICT_VERSION.test(left)) return { version: left };
		return { pkg: left, channel: right };
	}
	return STRICT_VERSION.test(last) ? { pkg: owner, version: last } : { pkg: owner, channel: last };
}

export function isPrerelease(title, url) {
	const tag = releaseTag(url);
	const tagName = tag ? readName(tag) : {};
	const ownPackage = (tagName.pkg ?? "").toLowerCase();
	const flagged = (r) =>
		r.version === undefined ? r.channel !== undefined && isChannelName(r.channel) : versionIsPrerelease(r.version);
	const fromTitle = (title || "")
		.split(/\s+/)
		.filter((t) => t && trimPunctuation(t).toLowerCase() !== ownPackage)
		.map(readName);
	if (fromTitle.some(flagged)) return true;
	if (!tag) return false;
	return tagName.version === undefined ? isRollingTag((tagName.channel ?? "").toLowerCase()) : versionIsPrerelease(tagName.version);
}

export function titleKey(title) {
	const key = (title || "")
		.normalize("NFC")
		.toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N}+#]+/gu, " ")
		.trim();
	return key.length >= MIN_TITLE_LEN ? key : null;
}

function ensureTierColumn(db) {
	const cols = db.pragma("table_info(articles)").map((c) => c.name);
	if (!cols.includes("tier")) db.exec("ALTER TABLE articles ADD COLUMN tier TEXT");
}

function setScore(db, id, score, reason, tags = []) {
	db.prepare(
		"UPDATE articles SET score = ?, score_reason = ?, tags = ? WHERE id = ?",
	).run(score, reason, JSON.stringify(tags), id);
}

export function triage(dbPath, config, { maxAgeDays = 14 } = {}) {
	const db = openDb(dbPath);
	try {
		ensureTierColumn(db);
		const tiers = new Map((config.feeds || []).map((f) => [f.url, f.tier || "curated"]));
		const setTier = db.prepare(
			"UPDATE articles SET tier = ? WHERE feed_url = ? AND tier IS NOT ?",
		);
		for (const [url, tier] of tiers) setTier.run(tier, url, tier);

		const cutoff = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
		const rows = db.prepare("SELECT * FROM articles ORDER BY id").all();
		const seen = new Map();
		const stats = { stale: 0, duplicate: 0, prerelease: 0, release: 0, remaining: 0 };

		for (const a of rows) {
			const uk = `u:${urlKey(a.url)}`;
			const tk = a.tier === "release" ? null : titleKey(a.title);
			const titleHit = tk ? seen.get(`t:${tk}`) : undefined;
			const sameFeed = titleHit?.feed === a.feed_url;
			const dupOf = seen.get(uk) ?? (sameFeed ? undefined : titleHit);
			const me = { id: a.id, feed: a.feed_url };
			if (!seen.has(uk)) seen.set(uk, me);
			if (tk && !seen.has(`t:${tk}`)) seen.set(`t:${tk}`, me);
			if (a.score != null) continue;

			if (dupOf != null) {
				setScore(db, a.id, 0, `duplicate of #${dupOf.id}`);
				stats.duplicate++;
			} else if (a.published_at && a.published_at < cutoff) {
				setScore(db, a.id, 0, `older than ${maxAgeDays} days`);
				stats.stale++;
			} else if (a.tier === "release" && isPrerelease(a.title, a.url)) {
				setScore(db, a.id, 0, "pre-release");
				stats.prerelease++;
			} else if (a.tier === "release") {
				setScore(db, a.id, RELEASE_SCORE, "release feed (auto)", ["release"]);
				stats.release++;
			} else {
				stats.remaining++;
			}
		}
		return stats;
	} finally {
		db.close();
	}
}
