// QA4 — idempotency + data-loss / duplication guards on the publish path.
//
// These tests are permanent CI guards for the *classes* of defect QA4 hunts:
//   1. `published` must imply a REAL release actually persisted onto the draft row
//      (no phantom publish when the persist matches zero rows — silent URL loss).
//   2. The draft is never flipped to `published` before a real release result
//      exists (ordering: side effect first, status second).
//   3. Re-running publish never diverges: the persisted URL always equals the
//      release the client resolved.
//   4. `upsertRelease` never issues more than one create for a tag across re-runs,
//      and updates a pre-existing tag/release in place (no duplicate).
//
// They complement `publish-worker.test.ts` / `github-release.test.ts`, targeting
// the invariants those files assert about but do not fully pin down.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type FetchLike,
	upsertRelease,
} from "../../workers/lib/github-release.ts";
import {
	type DraftStore,
	PUBLISHED_STATUS,
	type PublishInput,
	publishRelease,
	type ReleaseClient,
} from "../../workers/publish.ts";

const input: PublishInput = {
	draftId: 7,
	repo: "o/r",
	notesMd: "# Release\n\n- a change",
	tag: "v1.0.0",
};

const okClient = (
	htmlUrl = "https://github.com/o/r/releases/tag/v1.0.0",
): ReleaseClient => {
	return () =>
		Promise.resolve({
			id: 1,
			htmlUrl,
			tag: "v1.0.0",
			action: "created",
		});
};

describe("publish invariant: `published` implies a persisted release row", () => {
	it("throws instead of reporting success when the persist matched 0 rows (no silent URL loss)", async () => {
		// A real release WAS created, but the draft row update matched nothing
		// (stale/wrong draftId, deleted row). Reporting `published` here would drop
		// the release URL silently and leave the row inconsistent.
		const store: DraftStore = { markPublished: () => Promise.resolve(0) };
		await assert.rejects(
			() => publishRelease(input, { client: okClient(), store }),
			/no release_drafts row matched/,
		);
	});

	it("succeeds only when the persist actually updated a row", async () => {
		const writes: Array<{ draftId: string | number; releaseUrl: string }> = [];
		const store: DraftStore = {
			markPublished: (draftId, fields) => {
				writes.push({ draftId, releaseUrl: fields.releaseUrl });
				return Promise.resolve(1);
			},
		};
		const res = await publishRelease(input, {
			client: okClient(),
			store,
			now: () => "2025-01-01T00:00:00.000Z",
		});
		assert.equal(res.status, PUBLISHED_STATUS);
		// The persisted URL is exactly the released URL, on the right draft.
		assert.deepEqual(writes, [
			{ draftId: 7, releaseUrl: "https://github.com/o/r/releases/tag/v1.0.0" },
		]);
	});
});

describe("publish ordering: side effect before status flip", () => {
	it("never persists `published` if the release side effect fails", async () => {
		let persisted = false;
		const store: DraftStore = {
			markPublished: () => {
				persisted = true;
				return Promise.resolve(1);
			},
		};
		const failing: ReleaseClient = () =>
			Promise.reject(new Error("github down"));
		await assert.rejects(
			() => publishRelease(input, { client: failing, store }),
			/github down/,
		);
		assert.equal(
			persisted,
			false,
			"the draft must not be marked published when no release was created",
		);
	});

	it("calls the release client strictly before the store (create, then persist)", async () => {
		const order: string[] = [];
		const client: ReleaseClient = () => {
			order.push("client");
			return Promise.resolve({
				id: 1,
				htmlUrl: "https://github.com/o/r/releases/tag/v1.0.0",
				tag: "v1.0.0",
				action: "created",
			});
		};
		const store: DraftStore = {
			markPublished: () => {
				order.push("store");
				return Promise.resolve(1);
			},
		};
		await publishRelease(input, { client, store });
		assert.deepEqual(order, ["client", "store"]);
	});
});

describe("publish idempotency: re-run never diverges", () => {
	it("persists the same release URL the client resolved, on every run", async () => {
		const url = "https://github.com/o/r/releases/tag/v1.0.0";
		const writes: string[] = [];
		const store: DraftStore = {
			markPublished: (_id, fields) => {
				writes.push(fields.releaseUrl);
				return Promise.resolve(1);
			},
		};
		const first = await publishRelease(input, { client: okClient(url), store });
		const second = await publishRelease(input, {
			client: okClient(url),
			store,
		});
		assert.equal(first.releaseUrl, url);
		assert.equal(second.releaseUrl, first.releaseUrl);
		assert.deepEqual(writes, [url, url]);
	});
});

// ── A pre-existing tag/release must be updated in place, never duplicated. ──

interface Call {
	url: string;
	method: string;
	body?: unknown;
}

function fakeFetch(
	responder: (call: Call) => {
		ok: boolean;
		status: number;
		body: unknown;
	},
): { fetch: FetchLike; calls: Call[] } {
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

describe("upsertRelease: a pre-existing tag is updated, never duplicated", () => {
	it("PATCHes the existing published release and issues zero POSTs", async () => {
		const existing = {
			id: 7,
			html_url: "https://github.com/o/r/releases/tag/v9",
			tag_name: "v9",
		};
		const { fetch, calls } = fakeFetch(() => {
			// Tag lookup resolves the pre-existing release; PATCH echoes it back.
			return { ok: true, status: 200, body: existing };
		});
		const res = await upsertRelease(
			{ repo: "o/r", tag: "v9", body: "updated notes" },
			{ token: "t", fetchImpl: fetch },
		);
		assert.equal(res.action, "updated");
		assert.equal(
			calls.filter((c) => c.method === "POST").length,
			0,
			"a pre-existing release must never be re-created",
		);
		assert.equal(calls.filter((c) => c.method === "PATCH").length, 1);
	});

	it("issues exactly one POST across a create-then-rerun sequence", async () => {
		let created: { id: number; html_url: string; tag_name: string } | null =
			null;
		const { fetch, calls } = fakeFetch((call) => {
			const isTag = call.method === "GET" && call.url.includes("/tags/");
			const isList = call.method === "GET" && call.url.includes("per_page");
			if (isTag) {
				return created
					? { ok: true, status: 200, body: created }
					: { ok: false, status: 404, body: { message: "Not Found" } };
			}
			if (isList) {
				return { ok: true, status: 200, body: created ? [created] : [] };
			}
			if (call.method === "POST") {
				created = {
					id: 100,
					html_url: "https://github.com/o/r/releases/tag/v10",
					tag_name: "v10",
				};
				return { ok: true, status: 201, body: created };
			}
			return { ok: true, status: 200, body: created };
		});
		const opts = { token: "t", fetchImpl: fetch };
		const a = await upsertRelease({ repo: "o/r", tag: "v10", body: "n" }, opts);
		const b = await upsertRelease({ repo: "o/r", tag: "v10", body: "n" }, opts);
		assert.equal(a.action, "created");
		assert.equal(b.action, "updated");
		assert.equal(
			calls.filter((c) => c.method === "POST").length,
			1,
			"re-running publish must never create a second release",
		);
	});
});
