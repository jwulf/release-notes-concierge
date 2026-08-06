// QA4 — idempotency + data-loss / duplication guards on the publish path.
//
// These tests are permanent CI guards for the *classes* of defect QA4 hunts:
//   1. `published` must imply a REAL release actually persisted onto the draft row
//      (no phantom publish when the persist matches zero rows — silent URL loss).
//   2. The draft is never flipped to `published` before a real release result
//      exists (ordering: side effect first, status second).
//   3. Re-running publish never diverges: the persisted URL always equals the
//      release the client resolved.
//
// They complement `publish-worker.test.ts` / `github-release.test.ts`, targeting
// the invariants those files assert about but do not fully pin down. The
// `upsertRelease` create/PATCH-idempotency invariants live in
// `github-release.test.ts`; this file stays focused on publish orchestration.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
