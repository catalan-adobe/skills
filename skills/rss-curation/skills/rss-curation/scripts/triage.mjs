import { openDb } from "./db.mjs";

const RELEASE_SCORE = 7;
const MIN_TITLE_LEN = 10;
const PRERELEASE = /(^|[-.\s_])(alpha|beta|rc|nightly|canary)(?![a-z])/i;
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

// "@scope/pkg@1.2.3" and "pkg@1.2.3" name a package; only the version can be a channel.
function withoutPackage(name) {
	return name.replace(/(^|\s)@?[\w.-]+(?:\/[\w.-]+)?@/, "$1");
}

export function isPrerelease(title, url) {
	const name = withoutPackage(title || "");
	const tag = withoutPackage(releaseTag(url));
	const candidates = [name, name.split("/").pop(), tag.split("/").pop()];
	return candidates.some((s) => PRERELEASE.test(s));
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
