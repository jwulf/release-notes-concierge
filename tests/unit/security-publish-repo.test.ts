import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AppApi, EngineJob } from "@nanobpm/urban";
import {
	assertRepoAllowed,
	isRepoAllowed,
	parseAllowedRepos,
	RepoNotAllowedError,
} from "../../workers/lib/repo-allowlist.ts";
import { publish } from "../../workers/publish.ts";

// QA5 — Security: publish must not be aimable at an ARBITRARY repo.
//
// The publish target `repo` originates in the untrusted `/hooks/release` webhook body
// and flows unmodified to the GitHub write. These tests pin the authorization boundary
// so a future edit can't reintroduce the "publish to any repo the token can reach"
// vulnerability: publish is refused unless the target repo is explicitly allow-listed,
// and the refusal happens BEFORE any GitHub side effect or draft-row mutation.

describe("repo allow-list — parsing", () => {
	it("splits on commas and whitespace, lowercases, drops blanks", () => {
		assert.deepEqual(parseAllowedRepos("Owner/Repo, org/*\n  a/b "), [
			"owner/repo",
			"org/*",
			"a/b",
		]);
	});

	it("treats unset/empty as an empty list (fail closed)", () => {
		assert.deepEqual(parseAllowedRepos(undefined), []);
		assert.deepEqual(parseAllowedRepos(""), []);
		assert.deepEqual(parseAllowedRepos("   "), []);
	});
});

describe("repo allow-list — membership", () => {
	it("matches exact owner/name case-insensitively", () => {
		assert.equal(isRepoAllowed("Owner/Repo", ["owner/repo"]), true);
		assert.equal(isRepoAllowed("owner/other", ["owner/repo"]), false);
	});

	it("honours an owner/* org wildcard", () => {
		assert.equal(isRepoAllowed("acme/anything", ["acme/*"]), true);
		assert.equal(isRepoAllowed("evil/anything", ["acme/*"]), false);
	});

	it("never allows a malformed repo or an empty allow-list", () => {
		assert.equal(isRepoAllowed("no-slash", ["no-slash"]), false);
		assert.equal(isRepoAllowed("a/b/c", ["a/b/c"]), false);
		assert.equal(isRepoAllowed("owner/repo", []), false);
	});

	it("rejects path/query injection even under an owner/* wildcard", () => {
		// A broad `owner/*` entry must not let an untrusted `repo` smuggle path or query
		// metacharacters into the GitHub API URL.
		assert.equal(isRepoAllowed("acme/..", ["acme/*"]), false);
		assert.equal(isRepoAllowed("acme/../secrets", ["acme/*"]), false);
		assert.equal(isRepoAllowed("acme/repo?x=1", ["acme/*"]), false);
		assert.equal(isRepoAllowed("acme/repo#frag", ["acme/*"]), false);
		assert.equal(isRepoAllowed("acme/repo%2f", ["acme/*"]), false);
		assert.equal(isRepoAllowed("acme/repo:tag", ["acme/*"]), false);
		assert.equal(isRepoAllowed("acme/re po", ["acme/*"]), false);
		// A legitimate name with the allowed `.`/`-`/`_` set still passes.
		assert.equal(isRepoAllowed("acme/my.repo-1_x", ["acme/*"]), true);
	});

	it("assertRepoAllowed throws RepoNotAllowedError on a denied repo", () => {
		assert.throws(
			() => assertRepoAllowed("attacker/evil", ["owner/repo"]),
			(err: unknown) => err instanceof RepoNotAllowedError,
		);
		assert.doesNotThrow(() => assertRepoAllowed("owner/repo", ["owner/repo"]));
	});
});

// A fake AppApi that records GitHub calls and draft writes so a test can prove the
// authorization gate short-circuits BEFORE either side effect happens.
function fakeApp(env: Record<string, string | undefined>): {
	app: AppApi;
	writes: unknown[];
} {
	const writes: unknown[] = [];
	const table = {
		update(id: string | number, fields: Record<string, unknown>) {
			writes.push({ id, ...fields });
			return Promise.resolve(1);
		},
	};
	const app = {
		env: (name: string) => env[name],
		log: () => {},
		data: { table: () => table },
	} as unknown as AppApi;
	return { app, writes };
}

function publishJob(repo: string): EngineJob {
	return {
		jobKey: "1",
		jobType: "release-notes-concierge.publish",
		variables: {
			draftId: 7,
			repo,
			notes_md: "# Notes",
			tag: "v1.0.0",
		},
	};
}

describe("publish handler — authorization boundary", () => {
	it("refuses an un-allow-listed repo and performs NO write", async () => {
		const { app, writes } = fakeApp({
			RELEASE_ALLOWED_REPOS: "owner/allowed",
			GITHUB_TOKEN: "t",
		});
		await assert.rejects(
			() => publish(publishJob("attacker/evil"), app),
			(err: unknown) => err instanceof RepoNotAllowedError,
		);
		assert.equal(writes.length, 0, "no draft row must be mutated on refusal");
	});

	it("fails closed when RELEASE_ALLOWED_REPOS is unset", async () => {
		const { app, writes } = fakeApp({ GITHUB_TOKEN: "t" });
		await assert.rejects(
			() => publish(publishJob("owner/allowed"), app),
			(err: unknown) => err instanceof RepoNotAllowedError,
		);
		assert.equal(writes.length, 0);
	});
});
