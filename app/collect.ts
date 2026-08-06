// PR collection (epic #1, sub-issue #2): given a target repo, list the pull
// requests merged since the last release tag and return a normalized list.
//
// Host-agnostic — uses the global `fetch` (Node 18+ and Deno) and no runtime
// imports, so it typechecks and runs identically under both. `fetch` and the
// API base are injectable so the boundary logic is unit-testable without a
// network (see tests/unit/collect.test.ts).

/** A pull request, normalized to the fields the draft step cares about. */
export interface NormalizedPr {
	number: number;
	title: string;
	/** The PR author's login, or null if the account no longer resolves. */
	author: string | null;
	labels: string[];
	/** ISO-8601 merge timestamp; always present (only merged PRs are returned). */
	merged_at: string;
}

export interface CollectOptions {
	/** Release tag to collect *since*. When omitted, the repo's latest release. */
	sinceTag?: string;
	/**
	 * Explicit ISO cutoff, overriding tag resolution. Only PRs merged strictly
	 * after this instant are returned.
	 */
	sinceDate?: string;
	/** GitHub token; falls back to GITHUB_TOKEN / GH_TOKEN from the environment. */
	token?: string;
	/** Injected fetch (defaults to the global) — the seam unit tests drive. */
	fetch?: typeof fetch;
	/** API base, default `https://api.github.com`. */
	apiBase?: string;
}

interface GhUser {
	login?: string;
}

interface GhLabel {
	name?: string;
}

interface GhPull {
	number: number;
	title: string;
	user: GhUser | null;
	labels: GhLabel[] | null;
	merged_at: string | null;
	updated_at: string;
}

interface GhCommitRef {
	commit: { committer: { date: string } | null } | null;
}

interface GhRelease {
	tag_name: string;
}

const DEFAULT_API_BASE = "https://api.github.com";

/** Split "owner/name" into its parts, rejecting anything malformed. */
export function parseRepo(repo: string): { owner: string; name: string } {
	const parts = repo.split("/");
	if (parts.length !== 2 || parts[0] === "" || parts[1] === "") {
		throw new Error(`invalid repo "${repo}" — expected "owner/name"`);
	}
	return { owner: parts[0], name: parts[1] };
}

function readEnv(name: string): string | undefined {
	// Read a var host-agnostically without a static node: import, so this module
	// also passes `deno check`. Deno exposes Deno.env; Node exposes process.env.
	const g = globalThis as {
		Deno?: { env?: { get(k: string): string | undefined } };
		process?: { env?: Record<string, string | undefined> };
	};
	return g.Deno?.env?.get(name) ?? g.process?.env?.[name];
}

function authHeaders(token: string | undefined): Record<string, string> {
	// Treat an empty/whitespace value as "unset" for every candidate so the
	// documented GITHUB_TOKEN / GH_TOKEN fallback still applies (callers often
	// pass env values straight through, which may be empty strings). This must
	// hold for the env vars too: a whitespace-only GITHUB_TOKEN must not shadow
	// a real GH_TOKEN.
	const normalize = (value: string | undefined): string | undefined => {
		const trimmed = value?.trim();
		return trimmed !== undefined && trimmed !== "" ? trimmed : undefined;
	};
	const resolved =
		normalize(token) ??
		normalize(readEnv("GITHUB_TOKEN")) ??
		normalize(readEnv("GH_TOKEN"));
	const headers: Record<string, string> = {
		Accept: "application/vnd.github+json",
		"X-GitHub-Api-Version": "2022-11-28",
		"User-Agent": "release-notes-concierge",
	};
	if (resolved !== undefined && resolved !== "") {
		headers.Authorization = `Bearer ${resolved}`;
	}
	return headers;
}

/** Follow the RFC-5988 `rel="next"` link, if any, from a Link header. */
function nextLink(linkHeader: string | null): string | null {
	if (linkHeader === null) {
		return null;
	}
	for (const part of linkHeader.split(",")) {
		const match = part.match(/<([^>]+)>\s*;\s*rel="next"/);
		if (match !== null) {
			return match[1];
		}
	}
	return null;
}

async function ghJson<T>(
	url: string,
	fetchImpl: typeof fetch,
	token: string | undefined,
): Promise<{ body: T; link: string | null; status: number }> {
	const res = await fetchImpl(url, { headers: authHeaders(token) });
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(
			`GitHub API ${res.status} for ${url}: ${text.slice(0, 200)}`,
		);
	}
	const body = (await res.json()) as T;
	return { body, link: res.headers.get("link"), status: res.status };
}

/**
 * Resolve the ISO cutoff to collect *after*. Precedence: explicit `sinceDate`,
 * then the given `sinceTag`, then the repo's latest release tag. Returns null
 * when the repo has no releases yet (collect everything — the first release).
 */
async function resolveSinceDate(
	owner: string,
	name: string,
	options: CollectOptions,
	fetchImpl: typeof fetch,
	base: string,
): Promise<string | null> {
	// Encode each path segment so an owner/name containing spaces or path-like
	// characters can't produce a malformed URL or reach an unintended API path.
	const ownerSeg = encodeURIComponent(owner);
	const nameSeg = encodeURIComponent(name);

	const sinceDate = options.sinceDate?.trim();
	if (sinceDate !== undefined && sinceDate !== "") {
		return sinceDate;
	}

	// Treat a whitespace-only tag as unset so it doesn't become a bogus ref.
	let tag = options.sinceTag?.trim();
	if (tag === undefined || tag === "") {
		const releaseUrl = `${base}/repos/${ownerSeg}/${nameSeg}/releases/latest`;
		const res = await fetchImpl(releaseUrl, {
			headers: authHeaders(options.token),
		});
		if (res.status === 404) {
			return null; // no releases yet
		}
		if (!res.ok) {
			const text = await res.text().catch(() => "");
			throw new Error(
				`GitHub API ${res.status} for ${releaseUrl}: ${text.slice(0, 200)}`,
			);
		}
		tag = ((await res.json()) as GhRelease).tag_name;
	}

	// Resolve the tag to its underlying commit's committer date — the true
	// boundary. The commits endpoint resolves a tag name as a ref.
	const commitUrl = `${base}/repos/${ownerSeg}/${nameSeg}/commits/${encodeURIComponent(tag)}`;
	const { body } = await ghJson<GhCommitRef>(
		commitUrl,
		fetchImpl,
		options.token,
	);
	const date = body.commit?.committer?.date;
	if (date === undefined || date === null) {
		throw new Error(`could not resolve a commit date for tag "${tag}"`);
	}
	return date;
}

function normalize(pr: GhPull): NormalizedPr {
	// normalize is only reached after the `merged_at === null` guard in the
	// pagination loop, so this branch should never fire. Fail fast instead of
	// emitting an empty string, which would silently violate the
	// NormalizedPr.merged_at ISO-timestamp contract.
	if (pr.merged_at === null) {
		throw new Error(
			`normalize called with unmerged PR #${pr.number} (merged_at is null)`,
		);
	}
	return {
		number: pr.number,
		title: pr.title,
		author: pr.user?.login ?? null,
		labels: (pr.labels ?? []).map((l) => l.name ?? "").filter((n) => n !== ""),
		merged_at: pr.merged_at,
	};
}

/**
 * List the PRs merged since the last release tag for `repo` ("owner/name"),
 * normalized. Correctness properties (asserted by the unit tests):
 *
 *  - **Merged only** — closed-but-not-merged PRs (merged_at === null) are excluded.
 *  - **Since boundary** — only PRs with merged_at strictly after the resolved
 *    cutoff are included; the cutoff is the last release tag's commit date.
 *  - **Complete** — every page is walked (Link `rel="next"`), so nothing is
 *    dropped past the first 100 results.
 */
export async function collectMergedPrs(
	repo: string,
	options: CollectOptions = {},
): Promise<NormalizedPr[]> {
	const { owner, name } = parseRepo(repo);
	const fetchImpl = options.fetch ?? fetch;
	const base = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/$/, "");

	const since = await resolveSinceDate(owner, name, options, fetchImpl, base);
	let sinceMs = Number.NEGATIVE_INFINITY;
	if (since !== null) {
		sinceMs = Date.parse(since);
		if (Number.isNaN(sinceMs)) {
			// A NaN cutoff would make every `> sinceMs` comparison false and
			// silently return an empty list — fail fast with a clear error instead.
			throw new Error(`could not parse since cutoff "${since}" as a date`);
		}
	}

	const collected: NormalizedPr[] = [];
	let url: string | null =
		`${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls` +
		"?state=closed&sort=updated&direction=desc&per_page=100";

	while (url !== null) {
		const { body: page, link }: { body: GhPull[]; link: string | null } =
			await ghJson<GhPull[]>(url, fetchImpl, options.token);

		for (const pr of page) {
			// Sorted by updated_at desc, and updated_at >= merged_at always. Once we
			// reach a PR updated at/before the cutoff, every later one is too, so no
			// remaining PR can have merged_at after the cutoff — stop paginating.
			if (since !== null && Date.parse(pr.updated_at) <= sinceMs) {
				return collected;
			}
			if (pr.merged_at === null) {
				continue; // closed but never merged
			}
			if (Date.parse(pr.merged_at) > sinceMs) {
				collected.push(normalize(pr));
			}
		}

		url = nextLink(link);
	}

	return collected;
}
