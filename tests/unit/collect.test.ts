import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	collectMergedPrs,
	type NormalizedPr,
	parseRepo,
} from "../../app/collect.ts";

// A tiny fake GitHub, driven by the injectable `fetch`. It serves the three
// endpoints collectMergedPrs touches: releases/latest, commits/{ref}, and the
// paginated pulls listing. This keeps the boundary logic deterministic and
// offline (QA1 falsification target: prove the "since last release tag"
// boundary is wrong — so we pin it with a test).

interface FakePull {
	number: number;
	title: string;
	user: { login?: string } | null;
	labels: { name?: string }[] | null;
	merged_at: string | null;
	updated_at: string;
}

interface FakeApiConfig {
	latestTag?: string; // undefined => releases/latest returns 404 (no releases)
	tagDate?: string; // committer date the tag resolves to
	pulls: FakePull[]; // returned newest-updated first; auto-paginated
	perPage?: number;
}

function jsonResponse(
	body: unknown,
	headers: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json", ...headers },
	});
}

function makeFetch(cfg: FakeApiConfig): {
	fetch: typeof fetch;
	calls: string[];
} {
	const perPage = cfg.perPage ?? 100;
	const calls: string[] = [];

	const fetchImpl = (async (
		input: string | URL | Request,
	): Promise<Response> => {
		const url = typeof input === "string" ? input : input.toString();
		calls.push(url);
		const parsed = new URL(url);
		const path = parsed.pathname;

		if (path.endsWith("/releases/latest")) {
			if (cfg.latestTag === undefined) {
				return new Response("not found", { status: 404 });
			}
			return jsonResponse({ tag_name: cfg.latestTag });
		}

		if (path.includes("/commits/")) {
			return jsonResponse({ commit: { committer: { date: cfg.tagDate } } });
		}

		if (path.endsWith("/pulls")) {
			const page = Number(parsed.searchParams.get("page") ?? "1");
			const start = (page - 1) * perPage;
			const slice = cfg.pulls.slice(start, start + perPage);
			const hasNext = start + perPage < cfg.pulls.length;
			const headers: Record<string, string> = {};
			if (hasNext) {
				const nextUrl = new URL(url);
				nextUrl.searchParams.set("page", String(page + 1));
				headers.link = `<${nextUrl.toString()}>; rel="next"`;
			}
			return jsonResponse(slice, headers);
		}

		throw new Error(`unexpected URL in test: ${url}`);
	}) as typeof fetch;

	return { fetch: fetchImpl, calls };
}

function pull(
	over: Partial<FakePull> & Pick<FakePull, "number" | "merged_at">,
): FakePull {
	return {
		title: `PR #${over.number}`,
		user: { login: "octocat" },
		labels: [],
		updated_at: over.merged_at ?? "1970-01-01T00:00:00Z",
		...over,
	};
}

describe("parseRepo", () => {
	it("splits owner/name", () => {
		assert.deepEqual(parseRepo("jwulf/release-notes-concierge"), {
			owner: "jwulf",
			name: "release-notes-concierge",
		});
	});

	for (const bad of ["", "no-slash", "a/b/c", "/name", "owner/"]) {
		it(`rejects "${bad}"`, () => {
			assert.throws(() => parseRepo(bad), /invalid repo/);
		});
	}
});

describe("collectMergedPrs — since-tag boundary", () => {
	it("includes only PRs merged strictly after the last release tag's commit date", async () => {
		const tagDate = "2024-01-10T00:00:00Z";
		const { fetch } = makeFetch({
			latestTag: "v1.0.0",
			tagDate,
			pulls: [
				pull({
					number: 5,
					merged_at: "2024-01-20T00:00:00Z",
					updated_at: "2024-01-20T00:00:00Z",
				}),
				pull({
					number: 4,
					merged_at: "2024-01-11T00:00:00Z",
					updated_at: "2024-01-11T00:00:00Z",
				}),
				// merged_at exactly at the boundary must be EXCLUDED (belongs to the prior release):
				pull({ number: 3, merged_at: tagDate, updated_at: tagDate }),
				// merged before the tag must be excluded (updated after so it isn't the stop row):
				pull({
					number: 2,
					merged_at: "2024-01-05T00:00:00Z",
					updated_at: "2024-01-12T00:00:00Z",
				}),
			],
		});

		const prs = await collectMergedPrs("o/r", { fetch });
		assert.deepEqual(
			prs.map((p) => p.number),
			[5, 4],
		);
	});

	it("excludes closed-but-not-merged PRs (merged_at === null)", async () => {
		const { fetch } = makeFetch({
			latestTag: "v1.0.0",
			tagDate: "2024-01-01T00:00:00Z",
			pulls: [
				pull({
					number: 9,
					merged_at: "2024-02-02T00:00:00Z",
					updated_at: "2024-02-02T00:00:00Z",
				}),
				pull({
					number: 8,
					merged_at: null,
					updated_at: "2024-02-01T00:00:00Z",
				}),
			],
		});
		const prs = await collectMergedPrs("o/r", { fetch });
		assert.deepEqual(
			prs.map((p) => p.number),
			[9],
		);
	});

	it("collects everything when the repo has no releases yet", async () => {
		const { fetch } = makeFetch({
			latestTag: undefined, // releases/latest -> 404
			pulls: [
				pull({
					number: 2,
					merged_at: "2020-01-02T00:00:00Z",
					updated_at: "2020-01-02T00:00:00Z",
				}),
				pull({
					number: 1,
					merged_at: null,
					updated_at: "2020-01-01T00:00:00Z",
				}),
			],
		});
		const prs = await collectMergedPrs("o/r", { fetch });
		assert.deepEqual(
			prs.map((p) => p.number),
			[2],
		);
	});

	it("uses an explicit sinceTag over the latest release", async () => {
		const { fetch, calls } = makeFetch({
			latestTag: "v9.9.9",
			tagDate: "2024-03-01T00:00:00Z",
			pulls: [
				pull({
					number: 7,
					merged_at: "2024-03-05T00:00:00Z",
					updated_at: "2024-03-05T00:00:00Z",
				}),
			],
		});
		const prs = await collectMergedPrs("o/r", { fetch, sinceTag: "v1.2.3" });
		assert.deepEqual(
			prs.map((p) => p.number),
			[7],
		);
		// releases/latest must NOT have been consulted when a tag was given.
		assert.ok(!calls.some((c) => c.endsWith("/releases/latest")));
		assert.ok(calls.some((c) => c.includes("/commits/v1.2.3")));
	});

	it("uses an explicit sinceDate, bypassing tag + release resolution", async () => {
		const { fetch, calls } = makeFetch({
			latestTag: "v9.9.9",
			tagDate: "2024-03-01T00:00:00Z",
			pulls: [
				pull({
					number: 8,
					merged_at: "2024-06-05T00:00:00Z",
					updated_at: "2024-06-05T00:00:00Z",
				}),
				// exactly at the cutoff -> excluded (strictly-after boundary)
				pull({
					number: 7,
					merged_at: "2024-06-01T00:00:00Z",
					updated_at: "2024-06-01T00:00:00Z",
				}),
				// before the cutoff -> excluded
				pull({
					number: 6,
					merged_at: "2024-05-20T00:00:00Z",
					updated_at: "2024-06-02T00:00:00Z",
				}),
			],
		});
		const prs = await collectMergedPrs("o/r", {
			fetch,
			sinceDate: "2024-06-01T00:00:00Z",
		});
		assert.deepEqual(
			prs.map((p) => p.number),
			[8],
		);
		// Neither releases/latest nor any tag commit lookup should be consulted.
		assert.ok(!calls.some((c) => c.endsWith("/releases/latest")));
		assert.ok(!calls.some((c) => c.includes("/commits/")));
	});
});

describe("collectMergedPrs — pagination", () => {
	it("walks every page (nothing dropped past the first 100)", async () => {
		const pulls: FakePull[] = [];
		// 250 merged PRs, newest first, all after the cutoff.
		for (let i = 250; i >= 1; i--) {
			const ts = new Date(Date.UTC(2024, 5, 1) + i * 60_000).toISOString();
			pulls.push(pull({ number: i, merged_at: ts, updated_at: ts }));
		}
		const { fetch, calls } = makeFetch({
			latestTag: "v1.0.0",
			tagDate: "2024-01-01T00:00:00Z",
			pulls,
			perPage: 100,
		});
		const prs = await collectMergedPrs("o/r", { fetch });
		assert.equal(prs.length, 250);
		// three pages fetched (100 + 100 + 50)
		assert.equal(calls.filter((c) => c.includes("/pulls")).length, 3);
	});
});

describe("collectMergedPrs — normalization", () => {
	it("normalizes number/title/author/labels/merged_at, tolerating a missing author", async () => {
		const { fetch } = makeFetch({
			latestTag: "v1.0.0",
			tagDate: "2024-01-01T00:00:00Z",
			pulls: [
				{
					number: 42,
					title: "Add widget",
					user: { login: "alice" },
					labels: [{ name: "feature" }, { name: "" }, { name: undefined }],
					merged_at: "2024-02-01T00:00:00Z",
					updated_at: "2024-02-01T00:00:00Z",
				},
				{
					number: 41,
					title: "Ghost author",
					user: null,
					labels: null,
					merged_at: "2024-02-01T00:00:00Z",
					updated_at: "2024-02-01T00:00:00Z",
				},
			],
		});
		const prs = await collectMergedPrs("o/r", { fetch });
		const expected: NormalizedPr[] = [
			{
				number: 42,
				title: "Add widget",
				author: "alice",
				labels: ["feature"],
				merged_at: "2024-02-01T00:00:00Z",
			},
			{
				number: 41,
				title: "Ghost author",
				author: null,
				labels: [],
				merged_at: "2024-02-01T00:00:00Z",
			},
		];
		assert.deepEqual(prs, expected);
	});
});
