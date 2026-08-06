import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// Structural guard for the release-notes orchestration (sub-issue #3). These
// tests own the topology/contract of processes/release-notes.bpmn so that a
// later edit that silently breaks the flow — a dropped ioMapping, a severed
// revise loop, a renamed agent job type, a wrong message correlation key —
// fails CI instead of only surfacing at deploy/runtime. They parse the BPMN as
// text (no XML dep, so they also pass under `deno check`).

const bpmnPath = fileURLToPath(
	new URL("../../processes/release-notes.bpmn", import.meta.url),
);
const xml = readFileSync(bpmnPath, "utf8");

/** Build the sequence-flow graph {sourceRef -> targetRef[]} from the BPMN so we
 * can assert reachability instead of brittle substring order. */
function flowGraph(src: string): Map<string, string[]> {
	const graph = new Map<string, string[]>();
	// Match each sequenceFlow tag, then pull sourceRef/targetRef out of its
	// attributes independently — XML attribute order is not significant, so we
	// must not assume sourceRef precedes targetRef (a re-export could swap them).
	const tagRe = /<bpmn:sequenceFlow\b([^>]*)>/g;
	for (let m = tagRe.exec(src); m !== null; m = tagRe.exec(src)) {
		const attrs = m[1];
		const from = /\bsourceRef="([^"]+)"/.exec(attrs)?.[1];
		const to = /\btargetRef="([^"]+)"/.exec(attrs)?.[1];
		if (from === undefined || to === undefined) continue;
		const outs = graph.get(from) ?? [];
		outs.push(to);
		graph.set(from, outs);
	}
	return graph;
}

function reachable(
	graph: Map<string, string[]>,
	from: string,
	to: string,
): boolean {
	const seen = new Set<string>();
	const stack = [from];
	while (stack.length > 0) {
		const node = stack.pop() as string;
		if (node === to) return true;
		if (seen.has(node)) continue;
		seen.add(node);
		for (const next of graph.get(node) ?? []) stack.push(next);
	}
	return false;
}

/** Extract the body of a single element by id, e.g. a serviceTask, so header /
 * ioMapping assertions are scoped to the right task and can't be satisfied by a
 * match elsewhere in the file. */
function elementBody(src: string, tag: string, id: string): string {
	const re = new RegExp(
		`<bpmn:${tag}\\b[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)</bpmn:${tag}>`,
	);
	const m = re.exec(src);
	assert.ok(m, `expected a <bpmn:${tag} id="${id}"> element`);
	return (m as RegExpExecArray)[1];
}

describe("release-notes process", () => {
	const graph = flowGraph(xml);

	it("is an executable process with the expected id", () => {
		assert.match(
			xml,
			/<bpmn:process\b[^>]*id="release-notes"[^>]*isExecutable="true"/,
		);
	});

	it("starts from a message start event bound to release-requested", () => {
		const start = elementBody(xml, "startEvent", "Start");
		assert.match(
			start,
			/<bpmn:messageEventDefinition\b[^>]*messageRef="Message_releaseRequested"/,
		);
		assert.match(
			xml,
			/<bpmn:message\b[^>]*id="Message_releaseRequested"[^>]*name="release-notes-concierge\.release-requested"/,
		);
	});

	it("wires collect -> draft -> await approval, then approve -> publish -> end", () => {
		assert.ok(reachable(graph, "Start", "collect"), "start reaches collect");
		assert.ok(reachable(graph, "collect", "draft"), "collect reaches draft");
		assert.ok(
			reachable(graph, "draft", "await-approval"),
			"draft reaches await-approval",
		);
		assert.ok(
			reachable(graph, "await-approval", "gw-decision"),
			"await reaches decision gateway",
		);
		assert.ok(
			reachable(graph, "gw-decision", "publish"),
			"approve path reaches publish",
		);
		assert.ok(reachable(graph, "publish", "End"), "publish reaches end");
	});

	it("loops the request-changes path through revise back to await approval", () => {
		assert.ok(
			reachable(graph, "gw-decision", "revise"),
			"request-changes reaches revise",
		);
		assert.ok(
			reachable(graph, "revise", "await-approval"),
			"revise loops back to await-approval",
		);
		// Both the initial draft and every re-draft persist their notes and then
		// re-enter the same catch — via the shared `persist` step — so the human
		// reviews the freshly drafted notes on the row.
		assert.ok(
			reachable(graph, "draft", "await-approval"),
			"initial draft reaches await-approval",
		);
		const await_ = elementBody(xml, "intermediateCatchEvent", "await-approval");
		const incoming = [
			...await_.matchAll(/<bpmn:incoming>([^<]+)<\/bpmn:incoming>/g),
		].map((m) => m[1]);
		assert.ok(
			incoming.includes("f_persist_await"),
			"await catches drafts after they are persisted",
		);
		assert.ok(
			reachable(graph, "persist", "await-approval"),
			"persisted draft reaches await-approval",
		);
	});

	it("defines draft and revise as the concierge:draft-notes external agent task", () => {
		for (const id of ["draft", "revise"]) {
			const body = elementBody(xml, "serviceTask", id);
			assert.match(
				body,
				/<zeebe:taskDefinition\b[^>]*type="concierge:draft-notes"/,
				`${id} is the concierge:draft-notes agent job`,
			);
			assert.match(
				body,
				/io\.nanobpm\.agentTask\.task\.prompt/,
				`${id} carries an agent prompt header`,
			);
		}
	});

	it("feeds draft/revise the PR list and emits notes_md; only revise receives feedback", () => {
		const draft = elementBody(xml, "serviceTask", "draft");
		const revise = elementBody(xml, "serviceTask", "revise");
		for (const [id, body] of [
			["draft", draft],
			["revise", revise],
		] as const) {
			assert.match(
				body,
				/<zeebe:input\b[^>]*target="prs"/,
				`${id} receives the PR list`,
			);
			assert.match(
				body,
				/<zeebe:output\b[^>]*target="notes_md"/,
				`${id} emits notes_md`,
			);
		}
		// The initial draft has no reviewer feedback; the revise task threads it in.
		assert.match(
			draft,
			/<zeebe:input\b[^>]*source="=null"[^>]*target="feedback"/,
		);
		assert.match(
			revise,
			/<zeebe:input\b[^>]*source="=feedback"[^>]*target="feedback"/,
		);
	});

	it("uses the collect and publish worker job types on the plain service tasks", () => {
		assert.match(
			elementBody(xml, "serviceTask", "collect"),
			/type="release-notes-concierge\.collect"/,
		);
		assert.match(
			elementBody(xml, "serviceTask", "publish"),
			/type="release-notes-concierge\.publish"/,
		);
	});

	it("correlates the approval-decision message by the draft id", () => {
		const msg =
			/<bpmn:message\b[^>]*id="Message_approvalDecision"[^>]*name="release-notes-concierge\.approval-decision"[^>]*>([\s\S]*?)<\/bpmn:message>/.exec(
				xml,
			);
		assert.ok(msg, "approval-decision message is declared");
		assert.match(
			(msg as RegExpExecArray)[1],
			/<zeebe:subscription\b[^>]*correlationKey="=draftId"/,
		);
	});

	it("carries BPMN DI so the model renders for humans", () => {
		assert.match(xml, /<bpmndi:BPMNPlane\b[^>]*bpmnElement="release-notes"/);
	});
});
