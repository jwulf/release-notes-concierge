// Host-agnostic (Node + Deno) authorization boundary for the publish target repo.
//
// The `repo` a release is published to originates in the *untrusted* `/hooks/release`
// webhook body (`correlationKey = body.repo`) and flows unmodified through
// collect → draft → await → publish. Without an allow-list, anyone who can reach the
// start webhook (or correlate an approval) can make the app publish a GitHub Release —
// using the app's own `GITHUB_TOKEN` — to *any* repository that token can write to.
//
// This module is the authorization gate: publish is refused unless the target repo is
// explicitly allow-listed via the `RELEASE_ALLOWED_REPOS` app-environment variable. It
// fails **closed** — an empty/unset allow-list denies every repo, so an operator must
// deliberately declare which repositories this app may publish to.

/** Thrown when a publish is aimed at a repo that is not on the allow-list. */
export class RepoNotAllowedError extends Error {
	readonly repo: string;
	constructor(repo: string, allowed: readonly string[]) {
		super(
			`publish refused: repo "${repo}" is not allow-listed. ` +
				`Set RELEASE_ALLOWED_REPOS (currently ${
					allowed.length === 0 ? "empty/unset" : allowed.join(", ")
				}) to authorize it.`,
		);
		this.name = "RepoNotAllowedError";
		this.repo = repo;
	}
}

/**
 * Parse the `RELEASE_ALLOWED_REPOS` value into a normalized allow-list. Entries are
 * separated by commas and/or whitespace; each is an `owner/name` or an `owner/*` org
 * wildcard. Blank input yields an empty list (which denies everything — fail closed).
 */
export function parseAllowedRepos(raw: string | undefined | null): string[] {
	if (!raw) {
		return [];
	}
	return raw
		.split(/[\s,]+/)
		.map((entry) => entry.trim().toLowerCase())
		.filter((entry) => entry.length > 0);
}

/**
 * Whether `repo` (`owner/name`) is authorized by `allowed`. Matching is
 * case-insensitive; an `owner/*` entry authorizes every repo under that owner. A
 * malformed `repo` (not exactly `owner/name`) is never allowed.
 */
export function isRepoAllowed(
	repo: string,
	allowed: readonly string[],
): boolean {
	const normalized = repo.trim().toLowerCase();
	const parts = normalized.split("/");
	if (parts.length !== 2 || !parts[0] || !parts[1]) {
		return false;
	}
	const [owner] = parts;
	for (const entry of allowed) {
		if (entry === normalized) {
			return true;
		}
		if (entry === `${owner}/*`) {
			return true;
		}
	}
	return false;
}

/**
 * Assert `repo` is authorized by `allowed`, throwing {@link RepoNotAllowedError}
 * otherwise. Call this at the trust boundary — before any GitHub side effect — so an
 * unauthorized target never reaches the release API.
 */
export function assertRepoAllowed(
	repo: string,
	allowed: readonly string[],
): void {
	if (!isRepoAllowed(repo, allowed)) {
		throw new RepoNotAllowedError(repo, allowed);
	}
}
