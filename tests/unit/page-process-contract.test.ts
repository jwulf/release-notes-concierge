import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// QA6 — cross-slice coherence guard (epic #1, QA epic #6).
//
// This is the guard #4's own home-page.test.ts could never be: it verifies the
// SEAM between the approval page (sub-issue #4) and the BPMN process (sub-issue #3),
// the exact place a bug hid where each slice's isolated self-test was green.
//
// The original wiring published `release-notes-concierge.approve` /
// `.request-changes` from the page, but the process's await-approval catch only ever
// subscribes to `release-notes-concierge.approval-decision`. Neither page message
// could ever correlate, so the human's Approve/Request-changes click would park the
// token at the catch forever — publish was unreachable through the real UI even
// though README promises "Approve advances to publish". Each slice tested itself and
// passed; the divergence lived only in the integrated tree.
//
// These assertions fail the moment the page and the process disagree again on:
//   (a) the message NAME a page action publishes vs. what the BPMN catches, and
//   (b) the `decision` payload the exclusive gateway routes on vs. what Approve sends.

const ROOT = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
);
const PAGES_DIR = path.join(ROOT, "pages");
const PROCESSES_DIR = path.join(ROOT, "processes");

interface MessageAction {
	kind?: string;
	message?: string;
	correlationKeyField?: string;
	variables?: Record<string, unknown>;
}

/** Recursively collect every `publishMessage` action declared in a page tree. */
function collectPublishActions(node: unknown, out: MessageAction[]): void {
	if (Array.isArray(node)) {
		for (const child of node) collectPublishActions(child, out);
		return;
	}
	if (node && typeof node === "object") {
		const obj = node as Record<string, unknown>;
		if (obj.kind === "publishMessage" && typeof obj.message === "string") {
			out.push(obj as MessageAction);
		}
		for (const v of Object.values(obj)) collectPublishActions(v, out);
	}
}

function pageFiles(): string[] {
	return readdirSync(PAGES_DIR)
		.filter((f) => f.endsWith(".page.json"))
		.map((f) => path.join(PAGES_DIR, f));
}

function bpmnFiles(): string[] {
	return readdirSync(PROCESSES_DIR)
		.filter((f) => f.endsWith(".bpmn"))
		.map((f) => path.join(PROCESSES_DIR, f));
}

/** All `bpmn:message` names declared across every process model. */
function declaredMessageNames(): Set<string> {
	const names = new Set<string>();
	for (const file of bpmnFiles()) {
		const xml = readFileSync(file, "utf8");
		for (const m of xml.matchAll(/<bpmn:message\b[^>]*\bname="([^"]+)"/g)) {
			names.add(m[1]);
		}
	}
	return names;
}

/** All publishMessage actions declared across every page. */
function pagePublishActions(): MessageAction[] {
	const actions: MessageAction[] = [];
	for (const file of pageFiles()) {
		const page = JSON.parse(readFileSync(file, "utf8"));
		collectPublishActions(page, actions);
	}
	return actions;
}

describe("page ↔ process message-name conformance (seam #3↔#4)", () => {
	it("every message a page publishes is one the BPMN actually catches", () => {
		const declared = declaredMessageNames();
		assert.ok(
			declared.size > 0,
			"expected at least one bpmn:message across processes/*.bpmn",
		);
		const actions = pagePublishActions();
		assert.ok(
			actions.length > 0,
			"expected at least one publishMessage action across pages/*.page.json",
		);
		for (const a of actions) {
			assert.ok(
				declared.has(a.message as string),
				`page publishes "${a.message}" but no bpmn:message declares it ` +
					`(declared: ${[...declared].join(", ")}). A page action whose ` +
					`message name the process never catches parks the token forever.`,
			);
		}
	});
});

describe("gateway decision contract (seam #3↔#4)", () => {
	// The exclusive gateway routes to `publish` on a specific `decision` value; the
	// page's Approve action must send exactly that value or approval can never reach
	// publish. We read the routed value out of the BPMN condition so the guard tracks
	// the process, not a hard-coded literal.
	function approveDecisionValueFromBpmn(): string {
		for (const file of bpmnFiles()) {
			const xml = readFileSync(file, "utf8");
			// Match a condition like: =decision = "approve"
			const m = xml.match(
				/decision\s*=\s*"([^"]+)"\s*<\/bpmn:conditionExpression>/,
			);
			if (m) return m[1];
		}
		throw new Error(
			'no `=decision = "..."` gateway condition found in processes/*.bpmn',
		);
	}

	it("the Approve action sends the decision value the publish gateway routes on", () => {
		const expected = approveDecisionValueFromBpmn();
		const actions = pagePublishActions();
		const approve = actions.find((a) => a.variables?.decision === expected);
		assert.ok(
			approve,
			`no page action sends decision="${expected}" — the value the exclusive ` +
				`gateway requires to route an approval to publish. Approve would fall ` +
				`through to the request-changes/revise default and never publish.`,
		);
	});
});
