// Host-agnostic (Node + Deno) GitHub Release upsert.
//
// The publish step of the Release Notes Concierge turns an approved draft into a
// real GitHub Release. This module owns that side effect and nothing else: given a
// target repo, a tag/name and the finalized notes, it creates the release — or, if
// a release for that tag already exists, updates it in place. It never creates a
// duplicate, which is what makes re-running the publish path safe (idempotent).
//
// It talks to the GitHub REST API with the global `fetch`, so it runs unchanged on
// Node and Deno with no SDK dependency. `fetch` is injectable for tests.

/** The minimal `fetch` surface this module needs — lets tests pass a fake. */
export type FetchLike = (
	url: string,
	init?: {
		method?: string;
		headers?: Record<string, string>;
		body?: string;
	},
) => Promise<{
	ok: boolean;
	status: number;
	text(): Promise<string>;
	json(): Promise<unknown>;
}>;

/** What the caller wants published. `repo` is `owner/name`. */
export interface UpsertReleaseInput {
	/** Target repository as `owner/name`. */
	repo: string;
	/** The git tag for the release (created if it does not yet exist). */
	tag: string;
	/** Human-facing release name/title. Defaults to `tag` when omitted. */
	name?: string;
	/** The finalized release notes markdown — becomes the release body. */
	body: string;
	/** Commitish the tag points at when the release is created (branch, sha, tag). */
	targetCommitish?: string;
	/** Create/keep the release as a draft. */
	draft?: boolean;
	/** Mark the release as a prerelease. */
	prerelease?: boolean;
}

/** The outcome of an upsert — enough to persist onto the draft row. */
export interface ReleaseResult {
	/** The GitHub release id. */
	id: number;
	/** The canonical browser URL of the release (stored on the draft). */
	htmlUrl: string;
	/** The tag the release is associated with. */
	tag: string;
	/** Whether this call created a new release or updated an existing one. */
	action: "created" | "updated";
}

/** Options for {@link upsertRelease} beyond the release payload itself. */
export interface UpsertReleaseOptions {
	/** GitHub token (a PAT or `GITHUB_TOKEN`) used for authorization. */
	token: string;
	/** API base URL; override for GitHub Enterprise Server. */
	apiUrl?: string;
	/** Injected `fetch`; defaults to the global. */
	fetchImpl?: FetchLike;
}

const DEFAULT_API_URL = "https://api.github.com";

class GitHubApiError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.name = "GitHubApiError";
		this.status = status;
	}
}

function splitRepo(repo: string): { owner: string; name: string } {
	const parts = repo.split("/");
	if (parts.length !== 2 || !parts[0] || !parts[1]) {
		throw new Error(
			`invalid repo "${repo}": expected "owner/name" (e.g. "jwulf/release-notes-concierge")`,
		);
	}
	return { owner: parts[0], name: parts[1] };
}

function headers(token: string): Record<string, string> {
	return {
		Accept: "application/vnd.github+json",
		Authorization: `Bearer ${token}`,
		"X-GitHub-Api-Version": "2022-11-28",
		"User-Agent": "release-notes-concierge",
		"Content-Type": "application/json",
	};
}

interface GitHubRelease {
	id: number;
	html_url: string;
	tag_name: string;
}

function toResult(
	release: GitHubRelease,
	action: "created" | "updated",
): ReleaseResult {
	return {
		id: release.id,
		htmlUrl: release.html_url,
		tag: release.tag_name,
		action,
	};
}

/**
 * Create a GitHub Release for `input.repo` at `input.tag`, or update the existing
 * one if a release for that tag is already present. Idempotent: calling it twice
 * for the same tag updates in place the second time and never creates a duplicate.
 */
export async function upsertRelease(
	input: UpsertReleaseInput,
	options: UpsertReleaseOptions,
): Promise<ReleaseResult> {
	const { owner, name: repoName } = splitRepo(input.repo);
	const apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
	const doFetch =
		options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
	if (typeof doFetch !== "function") {
		throw new Error("no fetch implementation available");
	}
	const base = `${apiUrl}/repos/${owner}/${repoName}/releases`;
	const releaseName = input.name ?? input.tag;

	const existing = await findReleaseByTag(
		doFetch,
		base,
		input.tag,
		options.token,
	);

	const payload: Record<string, unknown> = {
		name: releaseName,
		body: input.body,
		draft: input.draft ?? false,
		prerelease: input.prerelease ?? false,
	};

	if (existing) {
		const res = await doFetch(`${base}/${existing.id}`, {
			method: "PATCH",
			headers: headers(options.token),
			body: JSON.stringify({ ...payload, tag_name: input.tag }),
		});
		const updated = await readRelease(res, "update release");
		return toResult(updated, "updated");
	}

	if (input.targetCommitish) {
		payload.target_commitish = input.targetCommitish;
	}
	const res = await doFetch(base, {
		method: "POST",
		headers: headers(options.token),
		body: JSON.stringify({ ...payload, tag_name: input.tag }),
	});
	const created = await readRelease(res, "create release");
	return toResult(created, "created");
}

async function findReleaseByTag(
	doFetch: FetchLike,
	base: string,
	tag: string,
	token: string,
): Promise<GitHubRelease | undefined> {
	// Fast path: the tags endpoint resolves a *published* release by its git tag.
	const res = await doFetch(`${base}/tags/${encodeURIComponent(tag)}`, {
		method: "GET",
		headers: headers(token),
	});
	if (res.status !== 404) {
		return readRelease(res, "look up release by tag");
	}
	// A draft release has no git tag yet, so the tags endpoint 404s for it. Fall
	// back to scanning the release list and matching on `tag_name` (which drafts
	// still carry) so re-publishing a draft updates it in place instead of
	// creating a duplicate.
	return findReleaseInList(doFetch, base, tag, token);
}

async function findReleaseInList(
	doFetch: FetchLike,
	base: string,
	tag: string,
	token: string,
): Promise<GitHubRelease | undefined> {
	const perPage = 100;
	for (let page = 1; page <= 100; page += 1) {
		const res = await doFetch(`${base}?per_page=${perPage}&page=${page}`, {
			method: "GET",
			headers: headers(token),
		});
		const text = await res.text();
		if (!res.ok) {
			throw new GitHubApiError(
				res.status,
				`failed to list releases: HTTP ${res.status} ${text}`.trim(),
			);
		}
		const releases = JSON.parse(text) as GitHubRelease[];
		if (!Array.isArray(releases) || releases.length === 0) {
			return undefined;
		}
		const match = releases.find((r) => r.tag_name === tag);
		if (match) {
			return match;
		}
		if (releases.length < perPage) {
			return undefined;
		}
	}
	return undefined;
}

async function readRelease(
	res: { ok: boolean; status: number; text(): Promise<string> },
	what: string,
): Promise<GitHubRelease> {
	const text = await res.text();
	if (!res.ok) {
		throw new GitHubApiError(
			res.status,
			`failed to ${what}: HTTP ${res.status} ${text}`.trim(),
		);
	}
	const parsed = JSON.parse(text) as GitHubRelease;
	if (
		typeof parsed.id !== "number" ||
		typeof parsed.html_url !== "string" ||
		typeof parsed.tag_name !== "string"
	) {
		throw new Error(`failed to ${what}: unexpected response ${text}`);
	}
	return parsed;
}

export { GitHubApiError };
