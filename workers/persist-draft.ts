// Worker for the `release-notes-concierge.persist-draft` service task.
//
// The `draft` / `revise` agent tasks are EXTERNAL agent jobs: they emit the
// freshly drafted `notes_md` as a *process variable*, but nothing writes it back
// to the `release_drafts` row. The approval page (`pages/home.page.json`) renders
// `notes_md` and the reviewer's queue *from that row*, so without this step the
// human would approve a blank draft, and the page's default "Awaiting approval"
// tab (which filters `status == "awaiting_approval"`) would stay permanently empty
// because no other step ever produces that status.
//
// This task closes that seam: after each draft/revise, it persists the agent's
// `notes_md` onto the row and transitions the row into the `awaiting_approval`
// state the approval surface waits on — the single source of truth for what the
// human reviews.

import type { AppApi, EngineJob } from "@nanobpm/urban";

/** The status a draft row carries once it is ready for human review. */
export const AWAITING_APPROVAL_STATUS = "awaiting_approval";

/** Process variables the persist-draft task is invoked with. */
export interface PersistDraftInput {
	/** Primary key of the `release_drafts` row being updated. */
	draftId: string | number;
	/** The Markdown release notes the agent just produced. */
	notes_md: string;
}

export interface PersistDraftResult extends Record<string, unknown> {
	status: typeof AWAITING_APPROVAL_STATUS;
}

interface ReleaseDraftRow {
	id: string | number;
	status: string;
	notes_md: string | null;
	updated_at: string | null;
}

function coerceInput(vars: Record<string, unknown>): PersistDraftInput {
	const draftId = vars.draftId;
	if (draftId === undefined || draftId === null || draftId === "") {
		throw new Error("persist-draft: `draftId` variable is required");
	}
	const notes = vars.notes_md;
	if (typeof notes !== "string") {
		throw new Error("persist-draft: `notes_md` variable must be a string");
	}
	return { draftId: draftId as string | number, notes_md: notes };
}

/** Handler for the `release-notes-concierge.persist-draft` service task. */
export async function persistDraft(
	job: EngineJob,
	app: AppApi,
): Promise<PersistDraftResult> {
	const input = coerceInput(job.variables);
	const now = new Date().toISOString();

	const drafts = app.data.table<ReleaseDraftRow>("release_drafts");
	const rows = await drafts.update(input.draftId, {
		notes_md: input.notes_md,
		status: AWAITING_APPROVAL_STATUS,
		updated_at: now,
	});

	// The drafted notes now exist and MUST land on the row the approval page reads.
	// If nothing matched (stale/deleted draftId) the reviewer would otherwise be
	// shown a blank, never-updated draft — fail loudly so the job retries.
	if (rows < 1) {
		throw new Error(
			`persist-draft: no release_drafts row matched draftId=${String(
				input.draftId,
			)} — drafted notes not persisted`,
		);
	}

	app.log("info", "persisted draft notes; awaiting approval", {
		draftId: input.draftId,
	});
	return { status: AWAITING_APPROVAL_STATUS };
}

// The `release-notes-concierge.persist-draft` job type's last dotted segment
// (`persist-draft`) contains a dash, so it can't be a JS identifier and no named
// export can match it under the runtime's resolution order (handlers map → named
// export → default). Export the handler as `default` so the runtime resolves it.
export default persistDraft;
