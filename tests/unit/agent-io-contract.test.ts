import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// QA3 — Agent I/O contract conformance & drift (verifies epic #1, sub-issue #3;
// filed against QA epic #6). This guard makes the *seams* machine-checkable: it
// cross-checks the four sources of truth that must agree for the draft/revise
// agent tasks and the human-approval loop to actually work end to end —
//
//   BPMN ioMapping / messages  (processes/release-notes.bpmn)
//   ↔ App manifest             (nano.app.json: workers)
//   ↔ derived SDK              (nano-generated/{message,worker}-io.d.ts)
//   ↔ agent prompt templates   (prompts/*.md — the agent's documented job.variables)
//   ↔ page actions             (pages/home.page.json — what the human surface publishes)
//
// The defect this guard was born from (QA3 S2): the page published
// `release-notes-concierge.approve` / `.request-changes`, but the model only
// declares `.approval-decision`. `urban check` did NOT catch it, so the process
// wedged at await-approval, publish was unreachable, and reviewer feedback never
// reached `revise`. These are text/JSON parses (no XML dep) so they also pass
// under `deno check`.

const root = new URL("../../", import.meta.url);
const read = (rel: string) =>
	readFileSync(fileURLToPath(new URL(rel, root)), "utf8");

const bpmn = read("processes/release-notes.bpmn");
const manifest = JSON.parse(read("nano.app.json")) as {
	workers: { taskType: string }[];
};
const page = JSON.parse(read("pages/home.page.json")) as Page;

/** Parse a derived `export type X = "a" | "b";` string-literal union into a Set. */
function derivedUnion(file: string, typeName: string): Set<string> {
	const src = read(file);
	// Tolerate incidental whitespace in the generated SDK (spaces/newlines
	// around the type name and `=`) so this guard only fails on real contract
	// drift, not on a reformat of semantically-identical output.
	const m = new RegExp(`export type\\s+${typeName}\\s*=([^;]+);`).exec(src);
	assert.ok(m, `expected \`export type ${typeName}\` in ${file}`);
	const names = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
	assert.ok(names.length > 0, `${typeName} union parsed no members`);
	return new Set(names);
}

const derivedMessageNames = derivedUnion(
	"nano-generated/message-io.d.ts",
	"MessageName",
);
const derivedWorkerTypes = derivedUnion(
	"nano-generated/worker-io.d.ts",
	"WorkerTaskType",
);

/** Body of a single BPMN element by tag+id, so scoped assertions can't be
 * satisfied by a match elsewhere in the file. */
function elementBody(tag: string, id: string): string {
	const re = new RegExp(
		`<bpmn:${tag}\\b[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)</bpmn:${tag}>`,
	);
	const m = re.exec(bpmn);
	assert.ok(m, `expected a <bpmn:${tag} id="${id}"> element`);
	return m[1];
}

/** All `<bpmn:message ... name="...">` names declared in the model. */
function bpmnMessageNames(): Set<string> {
	return new Set(
		[...bpmn.matchAll(/<bpmn:message\b[^>]*\bname="([^"]+)"/g)].map(
			(m) => m[1],
		),
	);
}

/** ioMapping input target->source map for a service task. */
function ioInputs(taskId: string): Map<string, string> {
	const body = elementBody("serviceTask", taskId);
	const map = new Map<string, string>();
	// XML attribute order is not significant, so pull source/target out of each
	// <zeebe:input> tag independently rather than assuming `source` precedes
	// `target` (a re-export/formatter could swap them without semantic change).
	for (const m of body.matchAll(/<zeebe:input\b([^>]*)>/g)) {
		const attrs = m[1];
		const source = /\bsource="([^"]*)"/.exec(attrs)?.[1];
		const target = /\btarget="([^"]+)"/.exec(attrs)?.[1];
		if (source === undefined || target === undefined) continue;
		map.set(target, source);
	}
	return map;
}

/** ioMapping output targets for a service task. */
function ioOutputs(taskId: string): Set<string> {
	const body = elementBody("serviceTask", taskId);
	return new Set(
		[...body.matchAll(/<zeebe:output\b[^>]*\btarget="([^"]+)"/g)].map(
			(m) => m[1],
		),
	);
}

function taskType(taskId: string): string {
	const m = /<zeebe:taskDefinition\b[^>]*\btype="([^"]+)"/.exec(
		elementBody("serviceTask", taskId),
	);
	assert.ok(m, `${taskId} has a taskDefinition type`);
	return m[1];
}

// ---- page action model ---------------------------------------------------

interface MessageAction {
	kind?: string;
	message: string;
	correlationKeyField?: string;
	variables?: Record<string, unknown>;
}
interface RowAction {
	label?: string;
	action: MessageAction;
}
interface DetailForm {
	inputKey?: string;
	action: MessageAction;
}
interface DataGridProps {
	rowActions?: RowAction[];
	detail?: { form?: DetailForm };
}
interface PageNode {
	type: string;
	props: Record<string, unknown>;
}
interface Page {
	nodes: PageNode[];
}

function pageGrid(): DataGridProps {
	const node = page.nodes.find((n) => n.type === "dataGrid");
	assert.ok(node, "home page must have a dataGrid node");
	return node.props as unknown as DataGridProps;
}

/** Every publishMessage action the page can fire (row actions + detail form). */
function pageMessageActions(): MessageAction[] {
	const g = pageGrid();
	const acts: MessageAction[] = [];
	for (const ra of g.rowActions ?? [])
		if (ra.action?.kind === "publishMessage") acts.push(ra.action);
	const form = g.detail?.form;
	if (form?.action?.kind === "publishMessage") acts.push(form.action);
	return acts;
}

const AGENT_JOB_TYPE = "concierge:draft-notes";
const AGENT_INPUT_VARS = ["draftId", "repo", "prs", "feedback"] as const;

describe("QA3: agent draft/revise I/O contract (BPMN ↔ SDK ↔ prompts)", () => {
	it("draft and revise are the same external agent job type, present in the derived SDK", () => {
		assert.equal(taskType("draft"), AGENT_JOB_TYPE);
		assert.equal(taskType("revise"), AGENT_JOB_TYPE);
		assert.ok(
			derivedWorkerTypes.has(AGENT_JOB_TYPE),
			`derived WorkerTaskType must include ${AGENT_JOB_TYPE}`,
		);
	});

	it("draft and revise receive every documented agent input and emit notes_md", () => {
		for (const id of ["draft", "revise"] as const) {
			const inputs = ioInputs(id);
			for (const v of AGENT_INPUT_VARS)
				assert.ok(
					inputs.has(v),
					`${id} ioMapping must feed the agent \`${v}\``,
				);
			assert.ok(
				ioOutputs(id).has("notes_md"),
				`${id} ioMapping must emit notes_md`,
			);
		}
	});

	it("threads reviewer feedback into revise, and only revise (draft starts with null)", () => {
		assert.equal(
			ioInputs("draft").get("feedback"),
			"=null",
			"the initial draft must not carry reviewer feedback",
		);
		assert.equal(
			ioInputs("revise").get("feedback"),
			"=feedback",
			"revise must thread the reviewer feedback variable",
		);
	});

	it("each agent task's prompt template exists and documents the agent inputs", () => {
		for (const id of ["draft", "revise"] as const) {
			const body = elementBody("serviceTask", id);
			const ref =
				/io\.nanobpm\.agentTask\.task\.prompt"[^>]*value="\{\{([^}]+)\}\}"/.exec(
					body,
				);
			assert.ok(ref, `${id} must carry a {{template}} prompt header`);
			const tpl = read(`prompts/${ref[1]}.md`);
			for (const v of AGENT_INPUT_VARS)
				assert.ok(
					new RegExp(`\`${v}\``).test(tpl),
					`prompts/${ref[1]}.md must document the \`${v}\` job input`,
				);
		}
	});
});

describe("QA3: message contract (BPMN ↔ derived SDK ↔ page)", () => {
	it("every message the release-notes process declares is in the derived MessageName set", () => {
		for (const name of bpmnMessageNames())
			assert.ok(
				derivedMessageNames.has(name),
				`BPMN message "${name}" is not in the derived MessageName SDK`,
			);
	});

	it("every message the page publishes is a model-declared message (no drift)", () => {
		const acts = pageMessageActions();
		assert.ok(acts.length > 0, "the page must publish at least one message");
		for (const a of acts)
			assert.ok(
				derivedMessageNames.has(a.message),
				`page publishes "${a.message}" which is not a declared model message ` +
					`(declared: ${[...derivedMessageNames].join(", ")})`,
			);
	});
});

describe("QA3: worker job types (BPMN ↔ manifest ↔ derived SDK)", () => {
	const manifestWorkers = new Set(manifest.workers.map((w) => w.taskType));
	const serviceTaskIds = [
		...bpmn.matchAll(/<bpmn:serviceTask\b[^>]*\bid="([^"]+)"/g),
	].map((m) => m[1]);

	it("every service-task job type is a manifest worker or the derived agent job type", () => {
		assert.ok(serviceTaskIds.length >= 3);
		for (const id of serviceTaskIds) {
			const t = taskType(id);
			assert.ok(
				manifestWorkers.has(t) || derivedWorkerTypes.has(t),
				`service task "${id}" job type "${t}" is neither a manifest worker nor a derived WorkerTaskType`,
			);
		}
	});

	it("the plain (non-agent) tasks are backed by declared manifest workers", () => {
		for (const id of ["collect", "publish"] as const)
			assert.ok(
				manifestWorkers.has(taskType(id)),
				`${id} must be backed by a manifest worker`,
			);
	});
});

describe("QA3: approval loop is coherent end to end (page → catch → gateway → revise)", () => {
	it("the message the page publishes is the one the await-approval catch consumes", () => {
		const catchBody = elementBody("intermediateCatchEvent", "await-approval");
		const ref = /messageRef="([^"]+)"/.exec(catchBody);
		assert.ok(ref, "await-approval must reference a message");
		const nameM = new RegExp(
			`<bpmn:message\\b[^>]*\\bid="${ref[1]}"[^>]*\\bname="([^"]+)"`,
		).exec(bpmn);
		assert.ok(nameM, "the referenced message must be declared with a name");
		const awaited = nameM[1];
		for (const a of pageMessageActions())
			assert.equal(
				a.message,
				awaited,
				`page action publishes "${a.message}" but the process awaits "${awaited}"`,
			);
	});

	it("the decisions the page sends drive the gateway (approve → publish, else → revise)", () => {
		// The gateway's approve branch tests: =decision = "<value>".
		const cond =
			/<bpmn:conditionExpression[^>]*>=\s*decision\s*=\s*"([^"]+)"/.exec(bpmn);
		assert.ok(cond, "the decision gateway must route on a decision value");
		const approveValue = cond[1];

		const decisions = pageMessageActions().map(
			(a) => (a.variables as { decision?: string } | undefined)?.decision,
		);
		for (const d of decisions)
			assert.ok(
				typeof d === "string" && d.length > 0,
				"every approval action must carry a `decision` variable",
			);
		assert.ok(
			decisions.includes(approveValue),
			`some page action must send decision="${approveValue}" to reach publish`,
		);
		assert.ok(
			decisions.some((d) => d !== approveValue),
			"some page action must send a non-approve decision to reach revise",
		);
	});

	it("the request-changes surface captures feedback under the name revise consumes", () => {
		const form = pageGrid().detail?.form;
		assert.ok(form, "a request-changes form must exist");
		assert.equal(
			form.inputKey,
			"feedback",
			"the reviewer text must be published as `feedback` (what revise reads)",
		);
		// Full chain: page `feedback` → approval message payload → revise `=feedback`.
		assert.equal(ioInputs("revise").get("feedback"), "=feedback");
	});
});
