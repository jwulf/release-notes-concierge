import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// QA5 — Security: auth completeness across every entry point.
//
// The epic-#1 / QA-epic-#6 contract for this slice is explicit: "no unauthenticated
// approve/publish, no publish against an arbitrary repo". Authentication and
// authorization are declared in the manifest — a webhook's inbound `auth` policy
// (ADR 0025) and the app `security` block with role-based `rules` (ADR 0028). These
// static guards pin those invariants so a future edit can't silently drop auth from a
// sensitive entry point (start / approve / request-changes) and reopen the bypass.

const here = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = path.join(here, "..", "..", "nano.app.json");

interface TriggerAction {
	message?: string;
	start?: string;
}
interface Trigger {
	id: string;
	type: string;
	auth?: string;
	action: TriggerAction;
}
interface Manifest {
	connections?: Record<string, { type: string }>;
	triggers?: Trigger[];
	security?: {
		mode?: string | string[];
		rules?: {
			actions?: Record<string, string[]>;
			surfaces?: Record<string, string[]>;
		};
	};
}

function loadManifest(): Manifest {
	return JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
}

// The messages that drive a state change a caller must be authorized to trigger:
// starting a release run, approving (→ publish), and requesting changes (→ revise).
const SENSITIVE_MESSAGES = [
	"release-notes-concierge.release-requested",
	"release-notes-concierge.approve",
	"release-notes-concierge.request-changes",
];

function modes(security: Manifest["security"]): string[] {
	const m = security?.mode;
	if (m === undefined) return [];
	return Array.isArray(m) ? m : [m];
}

describe("QA5 — webhook entry points are authenticated", () => {
	it("every webhook trigger that starts a sensitive message declares an auth policy", () => {
		const m = loadManifest();
		const webhooks = (m.triggers ?? []).filter((t) => t.type === "webhook");
		const sensitive = webhooks.filter((t) =>
			SENSITIVE_MESSAGES.includes(t.action?.message ?? ""),
		);
		assert.ok(
			sensitive.length > 0,
			"expected at least one webhook starting a sensitive message (the release start hook)",
		);
		for (const t of sensitive) {
			assert.ok(
				typeof t.auth === "string" && t.auth.length > 0,
				`webhook trigger "${t.id}" starts "${t.action.message}" but declares no inbound auth — an unauthenticated caller can start it`,
			);
		}
	});

	it("each webhook auth policy references a declared connection", () => {
		const m = loadManifest();
		const connections = new Set(Object.keys(m.connections ?? {}));
		for (const t of (m.triggers ?? []).filter(
			(x) => x.type === "webhook" && typeof x.auth === "string",
		)) {
			const auth = t.auth as string;
			const ref = auth.includes(":") ? auth.slice(auth.indexOf(":") + 1) : auth;
			assert.ok(
				connections.has(ref),
				`webhook "${t.id}" auth "${auth}" references connection "${ref}" which is not declared`,
			);
		}
	});
});

describe("QA5 — app-user authentication is enabled", () => {
	it("declares a security block with a non-'none' auth mode", () => {
		const m = loadManifest();
		assert.ok(
			m.security,
			"manifest has no security block — pages/actions are unsecured",
		);
		const ms = modes(m.security);
		assert.ok(ms.length > 0, "security.mode is not set");
		assert.ok(
			ms.some((x) => x !== "none"),
			`security.mode is only ${JSON.stringify(ms)} — authentication is disabled`,
		);
	});
});

describe("QA5 — sensitive actions are authorized", () => {
	it("rules.actions gates every sensitive message to a non-empty role set", () => {
		const m = loadManifest();
		const rules = m.security?.rules?.actions ?? {};
		for (const msg of SENSITIVE_MESSAGES) {
			const covering = Object.entries(rules).filter(([key, roles]) => {
				const matches =
					key === msg ||
					key === `message/${msg}` ||
					key === "message/*" ||
					key === "*";
				return matches && Array.isArray(roles) && roles.length > 0;
			});
			assert.ok(
				covering.length > 0,
				`no rules.actions entry authorizes "${msg}" — it is reachable without authorization`,
			);
		}
	});

	it("gates the pages surface to a non-empty role set", () => {
		const m = loadManifest();
		const surfaces = m.security?.rules?.surfaces ?? {};
		// The guard must specifically confirm the *pages* surface (the approval UI) is
		// gated — a non-empty rule set that only authorizes some other surface (e.g.
		// `taskInbox`) leaves the approval pages ungated and must not pass.
		const covering = Object.entries(surfaces).filter(([key, roles]) => {
			const matches =
				key === "pages" ||
				key === "pages/*" ||
				key.startsWith("pages/") ||
				key === "*";
			return matches && Array.isArray(roles) && roles.length > 0;
		});
		assert.ok(
			covering.length > 0,
			"no rules.surfaces entry authorizes the pages surface — the approval UI is ungated",
		);
	});
});
