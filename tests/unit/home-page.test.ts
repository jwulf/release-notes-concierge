import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// Guards the approval-page wiring (sub-issue #4). The page is the human's surface
// for approving a drafted release or sending it back for a re-draft. These tests
// pin the message-correlation contract so a future edit can't silently break it or
// cross-wire the two decisions:
//
//   Approve         -> release-notes-concierge.approval-decision, decision=approve
//                                                                 (correlationKey = draft id)
//   Request changes -> release-notes-concierge.approval-decision, decision=request-changes
//                                                                 (correlationKey = draft id,
//                                                                  feedback captured as `feedback`)
//
// The single `approval-decision` message is the one the BPMN process (#3) actually
// awaits; the `decision` field is the discriminator its gateway routes on. Correlating
// on the draft's own primary key (`id`, unique per row/instance) is what keeps two
// concurrent drafts from cross-wiring: an approve/request-changes always reaches exactly
// the instance awaiting that draft.

const APPROVAL_MESSAGE = "release-notes-concierge.approval-decision";
const APPROVE_DECISION = "approve";
const REQUEST_CHANGES_DECISION = "request-changes";
const CORRELATION_KEY_FIELD = "id";
const DATA_TABLE = "release_drafts";

interface GridColumn {
	field: string;
	header?: string;
}
interface MessageAction {
	kind?: string;
	message: string;
	correlationKeyField: string;
	variables?: Record<string, unknown>;
}
interface RowAction {
	label: string;
	showWhenField?: string;
	action: MessageAction;
}
interface DetailForm {
	title?: string;
	showWhenField?: string;
	inputKey: string;
	action: MessageAction;
}
interface DataGridProps {
	data: { source: string; table: string };
	columns: GridColumn[];
	rowActions?: RowAction[];
	detail?: { form?: DetailForm; fields?: { field: string }[] };
}
interface PageNode {
	type: string;
	props: Record<string, unknown>;
}
interface Page {
	id?: string;
	title?: string;
	nodes: PageNode[];
}

function loadPage(): Page {
	const here = path.dirname(fileURLToPath(import.meta.url));
	const file = path.join(here, "..", "..", "pages", "home.page.json");
	return JSON.parse(readFileSync(file, "utf8")) as Page;
}

function grid(page: Page): DataGridProps {
	const node = page.nodes.find((n) => n.type === "dataGrid");
	assert.ok(node, "home page must have a dataGrid node");
	return node.props as unknown as DataGridProps;
}

describe("home.page.json — structure", () => {
	it("parses as a page with a dataGrid over release_drafts", () => {
		const page = loadPage();
		assert.equal(
			page.id,
			"home",
			"page id must be `home` so it is served at /",
		);
		const g = grid(page);
		assert.equal(g.data.source, "app");
		assert.equal(g.data.table, DATA_TABLE);
	});

	it("surfaces status, target repo and the rendered notes for the reviewer", () => {
		const g = grid(loadPage());
		const columnFields = new Set(g.columns.map((c) => c.field));
		for (const required of ["repo", "status"]) {
			assert.ok(
				columnFields.has(required),
				`grid must show the \`${required}\` column`,
			);
		}
		const detailFields = new Set((g.detail?.fields ?? []).map((f) => f.field));
		assert.ok(
			detailFields.has("notes_md"),
			"the detail view must render notes_md",
		);
	});
});

describe("home.page.json — approve action", () => {
	it("publishes the approval-decision message with decision=approve correlated by the draft id", () => {
		const g = grid(loadPage());
		const approve = (g.rowActions ?? []).find(
			(a) =>
				(a.action.variables as { decision?: string })?.decision ===
				APPROVE_DECISION,
		);
		assert.ok(approve, "an Approve row action must exist");
		assert.equal(approve.action.kind, "publishMessage");
		assert.equal(approve.action.message, APPROVAL_MESSAGE);
		assert.equal(approve.action.correlationKeyField, CORRELATION_KEY_FIELD);
	});
});

describe("home.page.json — request-changes action", () => {
	it("publishes the approval-decision message with decision=request-changes and captures feedback", () => {
		const form = grid(loadPage()).detail?.form;
		assert.ok(form, "the detail view must have a request-changes form");
		assert.equal(form.action.kind, "publishMessage");
		assert.equal(form.action.message, APPROVAL_MESSAGE);
		assert.equal(
			(form.action.variables as { decision?: string })?.decision,
			REQUEST_CHANGES_DECISION,
		);
		assert.equal(form.action.correlationKeyField, CORRELATION_KEY_FIELD);
		// The reviewer's feedback text must be threaded to the revise task.
		assert.equal(
			form.inputKey,
			"feedback",
			"the feedback text must be sent as `feedback`",
		);
	});
});

describe("home.page.json — no message cross-wire", () => {
	it("approve and request-changes share one message + unique key but distinct decisions", () => {
		const g = grid(loadPage());
		const approve = (g.rowActions ?? []).find(
			(a) =>
				(a.action.variables as { decision?: string })?.decision ===
				APPROVE_DECISION,
		);
		const form = g.detail?.form;
		assert.ok(approve && form);
		// Same model-declared message (what the process actually awaits), routed by decision.
		assert.equal(approve.action.message, APPROVAL_MESSAGE);
		assert.equal(form.action.message, APPROVAL_MESSAGE);
		// Distinct decisions: an approve can never be mistaken for a request-changes.
		assert.notEqual(
			(approve.action.variables as { decision?: string })?.decision,
			(form.action.variables as { decision?: string })?.decision,
		);
		// Same correlation key field, which is the draft's own primary key: unique per
		// instance, so neither decision can leak into another draft's process instance.
		assert.equal(
			approve.action.correlationKeyField,
			form.action.correlationKeyField,
		);
		assert.equal(approve.action.correlationKeyField, CORRELATION_KEY_FIELD);
		// And that key is a real column the grid loads for every row.
		const columnFields = new Set(g.columns.map((c) => c.field));
		assert.ok(
			columnFields.has(CORRELATION_KEY_FIELD),
			"the correlation key must be a column present on every row",
		);
	});
});
