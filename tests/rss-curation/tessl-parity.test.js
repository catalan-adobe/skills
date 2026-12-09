import { it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../skills/rss-curation");
const COPY = path.join(ROOT, "skills/rss-curation");
const SHARED = ["SKILL.md", "references", "scripts"];

function files(dir) {
	return fs
		.readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter((e) => e.isFile() && !e.parentPath.includes("node_modules"))
		.map((e) => path.relative(dir, path.join(e.parentPath, e.name)));
}

it("tessl copy matches the canonical skill files", () => {
	for (const entry of SHARED) {
		const src = path.join(ROOT, entry);
		const rels = fs.statSync(src).isDirectory() ? files(src) : [""];
		for (const rel of rels) {
			const a = fs.readFileSync(path.join(src, rel));
			const b = fs.readFileSync(path.join(COPY, entry, rel));
			assert.ok(a.equals(b), `${path.join(entry, rel)} differs from the tessl copy; re-copy it`);
		}
	}
});
