import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// Guards the approval-page wiring (sub-issue #4). The page is the human's surface
// for approving a drafted release or sending it back for a re-draft. These tests
// pin the message-correlation contract so a future edit can't silently break it or
// cross-wire the two engine actions:
//
//   Approve         -> release-notes-concierge.approval-decision (decision="approve",
//                                                                 correlationKey = draft id)
//   Request changes -> release-notes-concierge.approval-decision (decision="request-changes",
//                                                                 correlationKey = draft id,
//                                                                 feedback captured as `feedback`)
//
// Both actions publish the ONE message the BPMN await-approval catch subscribes to
// (release-notes-concierge.approval-decision); they are distinguished by the
// `decision` payload the exclusive gateway routes on, not by distinct message names.
// (See tests/unit/page-process-contract.test.ts for the cross-slice guard that this
// name matches the process — the seam #4's original self-test could not see.)
//
// Both actions publish the *single* message the BPMN await-approval catch subscribes to
// (approval-decision); the process's exclusive gateway routes on the `decision` variable.
// Correlating on the draft's own primary key (`id`, unique per row/instance) is what
// keeps two concurrent drafts from cross-wiring: an approve/request-changes always
// reaches exactly the instance awaiting that draft. (The cross-slice conformance of this
// message name against the model-derived set is enforced by approval-contract.test.ts.)

const APPROVAL_MESSAGE = "release-notes-concierge.approval-decision";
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
	it("publishes the approval-decision message with decision=approve, correlated by the draft id", () => {
		const g = grid(loadPage());
		// Locate Approve by its wiring shape (publishMessage + decision="approve"),
		// not its UI label: a copy change to the label must not fail this contract test.
		const approve = (g.rowActions ?? []).find(
			(a) =>
				a.action.kind === "publishMessage" &&
				a.action.variables?.decision === "approve",
		);
		assert.ok(approve, "an Approve row action must exist");
		assert.equal(approve.action.kind, "publishMessage");
		assert.equal(
			approve.action.message,
			APPROVAL_MESSAGE,
			"Approve must publish the message the BPMN await-approval catch subscribes to",
		);
		assert.equal(approve.action.correlationKeyField, CORRELATION_KEY_FIELD);
		// The exclusive gateway routes to `publish` only on `decision = "approve"`,
		// so the approve action MUST carry that decision payload or it falls through
		// to the request-changes/revise default and can never reach publish.
		assert.equal(
			approve.action.variables?.decision,
			"approve",
			"Approve must send decision=approve for the gateway to route to publish",
		);
	});
});

describe("home.page.json — request-changes action", () => {
	it("publishes the approval-decision message with a non-approve decision and captures feedback", () => {
		const form = grid(loadPage()).detail?.form;
		assert.ok(form, "the detail view must have a request-changes form");
		assert.equal(form.action.kind, "publishMessage");
		assert.equal(form.action.message, APPROVAL_MESSAGE);
		assert.equal(form.action.correlationKeyField, CORRELATION_KEY_FIELD);
		assert.equal(
			form.action.variables?.decision,
			"request-changes",
			"Request changes must send decision=request-changes",
		);
		// The reviewer's feedback text must be threaded to the revise task.
		assert.equal(
			form.inputKey,
			"feedback",
			"the feedback text must be sent as `feedback`",
		);
	});
});

describe("home.page.json — no decision cross-wire", () => {
	it("approve and request-changes share one message + unique correlation key but carry distinct decisions", () => {
		const g = grid(loadPage());
		const approve = (g.rowActions ?? []).find(
			(a) =>
				a.action.kind === "publishMessage" &&
				a.action.variables?.decision === "approve",
		);
		const form = g.detail?.form;
		assert.ok(approve && form);
		// Both publish the single message the process catches: distinguishing them by
		// message NAME (as the original wiring did) desynchronised the page from the
		// BPMN, which only ever catches `approval-decision`. They are instead told
		// apart by the `decision` payload the gateway routes on.
		assert.equal(approve.action.message, form.action.message);
		assert.notEqual(
			approve.action.variables?.decision,
			form.action.variables?.decision,
			"an approve can never be mistaken for a request-changes",
		);
		// Same correlation key field, which is the draft's own primary key: unique per
		// instance, so neither action can leak into another draft's process instance.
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
