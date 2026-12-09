import fs from "node:fs";
import path from "node:path";
import { openDb, getUndigested, markDigested } from "./db.mjs";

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

function renderDigest(date, scored, minScore) {
	const topPicks = scored.filter((a) => a.score >= TOP_THRESHOLD);
	const alsoNoted = scored.filter(
		(a) => a.score >= minScore && a.score < TOP_THRESHOLD,
	);

	const lines = [
		`# RSS Digest \u2014 ${date}`,
		"",
		`> ${scored.length} new articles at or above your relevance threshold (\u2265${minScore}/10)`,
		"",
	];

	let idCounter = 0;

	if (topPicks.length > 0) {
		lines.push("## \u2b50 Top Picks", "");
		topPicks.forEach((a) => {
			lines.push(renderTopPick(a, idCounter));
			idCounter++;
		});
		lines.push("---", "");
	}

	if (alsoNoted.length > 0) {
		lines.push(`## Also Noted (score ${minScore}\u2013${TOP_THRESHOLD})`, "");
		alsoNoted.forEach((a) => {
			lines.push(renderAlsoNoted(a, idCounter));
			idCounter++;
		});
		lines.push("", "---", "");
	}

	lines.push(
		"*Feed: \ud83d\udc4d #id \u00b7 \ud83d\udc4e #id \u2014 reply with feedback to improve future digests*",
		"",
	);

	return lines.join("\n");
}

function freeFilePath(outDir, date) {
	let candidate = path.join(outDir, `${date}.md`);
	for (let n = 2; fs.existsSync(candidate); n++) {
		candidate = path.join(outDir, `${date}-${n}.md`);
	}
	return candidate;
}

export function generateDigest(dbPath, date, options = {}) {
	const minScore = options.minScore ?? DEFAULT_MIN_SCORE;
	const db = openDb(dbPath);
	try {
		const articles = getUndigested(db, minScore);
		if (articles.length === 0) return null;
		const md = renderDigest(date, articles, minScore);
		if (options.outDir) {
			fs.mkdirSync(options.outDir, { recursive: true });
			fs.writeFileSync(freeFilePath(options.outDir, date), md);
		}
		markDigested(db, articles.map((a) => a.id));
		return md;
	} finally {
		db.close();
	}
}
