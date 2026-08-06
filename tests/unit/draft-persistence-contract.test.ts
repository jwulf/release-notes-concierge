// QA7 — the seam no single build/QA slice owned: the drafted notes and the
// approval status must reach the `release_drafts` ROW the human reviews.
//
// The `draft`/`revise` tasks are EXTERNAL agent jobs — they emit `notes_md` as a
// process variable only. The approval page (`pages/home.page.json`) renders
// `notes_md` and the reviewer's queue *from the DB row*, and its default tab
// filters `status == "awaiting_approval"`. The build split this across three
// authors (collect worker seeds the row, the agent produces notes, the page reads
// the row), and every QA1–QA6 slice checked its own side:
//   - QA1 checked the row SHAPE + the collect INSERT (not a later write-back);
//   - QA2 checked token reachability + correlation (not DB persistence);
//   - QA3 checked the agent I/O contract at the PROCESS-VARIABLE level (not that
//     `notes_md` lands on the row);
//   - QA6 checked message-name / build-matrix coherence (not status vocabulary).
// So nothing proved the agent's output ever reaches the surface the human approves
// from. Before this guard, the collect worker wrote `status: "collected"` and
// `notes_md: ""`, no step ever produced `"awaiting_approval"` or wrote the notes
// back, so the reviewer's default queue was permanently empty and they would have
// approved a BLANK draft.
//
// This guard makes that coherence machine-checkable, across two axes:
//   (1) every status the page filters/queues on is actually PRODUCED by the
//       pipeline (no orphan status vocabulary), and the default tab is non-orphaned;
//   (2) the pipeline persists the agent's `notes_md` onto the row (a write-back
//       step exists between the agent draft and the await-approval catch), proven
//       both structurally (BPMN) and behaviourally (the persist worker updates the
//       row with the notes + the awaiting-approval status).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { persistDraft } from "../../workers/persist-draft.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) =>
	readFileSync(new URL(rel, `file://${root}`), "utf8");

const pageJson = JSON.parse(read("pages/home.page.json"));
const bpmn = read("processes/release-notes.bpmn");

/** Every status value the page filters/queues on (tab filters + grid filters). */
function pageConsumedStatuses(): {
	defaultTab: string | null;
	all: Set<string>;
} {
	const all = new Set<string>();
	let defaultTab: string | null = null;
	function walkFilter(filter: unknown): string[] {
		if (!Array.isArray(filter)) return [];
		const out: string[] = [];
		for (const f of filter) {
			if (
				f &&
				typeof f === "object" &&
				(f as { field?: string }).field === "status" &&
				typeof (f as { eq?: unknown }).eq === "string"
			) {
				out.push((f as { eq: string }).eq);
			}
		}
		return out;
	}
	function walk(node: unknown): void {
		if (Array.isArray(node)) {
			for (const n of node) walk(n);
			return;
		}
		if (node && typeof node === "object") {
			const obj = node as Record<string, unknown>;
			const tabs = obj.tabs;
			if (Array.isArray(tabs)) {
				tabs.forEach((t, i) => {
					const vals = walkFilter((t as { filter?: unknown }).filter);
					// The runtime (pages.js) uses tabs[0] as the default active filter.
					if (i === 0 && vals.length) defaultTab = vals[0];
					for (const v of vals) all.add(v);
				});
			}
			for (const v of walkFilter(obj.filter)) all.add(v);
			for (const v of Object.values(obj)) walk(v);
		}
	}
	walk(pageJson);
	return { defaultTab, all };
}

/**
 * Every status value the PIPELINE produces: string literals written as `status: "…"`
 * on a persisted row, or exported `*_STATUS = "…"` constants, across all workers.
 */
function pipelineProducedStatuses(): Set<string> {
	const produced = new Set<string>();
	const files = [
		"workers/collect.ts",
		"workers/publish.ts",
		"workers/persist-draft.ts",
	];
	for (const f of files) {
		const src = read(f);
		for (const m of src.matchAll(/\bstatus:\s*"([^"]+)"/g)) produced.add(m[1]);
		for (const m of src.matchAll(/_STATUS\s*=\s*"([^"]+)"/g))
			produced.add(m[1]);
	}
	return produced;
}

function serviceTaskBody(id: string): string {
	const m = new RegExp(
		`<bpmn:serviceTask\\b[^>]*\\bid="${id}"[\\s\\S]*?</bpmn:serviceTask>`,
	).exec(bpmn);
	assert.ok(m, `service task ${id} exists in the BPMN`);
	return m[0];
}

function taskType(id: string): string {
	const m = /<zeebe:taskDefinition\b[^>]*\btype="([^"]+)"/.exec(
		serviceTaskBody(id),
	);
	assert.ok(m, `${id} declares a taskDefinition type`);
	return m[1];
}

const manifest = JSON.parse(read("nano.app.json"));
const workerTypes = new Set<string>(
	(manifest.workers as { taskType: string }[]).map((w) => w.taskType),
);

describe("status vocabulary — every status the approval page reads is produced", () => {
	it("no orphan status: page-consumed statuses ⊆ pipeline-produced statuses", () => {
		const { all: consumed } = pageConsumedStatuses();
		const produced = pipelineProducedStatuses();
		assert.ok(consumed.size > 0, "the page must filter on at least one status");
		for (const s of consumed) {
			assert.ok(
				produced.has(s),
				`page filters drafts on status "${s}", but NO worker ever writes that ` +
					`status (produced: ${[...produced].join(", ")}). Rows with that status ` +
					`never exist, so that view is permanently empty.`,
			);
		}
	});

	it("the reviewer's default queue (tabs[0]) filters on a status the pipeline produces", () => {
		const { defaultTab } = pageConsumedStatuses();
		assert.ok(
			defaultTab,
			"the grid's first tab must scope the reviewer's queue",
		);
		assert.ok(
			pipelineProducedStatuses().has(defaultTab as string),
			`the default "awaiting review" tab filters on status "${defaultTab}", which no ` +
				`worker produces — the reviewer would land on a permanently empty queue.`,
		);
	});
});

describe("write-back — the agent's drafted notes reach the row the human approves from", () => {
	it("a persist/write-back service task sits between the agent draft and await-approval", () => {
		// A worker (not the external agent) must consume notes_md on the path to the catch.
		const persistType = taskType("persist");
		assert.ok(
			workerTypes.has(persistType),
			`the persist step (${persistType}) must be a manifest worker that writes the row, ` +
				`not the external agent job`,
		);
		assert.match(
			serviceTaskBody("persist"),
			/<zeebe:input\b[^>]*source="=notes_md"/,
			"the persist step must consume the agent's notes_md so it can persist it",
		);
		// It must be reachable from both the initial draft and the revise loop, and reach await.
		assert.match(
			bpmn,
			/sourceRef="draft"\s+targetRef="persist"/,
			"draft → persist",
		);
		assert.match(
			bpmn,
			/sourceRef="revise"\s+targetRef="persist"/,
			"revise → persist",
		);
		assert.match(
			bpmn,
			/sourceRef="persist"\s+targetRef="await-approval"/,
			"persist → await-approval",
		);
	});

	it("the persist worker writes notes_md AND the awaiting_approval status onto the row", async () => {
		const patches: Record<string, unknown>[] = [];
		const fakeApp = {
			data: {
				table: () => ({
					update: (_id: unknown, patch: Record<string, unknown>) => {
						patches.push(patch);
						return Promise.resolve(1);
					},
				}),
			},
			log: () => {},
			env: () => undefined,
		} as unknown as Parameters<typeof persistDraft>[1];

		const res = await persistDraft(
			{
				variables: { draftId: 7, notes_md: "## Notes\n- a" },
			} as unknown as Parameters<typeof persistDraft>[0],
			fakeApp,
		);

		assert.equal(patches.length, 1, "persist must write the row exactly once");
		assert.equal(
			patches[0].notes_md,
			"## Notes\n- a",
			"drafted notes persisted to the row",
		);
		assert.equal(
			patches[0].status,
			"awaiting_approval",
			"row transitioned into the reviewer's queue status",
		);
		assert.equal(res.status, "awaiting_approval");
	});

	it("the persist worker fails loudly if no row matched (notes must not be silently dropped)", async () => {
		const fakeApp = {
			data: { table: () => ({ update: () => Promise.resolve(0) }) },
			log: () => {},
			env: () => undefined,
		} as unknown as Parameters<typeof persistDraft>[1];
		await assert.rejects(
			persistDraft(
				{ variables: { draftId: 999, notes_md: "x" } } as unknown as Parameters<
					typeof persistDraft
				>[0],
				fakeApp,
			),
			/no release_drafts row matched/,
		);
	});
});
