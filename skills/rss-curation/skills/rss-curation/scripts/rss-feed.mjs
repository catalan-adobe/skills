#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { fetchFeeds } from "./fetch.mjs";
import { openDb, getUnscored } from "./db.mjs";
import { runSearch } from "./search.mjs";
import {
	applyFeedback,
	applyStar,
	listStarred,
	learnFromFeedback,
} from "./feedback.mjs";
import { generateDigest } from "./digest.mjs";
import { initDataDir } from "./setup.mjs";
import { triage } from "./triage.mjs";

const USAGE = [
	"Usage: rss-feed.mjs <subcommand> [options]",
	"",
	"Subcommands:",
	"  fetch      --config <path> --db <path>",
	"  triage     --config <path> --db <path> [--max-age-days <n>]",
	"  unscored   --db <path>",
	"  digest     --db <path> [--out <dir>] [--min-score <n>]",
	"  search     --db <path> --query <text> [--limit <n>]",
	"  feedback   --db <path> --url <url> --signal <+1|-1|up|down>",
	"  star       --db <path> --url <url>",
	"  unstar     --db <path> --url <url>",
	"  starred    --db <path>",
	"  learn      --db <path> --profile <path>",
	"  setup      --data-dir <path>",
].join("\n");

function die(msg) {
	console.error(`${msg}\n\n${USAGE}`);
	process.exit(1);
}

function parseFlags(argv) {
	const flags = {};
	const args = argv.slice(2);
	flags.subcommand = args[0];
	for (let i = 1; i < args.length; i++) {
		if (!args[i].startsWith("--")) continue;
		const [name, inline] = args[i].slice(2).split(/=(.*)/s);
		const key = name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
		if (inline !== undefined) {
			flags[key] = inline;
		} else if (args[i + 1] !== undefined && !args[i + 1].startsWith("--")) {
			flags[key] = args[++i];
		} else {
			flags[key] = true;
		}
	}
	return flags;
}

function requireFlag(flags, name) {
	if (typeof flags[name] !== "string" || flags[name] === "") die(`Missing required flag: --${name}`);
	return flags[name];
}

const COMMANDS = {
	async fetch(flags) {
		const configPath = requireFlag(flags, "config");
		const dbPath = requireFlag(flags, "db");
		const config = yaml.load(fs.readFileSync(configPath, "utf8"));
		const db = openDb(dbPath);
		try {
			const result = await fetchFeeds(config, db);
			console.log(JSON.stringify(result, null, 2));
		} finally {
			db.close();
		}
	},

	async triage(flags) {
		const config = yaml.load(fs.readFileSync(requireFlag(flags, "config"), "utf8"));
		const raw = flags.maxAgeDays;
		const maxAgeDays = raw === undefined ? undefined : Number(raw);
		if (
			raw !== undefined &&
			!(typeof raw === "string" && raw.trim() !== "" && Number.isFinite(maxAgeDays) && maxAgeDays >= 0)
		) {
			die("--max-age-days must be a number >= 0");
		}
		console.log(JSON.stringify(triage(requireFlag(flags, "db"), config, { maxAgeDays }), null, 2));
	},

	async unscored(flags) {
		const dbPath = requireFlag(flags, "db");
		const db = openDb(dbPath);
		try {
			const articles = getUnscored(db);
			console.log(JSON.stringify(articles, null, 2));
		} finally {
			db.close();
		}
	},

	async digest(flags) {
		if (flags.date !== undefined) {
			die("--date was removed: digests now cover every unseen article and are named by publication day");
		}
		const dbPath = requireFlag(flags, "db");
		if (flags.out !== undefined && (typeof flags.out !== "string" || flags.out === "")) {
			die("--out requires a directory");
		}
		const outDir = flags.out;
		const rawMin = flags.minScore;
		const minScore = rawMin === undefined ? undefined : Number(rawMin);
		if (
			rawMin !== undefined &&
			!(typeof rawMin === "string" && rawMin.trim() !== "" && Number.isFinite(minScore) && minScore >= 0)
		) {
			die("--min-score must be a number >= 0");
		}
		const results = generateDigest(dbPath, { outDir, minScore });
		const days = Object.keys(results).sort().reverse();
		if (days.length === 0) console.log("No new articles above the threshold.");
		for (const day of days) console.log(results[day]);
		if (days.length > 1) console.log(`\n> Generated ${days.length} digests: ${days.join(", ")}`);
	},

	async search(flags) {
		const dbPath = requireFlag(flags, "db");
		const query = requireFlag(flags, "query");
		const limit = flags.limit ? Number(flags.limit) : 20;
		console.log(runSearch(dbPath, query, limit));
	},

	async feedback(flags) {
		const dbPath = requireFlag(flags, "db");
		const url = requireFlag(flags, "url");
		const signal = requireFlag(flags, "signal");
		console.log(applyFeedback(dbPath, url, signal));
	},

	async star(flags) {
		const dbPath = requireFlag(flags, "db");
		const url = requireFlag(flags, "url");
		console.log(applyStar(dbPath, url, true));
	},

	async unstar(flags) {
		const dbPath = requireFlag(flags, "db");
		const url = requireFlag(flags, "url");
		console.log(applyStar(dbPath, url, false));
	},

	async starred(flags) {
		const dbPath = requireFlag(flags, "db");
		console.log(listStarred(dbPath));
	},

	async learn(flags) {
		const dbPath = requireFlag(flags, "db");
		const profilePath = requireFlag(flags, "profile");
		console.log(learnFromFeedback(dbPath, profilePath));
	},

	async setup(flags) {
		const dataDir = requireFlag(flags, "dataDir");
		const scriptDir = import.meta.dirname;
		const refsDir = path.resolve(scriptDir, "../references");
		const result = initDataDir(
			dataDir,
			path.join(refsDir, "default-config.yaml"),
			path.join(refsDir, "default-profile.yaml"),
		);
		console.log(JSON.stringify({ ok: true, ...result }, null, 2));
	},
};

async function main() {
	const flags = parseFlags(process.argv);
	if (!flags.subcommand) die("No subcommand provided.");
	const cmd = COMMANDS[flags.subcommand];
	if (!cmd) die(`Unknown subcommand: ${flags.subcommand}`);
	await cmd(flags);
}

main().catch((err) => {
	console.error(err.message);
	process.exit(1);
});
