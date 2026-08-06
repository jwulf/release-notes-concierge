import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// QA2 — orchestration soundness + message-correlation integrity (epic #1, verifying
// build slices #3 (BPMN) and #4 (approval page)).
//
// This guard owns the *seam* between the two slices: the approval page (#4) is the
// only thing that advances the process past its `await-approval` message catch (#3).
// Each slice was previously tested in isolation, so a fatal cross-slice divergence
// slipped through: the page published `release-notes-concierge.approve` /
// `.request-changes`, but the process subscribes to `release-notes-concierge.approval-decision`
// and branches on a `decision` variable — messages the page never sent. The published
// messages therefore never correlate, the token wedges forever at the catch, and
// `publish` is unreachable (S1).
//
// These tests are the permanent gate for that defect CLASS: every message the page
// publishes must be a message the model actually accepts, and the approve action must
// carry the `decision` the process's approve→publish branch requires. They read the
// model-*derived* accepted-message set (nano-generated/message-io.d.ts) and the BPMN,
// so they can't be satisfied by the page agreeing with itself. Pure text/JSON parsing,
// so they also pass under `deno check`.

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..", "..");

function read(rel: string): string {
	return readFileSync(path.join(repoRoot, rel), "utf8");
}

interface MessageAction {
	kind?: string;
	message: string;
	correlationKeyField: string;
	variables?: Record<string, unknown>;
}

/** Every `publishMessage` action declared anywhere on the home page, with the
 * form's `inputKey` folded into its variables (the runtime sends
 * `{ [inputKey]: value, ...action.variables }`). */
function pagePublishActions(): Array<{ where: string; action: MessageAction }> {
	// biome-ignore lint/suspicious/noExplicitAny: parsing arbitrary declarative page JSON.
	const page: any = JSON.parse(read("pages/home.page.json"));
	const out: Array<{ where: string; action: MessageAction }> = [];
	for (const node of page.nodes ?? []) {
		const props = node.props ?? {};
		for (const ra of props.rowActions ?? []) {
			if (ra.action?.kind === "publishMessage") {
				out.push({ where: `rowAction:${ra.label}`, action: ra.action });
			}
		}
		const form = props.detail?.form;
		if (form?.action?.kind === "publishMessage") {
			const action: MessageAction = {
				...form.action,
				variables: {
					...(form.inputKey ? { [form.inputKey]: "<input>" } : {}),
					...(form.action.variables ?? {}),
				},
			};
			out.push({ where: `detailForm:${form.title ?? "form"}`, action });
		}
	}
	return out;
}

/** The model-derived set of message names the engine actually accepts, parsed
 * from the generated `MessageName` union. This is the authority: a page message
 * outside this set can never correlate to any process. */
function acceptedMessageNames(): Set<string> {
	const dts = read("nano-generated/message-io.d.ts");
	const m = /export type MessageName =([^;]+);/.exec(dts);
	assert.ok(
		m,
		"message-io.d.ts must declare a MessageName union (run `npm run gen`)",
	);
	const names = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
	assert.ok(
		names.length > 0,
		"MessageName union must list at least one message",
	);
	return new Set(names);
}

/** The message name the BPMN `await-approval` catch subscribes to, and the value
 * its approve branch requires the `decision` variable to hold. */
function approvalCatchContract(): { message: string; approveValue: string } {
	const bpmn = read("processes/release-notes.bpmn");
	// Match the whole <bpmn:message ...> opening tag by its id, then pull `name`
	// out of it — XML attribute order is not significant, so we must not assume
	// `id` precedes `name`.
	const msgTag =
		/<bpmn:message\b[^>]*\bid="Message_approvalDecision"[^>]*>/.exec(bpmn);
	assert.ok(msgTag, "BPMN must declare the approval-decision catch message");
	const msg = /\bname="([^"]+)"/.exec(msgTag[0]);
	assert.ok(
		msg,
		"the approval-decision catch message must declare a `name` attribute",
	);
	const cond =
		/<bpmn:conditionExpression[^>]*>\s*=\s*decision\s*=\s*"([^"]+)"\s*<\/bpmn:conditionExpression>/.exec(
			bpmn,
		);
	assert.ok(
		cond,
		'BPMN approve branch must gate on `=decision = "..."` so approve is distinguishable',
	);
	return { message: msg[1], approveValue: cond[1] };
}

describe("approval seam (#3 BPMN ↔ #4 page) — message-name conformance", () => {
	it("every message the page publishes is one the model actually accepts", () => {
		const accepted = acceptedMessageNames();
		const actions = pagePublishActions();
		assert.ok(
			actions.length >= 2,
			"page must publish approve and request-changes",
		);
		for (const { where, action } of actions) {
			assert.ok(
				accepted.has(action.message),
				`page ${where} publishes "${action.message}", which is NOT a model-accepted message ` +
					`(accepted: ${[...accepted].join(", ")}). It can never correlate → the ` +
					`await-approval catch wedges and publish is unreachable.`,
			);
		}
	});

	it("the page publishes exactly the message the await-approval catch subscribes to", () => {
		const { message } = approvalCatchContract();
		for (const { where, action } of pagePublishActions()) {
			assert.equal(
				action.message,
				message,
				`page ${where} must publish the catch's message "${message}" to advance the process`,
			);
		}
	});
});

describe("approval seam — decision routing (approve reaches publish, request-changes reaches revise)", () => {
	it("the approve action carries the `decision` value the BPMN approve→publish branch requires", () => {
		const { approveValue } = approvalCatchContract();
		const approve = pagePublishActions().find((a) =>
			/rowAction:Approve/i.test(a.where),
		);
		assert.ok(approve, "an Approve row action must exist");
		assert.equal(
			approve.action.variables?.decision,
			approveValue,
			`Approve must send decision="${approveValue}" or the gateway routes it to revise, ` +
				`never to publish`,
		);
	});

	it("the request-changes action sends a non-approve decision and threads feedback", () => {
		const { approveValue } = approvalCatchContract();
		const req = pagePublishActions().find((a) => /detailForm/i.test(a.where));
		assert.ok(req, "a request-changes form must exist");
		const reqDecision = req.action.variables?.decision;
		assert.ok(
			typeof reqDecision === "string" && reqDecision.length > 0,
			"request-changes must send an explicit, non-empty `decision`, or the " +
				"gateway falls through on an absent value instead of an intended route",
		);
		assert.notEqual(
			reqDecision,
			approveValue,
			"request-changes must NOT send the approve decision, or it would wrongly publish",
		);
		assert.ok(
			"feedback" in (req.action.variables ?? {}),
			"request-changes must thread the reviewer feedback to the revise task",
		);
	});
});

describe("approval seam — correlation isolates concurrent drafts (no cross-wire)", () => {
	it("both actions correlate on the draft's unique primary key present on every row", () => {
		// biome-ignore lint/suspicious/noExplicitAny: reading the grid columns.
		const page: any = JSON.parse(read("pages/home.page.json"));
		const grid = page.nodes.find(
			// biome-ignore lint/suspicious/noExplicitAny: untyped node.
			(n: any) => n.type === "dataGrid",
		);
		assert.ok(
			grid?.props?.columns,
			"home.page.json must contain a dataGrid node with `props.columns` so " +
				"correlation keys can be checked against the loaded row fields",
		);
		// biome-ignore lint/suspicious/noExplicitAny: untyped columns.
		const columns = new Set(grid.props.columns.map((c: any) => c.field));
		for (const { where, action } of pagePublishActions()) {
			assert.equal(
				action.correlationKeyField,
				"id",
				`${where} must correlate on the unique draft id, not a shared field`,
			);
			assert.ok(
				columns.has(action.correlationKeyField),
				`${where} correlation key must be a column loaded for every row`,
			);
		}
	});
});
