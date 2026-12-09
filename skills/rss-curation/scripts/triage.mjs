import { openDb } from "./db.mjs";

const RELEASE_SCORE = 7;
const MIN_TITLE_LEN = 25;
const PRERELEASE = /[-.\s](alpha|beta|rc|nightly|canary)\b/i;

export function urlKey(raw) {
	try {
		const u = new URL(raw);
		const host = u.hostname.replace(/^www\./, "");
		return `${host}${u.pathname.replace(/\/+$/, "")}`.toLowerCase();
	} catch {
		return raw;
	}
}

export function titleKey(title) {
	const key = (title || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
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
		const setTier = db.prepare("UPDATE articles SET tier = ? WHERE feed_url = ?");
		for (const [url, tier] of tiers) setTier.run(tier, url);

		const cutoff = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
		const rows = db.prepare("SELECT * FROM articles ORDER BY id").all();
		const seen = new Map();
		const stats = { stale: 0, duplicate: 0, prerelease: 0, release: 0, remaining: 0 };

		for (const a of rows) {
			const keys = [`u:${urlKey(a.url)}`];
			const tk = a.tier === "release" ? null : titleKey(a.title);
			if (tk) keys.push(`t:${tk}`);
			const dupOf = keys.map((k) => seen.get(k)).find((id) => id != null);
			for (const k of keys) if (!seen.has(k)) seen.set(k, a.id);
			if (a.score != null) continue;

			if (dupOf != null) {
				setScore(db, a.id, 0, `duplicate of #${dupOf}`);
				stats.duplicate++;
			} else if (a.published_at && a.published_at < cutoff) {
				setScore(db, a.id, 0, `older than ${maxAgeDays} days`);
				stats.stale++;
			} else if (a.tier === "release" && PRERELEASE.test(a.title)) {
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
