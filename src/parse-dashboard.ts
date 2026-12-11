export type DashboardAction = "check-answered" | "check-all" | "show-hide-all" | "reset-all";

export type ScoreKind =
	| "correct-score"
	| "incorrect-score"
	| "unanswered-score"
	| "answered-score";

export type DashboardItem =
	| { kind: DashboardAction }
	| { kind: ScoreKind; format: string };

export interface DashboardSpec {
	liveUpdate: boolean;
	/** When false, correct/incorrect {total} excludes unanswered blocks. Answered and unanswered totals always use every question. */
	includeUnanswered: boolean;
	items: DashboardItem[];
}

export type DashboardParseResult =
	| { ok: true; spec: DashboardSpec }
	| { ok: false; error: string };

const ACTIONS = new Set<DashboardAction>([
	"check-answered",
	"check-all",
	"show-hide-all",
	"reset-all",
]);

export const DEFAULT_SCORE_FORMATS: Record<ScoreKind, string> = {
	"correct-score": "Correct: {count} / {total}",
	"incorrect-score": "Incorrect: {count} / {total}",
	"unanswered-score": "Unanswered: {count} / {total}",
	"answered-score": "Answered: {count} / {total}",
};

function isScoreKind(value: string): value is ScoreKind {
	return Object.prototype.hasOwnProperty.call(DEFAULT_SCORE_FORMATS, value);
}

function isAction(value: string): value is DashboardAction {
	return ACTIONS.has(value as DashboardAction);
}

/** `{x}` and `{y}` are no longer accepted. `{count}`, `{total}`, and `{pct}` are. */
function obsoleteScoreTokens(format: string): string | null {
	const found: string[] = [];
	if (format.includes("{x}")) found.push("{x}");
	if (format.includes("{y}")) found.push("{y}");
	if (found.length === 0) return null;
	const label = found.length === 1 ? "token" : "tokens";
	return `Obsolete ${label} ${found.join(" and ")}. Use {count} and {total}.`;
}

/**
 * Parse a quaestio-dashboard fence. Visible flags keep source order.
 * `live-update` is config only and does not produce a row.
 */
export function parseDashboard(source: string): DashboardParseResult {
	const seen = new Set<string>();
	const items: DashboardItem[] = [];
	let liveUpdate = true;
	let includeUnanswered = true;

	const lines = source.replace(/\r\n/g, "\n").split("\n");
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line) continue;

		const colon = line.indexOf(":");
		const key = (colon >= 0 ? line.slice(0, colon) : line).trim().toLowerCase();
		const value = colon >= 0 ? line.slice(colon + 1).trim() : "";

		if (!key) {
			return { ok: false, error: "Unknown flag." };
		}
		if (seen.has(key)) {
			return { ok: false, error: `Duplicate flag: ${key}` };
		}
		seen.add(key);

		if (key === "live-update") {
			if (value !== "true" && value !== "false") {
				return { ok: false, error: "Invalid live-update. Use true or false." };
			}
			liveUpdate = value === "true";
			continue;
		}

		if (key === "include-unanswered") {
			if (value !== "true" && value !== "false") {
				return { ok: false, error: "Invalid include-unanswered. Use true or false." };
			}
			includeUnanswered = value === "true";
			continue;
		}

		if (isAction(key)) {
			if (value) {
				return { ok: false, error: `Unexpected value for ${key}.` };
			}
			items.push({ kind: key });
			continue;
		}

		if (isScoreKind(key)) {
			const format = value || DEFAULT_SCORE_FORMATS[key];
			const obsolete = obsoleteScoreTokens(format);
			if (obsolete) {
				return { ok: false, error: obsolete };
			}
			items.push({ kind: key, format });
			continue;
		}

		return { ok: false, error: `Unknown flag: ${key}` };
	}

	return { ok: true, spec: { liveUpdate, includeUnanswered, items } };
}
