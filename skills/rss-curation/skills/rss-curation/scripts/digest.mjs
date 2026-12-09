import fs from "node:fs";
import path from "node:path";
import { openDb, getUndigested, getDigestedOnDay, markDigested } from "./db.mjs";

const TOP_THRESHOLD = 7;
const DEFAULT_MIN_SCORE = 6;

function safeParseTags(raw) {
	if (!raw) return [];
	try {
		return JSON.parse(raw);
	} catch {
		return [];
	}
}

function timeAgo(isoDate) {
	const diffMs = Date.now() - new Date(isoDate).getTime();
	const hours = Math.floor(diffMs / 3_600_000);
	if (hours < 1) return "just now";
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	return `${days}d ago`;
}

function renderTopPick(article, index) {
	const tags = safeParseTags(article.tags);
	const lines = [
		`### #${index + 1} \u00b7 ${article.title} (${article.score})`,
		"",
		`- **Source:** ${article.feed_name} \u00b7 ${timeAgo(article.published_at)}`,
		`- **Why:** ${article.score_reason}`,
	];
	if (tags.length) lines.push(`- **Tags:** ${tags.join(", ")}`);
	lines.push(`- **Link:** ${article.url}`, "");
	return lines.join("\n");
}

function renderAlsoNoted(article, index) {
	const reason = article.score_reason || "";
	return `- **#${index + 1} \u00b7 ${article.title}** (${article.score}) \u2014 ${article.feed_name} \u00b7 ${article.url} \u00b7 ${reason}`;
}

function renderDigest(date, ranked, { show = ranked, label }) {
	const rankOf = new Map(ranked.map((a, i) => [a.id, i]));
	const shown = new Set(show.map((a) => a.id));
	const topPicks = ranked.filter((a) => a.score >= TOP_THRESHOLD && shown.has(a.id));
	const alsoNoted = ranked.filter((a) => a.score < TOP_THRESHOLD && shown.has(a.id));

	const lines = [`# RSS Digest \u2014 ${date}`, "", `> ${label(show.length)}`, ""];

	if (topPicks.length > 0) {
		lines.push("## \u2b50 Top Picks", "");
		topPicks.forEach((a) => lines.push(renderTopPick(a, rankOf.get(a.id))));
		lines.push("---", "");
	}

	if (alsoNoted.length > 0) {
		lines.push(`## Also Noted (score below ${TOP_THRESHOLD})`, "");
		alsoNoted.forEach((a) => lines.push(renderAlsoNoted(a, rankOf.get(a.id))));
		lines.push("", "---", "");
	}

	lines.push(
		"*Feed: \ud83d\udc4d #id \u00b7 \ud83d\udc4e #id \u2014 reply with feedback to improve future digests*",
		"",
	);

	return lines.join("\n");
}

function publicationDay(article) {
	return (article.published_at || article.fetched_at).slice(0, 10);
}

function groupByDay(articles) {
	const days = new Map();
	for (const article of articles) {
		const day = publicationDay(article);
		if (!days.has(day)) days.set(day, []);
		days.get(day).push(article);
	}
	return days;
}

function byScoreThenDate(a, b) {
	return b.score - a.score || (b.published_at ?? "").localeCompare(a.published_at ?? "");
}

/**
 * Digest every scored article above the threshold that no earlier digest showed.
 * Files are named by publication day; a late arrival is merged into its day's file.
 * Returns { day: markdown } holding only the new articles.
 */
export function generateDigest(dbPath, options = {}) {
	const minScore = options.minScore ?? DEFAULT_MIN_SCORE;
	const db = openDb(dbPath);
	try {
		const batch = groupByDay(getUndigested(db, minScore));
		const results = {};
		for (const [day, articles] of batch) {
			const ranked = [...getDigestedOnDay(db, day), ...articles].sort(byScoreThenDate);
			results[day] = renderDigest(day, ranked, {
				show: articles,
				label: (n) => `${n} new articles at or above your relevance threshold (\u2265${minScore}/10)`,
			});
			if (!options.outDir) continue;
			fs.mkdirSync(options.outDir, { recursive: true });
			fs.writeFileSync(
				path.join(options.outDir, `${day}.md`),
				renderDigest(day, ranked, { label: (n) => `${n} articles digested for this day` }),
			);
		}
		markDigested(db, [...batch.values()].flat().map((a) => a.id));
		return results;
	} finally {
		db.close();
	}
}
