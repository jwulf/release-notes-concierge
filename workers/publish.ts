// Worker for the `release-notes-concierge.publish` service task.
//
// This is the last step of the flow: an approved draft becomes a real GitHub
// Release. The worker
//   1. creates (or idempotently updates) the GitHub Release from the finalized
//      `notes_md`, and
//   2. persists the resulting release URL back onto the `release_drafts` row and
//      flips its status to `published`.
//
// The GitHub side effect lives in `./lib/github-release.ts`; the orchestration
// here is factored into a pure `publishRelease` (unit-tested with fakes) with the
// `publish` handler as a thin adapter that binds the real GitHub client + the app
// datasource to it.

import type { AppApi, EngineJob } from "@nanobpm/urban";
import {
	type ReleaseResult,
	type UpsertReleaseInput,
	upsertRelease,
} from "./lib/github-release.ts";
import { assertRepoAllowed, parseAllowedRepos } from "./lib/repo-allowlist.ts";

/** The status a draft row carries once its release is live. */
export const PUBLISHED_STATUS = "published";

/** Process variables the publish task is invoked with. */
export interface PublishInput {
	/** Primary key of the `release_drafts` row being published. */
	draftId: string | number;
	/** Target repository as `owner/name`. */
	repo: string;
	/** The finalized, approved release notes markdown. */
	notesMd: string;
	/** The release tag. */
	tag: string;
	/** Optional release title; defaults to the tag. */
	name?: string;
	/** Optional commitish the tag is created at. */
	head?: string;
	/** Publish as a draft release (default false). */
	draft?: boolean;
	/** Publish as a prerelease (default false). */
	prerelease?: boolean;
}

/** Persists the publish outcome back onto a draft row. */
export interface DraftStore {
	markPublished(
		draftId: string | number,
		fields: { releaseUrl: string; updatedAt: string },
	): Promise<number>;
}

/** Creates/updates the release. Injectable so the worker can be unit-tested. */
export type ReleaseClient = (
	input: UpsertReleaseInput,
) => Promise<ReleaseResult>;

/** The result variables the publish task completes with. */
export interface PublishResult {
	status: typeof PUBLISHED_STATUS;
	releaseUrl: string;
	releaseId: number;
	action: "created" | "updated";
}

function coerceInput(vars: Record<string, unknown>): PublishInput {
	const draftId = vars.draftId ?? vars.draft_id ?? vars.id;
	const repo = vars.repo;
	const notesMd = vars.notesMd ?? vars.notes_md;
	const tag = vars.tag;
	if (draftId === undefined || draftId === null || draftId === "") {
		throw new Error("publish: missing draftId");
	}
	if (typeof repo !== "string" || repo === "") {
		throw new Error("publish: missing repo");
	}
	if (typeof notesMd !== "string" || notesMd === "") {
		throw new Error("publish: missing notes_md");
	}
	if (typeof tag !== "string" || tag === "") {
		throw new Error("publish: missing tag");
	}
	return {
		draftId: draftId as string | number,
		repo,
		notesMd,
		tag,
		name: typeof vars.name === "string" ? vars.name : undefined,
		head: typeof vars.head === "string" ? vars.head : undefined,
		draft: vars.draft === true,
		prerelease: vars.prerelease === true,
	};
}

/**
 * Pure publish orchestration: create/update the release, then persist its URL and
 * flip the draft to `published`. Idempotent — a second run finds the existing
 * release and updates in place rather than creating a duplicate.
 */
export async function publishRelease(
	input: PublishInput,
	deps: {
		client: ReleaseClient;
		store: DraftStore;
		now?: () => string;
	},
): Promise<PublishResult> {
	const result = await deps.client({
		repo: input.repo,
		tag: input.tag,
		name: input.name ?? input.tag,
		body: input.notesMd,
		targetCommitish: input.head,
		draft: input.draft,
		prerelease: input.prerelease,
	});

	const now = (deps.now ?? (() => new Date().toISOString()))();
	const rows = await deps.store.markPublished(input.draftId, {
		releaseUrl: result.htmlUrl,
		updatedAt: now,
	});
	// `markPublished` returns the number of `release_drafts` rows it updated. A real
	// release now exists on GitHub, so persisting its URL MUST land on the draft row.
	// If it matched nothing (stale/wrong draftId, deleted row) we would otherwise
	// return `published` with the release URL silently dropped — an inconsistent row.
	// Fail loudly instead so the job retries rather than reporting a phantom publish.
	if (rows < 1) {
		throw new Error(
			`publish: released ${input.repo}@${input.tag} (${result.htmlUrl}) but no release_drafts row matched draftId=${String(
				input.draftId,
			)} — release URL not persisted`,
		);
	}

	return {
		status: PUBLISHED_STATUS,
		releaseUrl: result.htmlUrl,
		releaseId: result.id,
		action: result.action,
	};
}

interface ReleaseDraftRow {
	id: string | number;
	status: string;
	release_url: string | null;
	updated_at: string | null;
}

function resolveToken(app: AppApi): string {
	const token = app.env("GITHUB_TOKEN") ?? app.env("GH_TOKEN");
	if (!token) {
		throw new Error(
			"publish: no GitHub token — set GITHUB_TOKEN (or GH_TOKEN) in the app environment",
		);
	}
	return token;
}

/** Handler for the `release-notes-concierge.publish` service task. */
export async function publish(
	job: EngineJob,
	app: AppApi,
): Promise<PublishResult> {
	const input = coerceInput(job.variables);

	// Authorization boundary: the target repo comes from untrusted webhook input, so
	// refuse to publish to any repo that is not explicitly allow-listed. This runs
	// before the GitHub side effect, so an unauthorized target never reaches the API.
	const allowed = parseAllowedRepos(app.env("RELEASE_ALLOWED_REPOS"));
	assertRepoAllowed(input.repo, allowed);

	const token = resolveToken(app);
	const apiUrl = app.env("GITHUB_API_URL");

	const client: ReleaseClient = (upsert) =>
		upsertRelease(upsert, { token, apiUrl });

	const drafts = app.data.table<ReleaseDraftRow>("release_drafts");
	const store: DraftStore = {
		markPublished: (draftId, fields) =>
			drafts.update(draftId, {
				status: PUBLISHED_STATUS,
				release_url: fields.releaseUrl,
				updated_at: fields.updatedAt,
			}),
	};

	const result = await publishRelease(input, { client, store });
	app.log("info", "release published", {
		repo: input.repo,
		tag: input.tag,
		releaseUrl: result.releaseUrl,
		action: result.action,
	});
	return result;
}
