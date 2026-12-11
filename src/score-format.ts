import type { ScoreKind } from "./parse-dashboard";

export interface ScoreCounts {
	correct: number;
	incorrect: number;
	unanswered: number;
	total: number;
}

/** Percent with at most 2 decimal places, trailing zeros dropped (50, 33.3, 33.33). */
export function formatPercent(percent: number): string {
	if (!Number.isFinite(percent)) return "0";
	const rounded = Math.round(percent * 100) / 100;
	return String(rounded);
}

export function formatScoreLine(
	format: string,
	kind: ScoreKind,
	counts: ScoreCounts,
	includeUnanswered = true,
): string {
	const countNum =
		kind === "correct-score"
			? counts.correct
			: kind === "incorrect-score"
				? counts.incorrect
				: kind === "answered-score"
					? counts.correct + counts.incorrect
					: counts.unanswered;
	const totalNum =
		kind === "unanswered-score" || kind === "answered-score" || includeUnanswered
			? counts.total
			: counts.correct + counts.incorrect;
	const percent = totalNum === 0 ? 0 : (countNum / totalNum) * 100;
	const count = String(countNum);
	const total = String(totalNum);
	return format
		.split("{count}")
		.join(count)
		.split("{total}")
		.join(total)
		.split("{pct}")
		.join(formatPercent(percent));
}
