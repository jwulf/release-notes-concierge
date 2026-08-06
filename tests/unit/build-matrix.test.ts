import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// QA6 — build-matrix integrity guard (epic #1, QA epic #6).
//
// The app is host-agnostic: it must typecheck under BOTH Node (tsc, via
// tsconfig.check.json) and Deno (deno check, in CI). The risk this guard closes is
// ASYMMETRY between the two host checks: CI's `deno check` step originally listed
// only `main.ts 'workers/**/*.ts' 'tests/**/*.ts'` and omitted `app/**/*.ts`, even
// though the Node typecheck includes it. A Deno-only breakage in app/ (a Node global,
// a missing `node:` protocol, an API absent on Deno) would then pass CI unnoticed.
//
// This test pins the invariant: every source root the Node typecheck checks and that
// actually contains TypeScript is also covered by CI's Deno check. It fails the
// moment the two host scopes drift apart again.

const ROOT = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
);

function read(rel: string): string {
	return readFileSync(path.join(ROOT, rel), "utf8");
}

/** Include globs from tsconfig.check.json (the Node typecheck scope). */
function tsconfigIncludes(): string[] {
	// tsconfig files permit comments/trailing commas in TS tooling, but ours is plain
	// JSON; parse directly.
	const cfg = JSON.parse(read("tsconfig.check.json")) as {
		include?: string[];
	};
	return cfg.include ?? [];
}

/** The single `deno check ...` command line from the CI workflow. */
function ciDenoCheckCommand(): string {
	const ci = read(".github/workflows/ci.yml");
	// Locate the `deno check …` invocation itself rather than requiring it to sit on
	// the same line as `run:`. This survives a refactor to a `run: |` multi-line block
	// or a step rename/move — the guard tracks the actual command, not its YAML shape.
	const line = ci
		.split("\n")
		.map((l) => l.trim())
		.map((l) => l.replace(/^run:\s*/, ""))
		.find((l) => l.startsWith("deno check"));
	assert.ok(
		line,
		"CI must contain a `deno check` step — the host-agnostic guard",
	);
	return line as string;
}

/** Does a directory (recursively) contain at least one *.ts file? */
function hasTsFiles(dir: string): boolean {
	if (!existsSync(dir)) return false;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (hasTsFiles(full)) return true;
		} else if (entry.name.endsWith(".ts")) {
			return true;
		}
	}
	return false;
}

describe("build-matrix: CI Deno check mirrors the Node typecheck scope", () => {
	it("covers every tsconfig source root that actually contains TypeScript", () => {
		const denoCmd = ciDenoCheckCommand();
		const uncovered: string[] = [];

		for (const inc of tsconfigIncludes()) {
			// A concrete file (e.g. main.ts) must be named verbatim; a glob root
			// (e.g. app/**/*.ts) is satisfied if the command references that root dir.
			if (inc.endsWith(".ts") && !inc.includes("*")) {
				if (existsSync(path.join(ROOT, inc)) && !denoCmd.includes(inc)) {
					uncovered.push(inc);
				}
				continue;
			}
			const rootDir = inc.split("/")[0];
			if (!hasTsFiles(path.join(ROOT, rootDir))) continue; // empty/non-.ts root
			// Accept either the exact glob or a reference to the root directory.
			if (!denoCmd.includes(inc) && !denoCmd.includes(`${rootDir}/`)) {
				uncovered.push(inc);
			}
		}

		assert.deepEqual(
			uncovered,
			[],
			`CI's \`deno check\` omits source root(s) the Node typecheck covers: ` +
				`${uncovered.join(", ")}. A Deno-only breakage there would slip through ` +
				`CI. Add the missing glob to the "Typecheck (Deno)" step in ` +
				`.github/workflows/ci.yml.\nCI command: ${denoCmd}`,
		);
	});

	it("includes app/ specifically (the root that was previously omitted)", () => {
		const denoCmd = ciDenoCheckCommand();
		if (hasTsFiles(path.join(ROOT, "app"))) {
			assert.ok(
				denoCmd.includes("app/"),
				"app/ contains TypeScript but CI's deno check does not cover it",
			);
		}
	});
});
