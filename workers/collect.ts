// Worker for the `release-notes-concierge.collect` service task (epic #1,
// sub-issue #2): the first step of the flow. Given a target repo (and optional
// since-tag / head), it collects the PRs merged since the last release tag,
// persists a `release_drafts` row to hold the release being assembled, and
// returns the normalized PR list for the draft step to consume.

import type { AppApi, EngineJob } from "@nanobpm/urban";
import { collectMergedPrs, type NormalizedPr } from "../app/collect.ts";

interface CollectResult extends Record<string, unknown> {
	draftId: number;
	repo: string;
	prs: NormalizedPr[];
	prCount: number;
}

export async function collect(
	job: EngineJob,
	app: AppApi,
): Promise<CollectResult> {
	const repo = String(job.variables.repo ?? "").trim();
	if (repo === "") {
		throw new Error("collect: `repo` variable is required (owner/name)");
	}
	const sinceTag =
		typeof job.variables.since_tag === "string" &&
		job.variables.since_tag.trim() !== ""
			? job.variables.since_tag.trim()
			: undefined;
	const head =
		typeof job.variables.head === "string" && job.variables.head.trim() !== ""
			? job.variables.head.trim()
			: undefined;

	const prs = await collectMergedPrs(repo, {
		sinceTag,
		token: app.env("GITHUB_TOKEN") || app.env("GH_TOKEN") || undefined,
	});

	const drafts = app.data.repo("releaseDraft");
	const inserted = drafts.insert({
		repo,
		since_tag: sinceTag ?? null,
		head: head ?? null,
		status: "collected",
		notes_md: "",
	});
	const draftId = Number(inserted.lastInsertRowid);

	app.log("info", "collected merged PRs", {
		repo,
		draftId,
		prCount: prs.length,
	});
	return { draftId, repo, prs, prCount: prs.length };
}
