import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type FetchLike,
	GitHubApiError,
	upsertRelease,
} from "../../workers/lib/github-release.ts";

interface Call {
	url: string;
	method: string;
	body?: unknown;
}

type Resp = { ok: boolean; status: number; body: unknown };

// A scriptable fake `fetch` that records calls and returns queued responses.
function fakeFetch(responder: (call: Call) => Resp): {
	fetch: FetchLike;
	calls: Call[];
} {
	const calls: Call[] = [];
	const fetchImpl: FetchLike = (url, init) => {
		const call: Call = {
			url,
			method: init?.method ?? "GET",
			body: init?.body ? JSON.parse(init.body) : undefined,
		};
		calls.push(call);
		const r = responder(call);
		const text = JSON.stringify(r.body);
		return Promise.resolve({
			ok: r.ok,
			status: r.status,
			text: () => Promise.resolve(text),
			json: () => Promise.resolve(r.body),
		});
	};
	return { fetch: fetchImpl, calls };
}

const opts = (fetchImpl: FetchLike) => ({ token: "t0k", fetchImpl });

const isTagLookup = (c: Call) => c.method === "GET" && c.url.includes("/tags/");
const isList = (c: Call) => c.method === "GET" && c.url.includes("per_page");

describe("upsertRelease", () => {
	it("creates a release with POST when none exists for the tag", async () => {
		const { fetch, calls } = fakeFetch((call) => {
			if (isTagLookup(call)) {
				return { ok: false, status: 404, body: { message: "Not Found" } };
			}
			if (isList(call)) {
				return { ok: true, status: 200, body: [] };
			}
			return {
				ok: true,
				status: 201,
				body: {
					id: 42,
					html_url: "https://github.com/o/r/releases/tag/v1.0.0",
					tag_name: "v1.0.0",
				},
			};
		});

		const res = await upsertRelease(
			{ repo: "o/r", tag: "v1.0.0", body: "# Notes" },
			opts(fetch),
		);

		assert.equal(res.action, "created");
		assert.equal(res.id, 42);
		assert.equal(res.htmlUrl, "https://github.com/o/r/releases/tag/v1.0.0");
		// Exactly one POST — never two creates.
		assert.equal(calls.filter((c) => c.method === "POST").length, 1);
		const post = calls.find((c) => c.method === "POST");
		const postBody = post?.body as Record<string, unknown>;
		assert.equal(postBody.tag_name, "v1.0.0");
		assert.equal(postBody.body, "# Notes");
	});

	it("updates in place with PATCH when a published release for the tag exists (no duplicate)", async () => {
		const existing = {
			id: 7,
			html_url: "https://github.com/o/r/releases/tag/v2",
			tag_name: "v2",
		};
		const { fetch, calls } = fakeFetch((call) => {
			if (isTagLookup(call)) {
				return { ok: true, status: 200, body: existing };
			}
			return { ok: true, status: 200, body: existing };
		});

		const res = await upsertRelease(
			{ repo: "o/r", tag: "v2", body: "updated" },
			opts(fetch),
		);

		assert.equal(res.action, "updated");
		assert.equal(res.id, 7);
		// Crucially: no POST was ever issued — no duplicate release.
		assert.ok(!calls.some((c) => c.method === "POST"));
		const patch = calls.find((c) => c.method === "PATCH");
		assert.ok(patch, "expected a PATCH to the existing release");
		assert.ok(patch?.url.endsWith("/releases/7"));
	});

	it("updates a DRAFT release in place (matched by tag_name in the list, not the tags endpoint)", async () => {
		// A draft release has no git tag, so the tags endpoint 404s; it must still
		// be found via the release list by `tag_name` and updated, not duplicated.
		const draft = {
			id: 99,
			html_url: "https://github.com/o/r/releases/untagged-abc",
			tag_name: "v-draft",
		};
		const { fetch, calls } = fakeFetch((call) => {
			if (isTagLookup(call)) {
				return { ok: false, status: 404, body: { message: "Not Found" } };
			}
			if (isList(call)) {
				return { ok: true, status: 200, body: [draft] };
			}
			return { ok: true, status: 200, body: draft };
		});

		const res = await upsertRelease(
			{ repo: "o/r", tag: "v-draft", body: "b", draft: true },
			opts(fetch),
		);

		assert.equal(res.action, "updated");
		assert.equal(res.id, 99);
		assert.ok(!calls.some((c) => c.method === "POST"));
		const patch = calls.find((c) => c.method === "PATCH");
		assert.ok(patch?.url.endsWith("/releases/99"));
	});

	it("paginates the release list to find a draft beyond the first page", async () => {
		const target = {
			id: 555,
			html_url: "https://x/untagged-zzz",
			tag_name: "v-far",
		};
		const page1 = Array.from({ length: 100 }, (_v, i) => ({
			id: i + 1,
			html_url: `https://x/${i}`,
			tag_name: `other-${i}`,
		}));
		const { fetch } = fakeFetch((call) => {
			if (isTagLookup(call)) {
				return { ok: false, status: 404, body: {} };
			}
			if (isList(call)) {
				return {
					ok: true,
					status: 200,
					body: call.url.includes("page=2") ? [target] : page1,
				};
			}
			return { ok: true, status: 200, body: target };
		});

		const res = await upsertRelease(
			{ repo: "o/r", tag: "v-far", body: "b", draft: true },
			opts(fetch),
		);
		assert.equal(res.action, "updated");
		assert.equal(res.id, 555);
	});

	it("is idempotent: a second run updates, it does not create again", async () => {
		let created: {
			id: number;
			html_url: string;
			tag_name: string;
		} | null = null;
		const { fetch, calls } = fakeFetch((call) => {
			if (isTagLookup(call)) {
				// Published release: once created, the tags endpoint resolves it.
				return created
					? { ok: true, status: 200, body: created }
					: { ok: false, status: 404, body: { message: "Not Found" } };
			}
			if (isList(call)) {
				return { ok: true, status: 200, body: created ? [created] : [] };
			}
			if (call.method === "POST") {
				created = {
					id: 100,
					html_url: "https://x/releases/tag/v3",
					tag_name: "v3",
				};
				return { ok: true, status: 201, body: created };
			}
			return { ok: true, status: 200, body: created };
		});

		const first = await upsertRelease(
			{ repo: "o/r", tag: "v3", body: "n" },
			opts(fetch),
		);
		const second = await upsertRelease(
			{ repo: "o/r", tag: "v3", body: "n" },
			opts(fetch),
		);

		assert.equal(first.action, "created");
		assert.equal(second.action, "updated");
		assert.equal(second.htmlUrl, first.htmlUrl);
		// Exactly one POST across both runs — the invariant that guards duplicates.
		assert.equal(calls.filter((c) => c.method === "POST").length, 1);
	});

	it("throws a GitHubApiError on a non-ok create response", async () => {
		const { fetch } = fakeFetch((call) => {
			if (isTagLookup(call)) {
				return { ok: false, status: 404, body: {} };
			}
			if (isList(call)) {
				return { ok: true, status: 200, body: [] };
			}
			return { ok: false, status: 422, body: { message: "Validation Failed" } };
		});

		await assert.rejects(
			() => upsertRelease({ repo: "o/r", tag: "v9", body: "b" }, opts(fetch)),
			(err: unknown) => err instanceof GitHubApiError && err.status === 422,
		);
	});

	it("rejects a malformed repo", async () => {
		const { fetch } = fakeFetch(() => ({ ok: true, status: 200, body: {} }));
		await assert.rejects(
			() =>
				upsertRelease(
					{ repo: "not-a-repo", tag: "v1", body: "b" },
					opts(fetch),
				),
			/invalid repo/,
		);
	});

	it("passes target_commitish only when creating", async () => {
		const { fetch, calls } = fakeFetch((call) => {
			if (isTagLookup(call)) {
				return { ok: false, status: 404, body: {} };
			}
			if (isList(call)) {
				return { ok: true, status: 200, body: [] };
			}
			return {
				ok: true,
				status: 201,
				body: { id: 1, html_url: "https://x/1", tag_name: "v1" },
			};
		});

		await upsertRelease(
			{ repo: "o/r", tag: "v1", body: "b", targetCommitish: "main" },
			opts(fetch),
		);

		const post = calls.find((c) => c.method === "POST");
		const postBody = post?.body as Record<string, unknown>;
		assert.equal(postBody.target_commitish, "main");
	});
});
