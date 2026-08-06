// QA1 guard (epic #1 / QA epic #6) — release_drafts shape ↔ consumer coherence.
//
// Falsification target from QA1: "prove a missing/incorrect column" in the
// persisted `release_drafts` shape that makes it insufficient for the epic-#1
// target flow (collect → draft → await approval → publish, with a
// request-changes → revise loop).
//
// The defect this guards against (found by QA1, S1): the publish worker
// (workers/publish.ts) and the approval page (pages/home.page.json) both depend
// on a `release_url` column on `release_drafts` — the worker WRITES it when it
// flips a draft to `published`, the page RENDERS it as the detail `linkField`.
// The #2 migration + `releaseDraft` type never declared that column, so at
// runtime `UPDATE release_drafts SET ... release_url = ?` fails with
// "no such column: release_url": the GitHub Release is created but its URL is
// silently lost and the draft never reaches a coherent `published` row.
//
// This is guarded as a CLASS, not an instance: we apply the REAL migration chain
// into SQLite (the exact runtime truth the worker executes against), then assert
// that EVERY column any consumer references — parsed live from the approval page
// and the publish worker, so a future added reference is covered too — exists in
// that persisted schema. Any consumer/schema drift on `release_drafts` fails here.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));

/** Apply the real db/migrations/*.sql chain into a fresh in-memory DB, exactly
 *  as the urban migration runner does (sorted by filename, one statement set per
 *  file), and return the live handle. */
function migratedDb(): DatabaseSync {
	const dir = `${root}/db/migrations`;
	const files = readdirSync(dir)
		.filter((f) => f.endsWith(".sql"))
		.sort();
	const db = new DatabaseSync(":memory:");
	for (const file of files) {
		db.exec(readFileSync(`${dir}/${file}`, "utf8"));
	}
	return db;
}

/** The column set actually present on `release_drafts` after migration. */
function releaseDraftColumns(db: DatabaseSync): Set<string> {
	const rows = db.prepare("PRAGMA table_info(release_drafts)").all() as {
		name: string;
	}[];
	return new Set(rows.map((r) => r.name));
}

/** Recursively collect string values under column-referencing keys within a
 *  page JSON subtree: `field`, any key ending in `Field`, `orderBy.field`, and
 *  `filter[].field`. `inputKey`/`inputLabel` are form-input names, not columns,
 *  and are deliberately excluded. */
function collectFieldRefs(node: unknown, out: Set<string>): void {
	if (Array.isArray(node)) {
		for (const item of node) collectFieldRefs(item, out);
		return;
	}
	if (node === null || typeof node !== "object") return;
	for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
		if (typeof value === "string" && (key === "field" || /Field$/.test(key))) {
			out.add(value);
		} else {
			collectFieldRefs(value, out);
		}
	}
}

/** The `release_drafts` columns the approval page (pages/home.page.json) reads,
 *  parsed live from the dataGrid bound to the release_drafts table. */
function pageColumnRefs(): Set<string> {
	const page = JSON.parse(
		readFileSync(`${root}/pages/home.page.json`, "utf8"),
	) as { nodes: unknown[] };
	const out = new Set<string>();
	// Find every subtree whose data source targets release_drafts and harvest its
	// column references, so this stays scoped to release_drafts even if the page
	// later binds other tables.
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const n of node) visit(n);
			return;
		}
		if (node === null || typeof node !== "object") return;
		const obj = node as Record<string, unknown>;
		const data = obj.data as { table?: string } | undefined;
		if (data && data.table === "release_drafts") {
			collectFieldRefs(obj, out);
		}
		for (const v of Object.values(obj)) visit(v);
	};
	visit(page.nodes);
	return out;
}

/** The `release_drafts` columns the publish worker writes, parsed live from the
 *  `drafts.update(draftId, { ... })` object literal in workers/publish.ts so an
 *  added/removed persisted column is automatically covered. */
function publishWorkerColumnRefs(): Set<string> {
	const src = readFileSync(`${root}/workers/publish.ts`, "utf8");
	const call = src.indexOf("drafts.update(");
	assert.notEqual(
		call,
		-1,
		"guard is stale: workers/publish.ts no longer calls drafts.update(...) — update this parser",
	);
	const open = src.indexOf("{", call);
	const close = src.indexOf("})", open);
	assert.ok(
		open !== -1 && close !== -1 && close > open,
		"could not isolate the drafts.update({...}) object literal in workers/publish.ts",
	);
	const literal = src.slice(open + 1, close);
	const out = new Set<string>();
	for (const m of literal.matchAll(/(?:^|[,{\s])([a-zA-Z_][\w]*)\s*:/g)) {
		out.add(m[1]);
	}
	assert.ok(
		out.size > 0,
		"parsed zero columns from the publish update literal — parser is broken",
	);
	return out;
}

describe("release_drafts shape ↔ consumer coherence (QA1 guard)", () => {
	it("persists every column its consumers reference", () => {
		const db = migratedDb();
		const have = releaseDraftColumns(db);
		db.close();

		const need = new Set<string>([
			...pageColumnRefs(),
			...publishWorkerColumnRefs(),
		]);

		const missing = [...need].filter((c) => !have.has(c)).sort();
		assert.deepEqual(
			missing,
			[],
			`release_drafts is missing column(s) that consumers depend on: ${missing.join(", ")}. ` +
				`Present: ${[...have].sort().join(", ")}. ` +
				"A worker/page references a column the migration chain never created — the persisted " +
				"shape is insufficient for the target flow. Add the column via a new migration and to " +
				"the releaseDraft type in nano.app.json.",
		);
	});

	it("lets the publish worker persist the release URL without a schema error", () => {
		// Direct reproduction of the S1: the exact UPDATE the publish worker issues
		// (workers/publish.ts markPublished) must not raise on the migrated schema.
		const db = migratedDb();
		db.exec(
			"INSERT INTO release_drafts (repo, status, notes_md) VALUES ('o/r', 'awaiting_approval', 'notes')",
		);
		assert.doesNotThrow(() => {
			const stmt = db.prepare(
				'UPDATE "release_drafts" SET "status" = ?, "release_url" = ?, "updated_at" = ? WHERE "id" = ?',
			);
			stmt.run(
				"published",
				"https://github.com/o/r/releases/tag/v1.0.0",
				"2026-01-01T00:00:00Z",
				1,
			);
		}, "publish worker's release_url persistence raised — the release URL would be silently lost");
		const row = db
			.prepare("SELECT status, release_url FROM release_drafts WHERE id = 1")
			.get() as { status: string; release_url: string | null };
		assert.equal(row.status, "published");
		assert.equal(
			row.release_url,
			"https://github.com/o/r/releases/tag/v1.0.0",
			"a published draft must carry the real release URL (no silent loss)",
		);
		db.close();
	});
});
