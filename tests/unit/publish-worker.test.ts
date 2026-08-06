import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ReleaseResult } from "../../workers/lib/github-release.ts";
import {
	type DraftStore,
	PUBLISHED_STATUS,
	type PublishInput,
	publishRelease,
	type ReleaseClient,
} from "../../workers/publish.ts";

// A fake draft store that records the last publish write.
function fakeStore(): DraftStore & {
	writes: Array<{
		draftId: string | number;
		releaseUrl: string;
		updatedAt: string;
	}>;
} {
	const writes: Array<{
		draftId: string | number;
		releaseUrl: string;
		updatedAt: string;
	}> = [];
	return {
		writes,
		markPublished(draftId, fields) {
			writes.push({ draftId, ...fields });
			return Promise.resolve(1);
		},
	};
}

const input: PublishInput = {
	draftId: 5,
	repo: "o/r",
	notesMd: "# Release\n\n- thing",
	tag: "v1.2.3",
};

describe("publishRelease", () => {
	it("creates the release then persists url + published status onto the draft", async () => {
		const seen: unknown[] = [];
		const client: ReleaseClient = (i) => {
			seen.push(i);
			return Promise.resolve<ReleaseResult>({
				id: 11,
				htmlUrl: "https://github.com/o/r/releases/tag/v1.2.3",
				tag: "v1.2.3",
				action: "created",
			});
		};
		const store = fakeStore();

		const res = await publishRelease(input, {
			client,
			store,
			now: () => "2025-01-01T00:00:00.000Z",
		});

		assert.equal(res.status, PUBLISHED_STATUS);
		assert.equal(res.releaseId, 11);
		assert.equal(res.releaseUrl, "https://github.com/o/r/releases/tag/v1.2.3");
		assert.equal(res.action, "created");

		// The finalized notes are the release body.
		assert.equal((seen[0] as { body: string }).body, "# Release\n\n- thing");
		// The url + status are persisted back onto the right draft row.
		assert.deepEqual(store.writes, [
			{
				draftId: 5,
				releaseUrl: "https://github.com/o/r/releases/tag/v1.2.3",
				updatedAt: "2025-01-01T00:00:00.000Z",
			},
		]);
	});

	it("is idempotent end-to-end: a re-run reports 'updated' and stores the same url once", async () => {
		let calls = 0;
		const client: ReleaseClient = () => {
			calls += 1;
			return Promise.resolve<ReleaseResult>({
				id: 11,
				htmlUrl: "https://github.com/o/r/releases/tag/v1.2.3",
				tag: "v1.2.3",
				// A second real call resolves to an existing release → "updated".
				action: calls === 1 ? "created" : "updated",
			});
		};
		const store = fakeStore();

		const first = await publishRelease(input, { client, store });
		const second = await publishRelease(input, { client, store });

		assert.equal(first.action, "created");
		assert.equal(second.action, "updated");
		assert.equal(second.releaseUrl, first.releaseUrl);
		// Both writes target the same draft and the same URL — no divergence.
		assert.equal(store.writes.length, 2);
		assert.equal(store.writes[0]?.releaseUrl, store.writes[1]?.releaseUrl);
	});

	it("does not flip the draft to published if the release creation fails", async () => {
		const client: ReleaseClient = () => Promise.reject(new Error("boom"));
		const store = fakeStore();

		await assert.rejects(
			() => publishRelease(input, { client, store }),
			/boom/,
		);
		// The row must not be marked published when no release was created.
		assert.equal(store.writes.length, 0);
	});
});
