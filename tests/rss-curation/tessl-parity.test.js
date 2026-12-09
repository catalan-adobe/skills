import { it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../skills/rss-curation");
const COPY = path.join(ROOT, "skills/rss-curation");
const REQUIRED = ["SKILL.md", "references", "scripts"];
const OPTIONAL = ["assets"];

function files(dir) {
	return fs
		.readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter((e) => e.isFile() && !e.parentPath.includes("node_modules"))
		.map((e) => path.relative(dir, path.join(e.parentPath, e.name)));
}

it("tessl copy has the same files as the canonical skill", () => {
	for (const entry of [...REQUIRED, ...OPTIONAL]) {
		const src = path.join(ROOT, entry);
		const dst = path.join(COPY, entry);
		assert.equal(fs.existsSync(dst), fs.existsSync(src), `${entry}: exists on only one side`);
		if (REQUIRED.includes(entry)) assert.ok(fs.existsSync(src), `${entry} is missing from the canonical skill`);
		if (!fs.existsSync(src)) continue;
		const isDir = fs.statSync(src).isDirectory();
		const srcFiles = isDir ? files(src).sort() : [""];
		const dstFiles = isDir ? files(dst).sort() : [""];
		assert.deepEqual(dstFiles, srcFiles, `${entry}: file lists differ from the tessl copy`);
		for (const rel of srcFiles) {
			const a = fs.readFileSync(path.join(src, rel));
			const b = fs.readFileSync(path.join(dst, rel));
			assert.ok(a.equals(b), `${path.join(entry, rel)} differs from the tessl copy; re-copy it`);
		}
	}
});
