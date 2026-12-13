import type { App, MarkdownPostProcessorContext } from "obsidian";
import { MarkdownRenderChild, MarkdownRenderer } from "obsidian";
import {
	classifyOptionPress,
	hasTextSelectionIn,
	shouldToggleOnLabelClick,
} from "./option-gesture";
import { gradeSelection, parseQuaestio } from "./parse-quaestio";
import { persistSelections } from "./persist";
import { quaestioBlockKey, type LiveGrade, type NoteScoreSnapshot } from "./score-note";
import type { GradeResult, QuaestioQuestion } from "./types";

/** Idle flush after the user stops interacting with a block. */
const IDLE_PERSIST_MS = 1500;

/** Unique ids for options `aria-labelledby` (avoids Obsidian aria-label tooltips). */
let optionsLabelSeq = 0;

/** Active widgets keyed by their root element (same-el re-renders). */
const widgetRegistry = new WeakMap<HTMLElement, QuaestioWidget>();

/** All live widgets (for flush-all on leaf change / unload). */
const liveWidgets = new Set<QuaestioWidget>();

type NoteListener = (sourcePath: string) => void;
const noteListeners = new Set<NoteListener>();

export function subscribeNoteChanges(listener: NoteListener): () => void {
	noteListeners.add(listener);
	return () => {
		noteListeners.delete(listener);
	};
}

function notifyNoteChanged(sourcePath: string): void {
	for (const listener of [...noteListeners]) {
		listener(sourcePath);
	}
}

export type { NoteScoreSnapshot } from "./score-note";

function blockKey(ctx: MarkdownPostProcessorContext, source: string): string {
	return quaestioBlockKey(ctx.sourcePath, source);
}

function liveWidgetsInNote(sourcePath: string): QuaestioWidget[] {
	const out: QuaestioWidget[] = [];
	for (const widget of liveWidgets) {
		if (!widget.isLive()) continue;
		if (widget.sourcePath !== sourcePath) continue;
		out.push(widget);
	}
	return out;
}

/** One widget per block when the same note is open in more than one pane. */
function uniqueWidgets(widgets: QuaestioWidget[]): QuaestioWidget[] {
	const byKey = new Map<string, QuaestioWidget>();
	for (const widget of widgets) {
		if (!byKey.has(widget.blockKey)) byKey.set(widget.blockKey, widget);
	}
	return [...byKey.values()];
}

export function scoreNote(sourcePath: string): NoteScoreSnapshot {
	const widgets = uniqueWidgets(liveWidgetsInNote(sourcePath));
	let correct = 0;
	let incorrect = 0;
	let unanswered = 0;
	let anyRevealed = false;
	for (const widget of widgets) {
		const grade = widget.currentGrade();
		if (grade === "correct") correct += 1;
		else if (grade === "incorrect") incorrect += 1;
		else unanswered += 1;
		if (widget.isAnswerRevealed()) anyRevealed = true;
	}
	return { total: widgets.length, correct, incorrect, unanswered, anyRevealed };
}

/** In-memory grades for mounted blocks, including ones not yet drawn into the page. */
export function liveGradesForNote(sourcePath: string): LiveGrade[] {
	const out: LiveGrade[] = [];
	for (const widget of liveWidgets) {
		if (!widget.isActive()) continue;
		if (widget.sourcePath !== sourcePath) continue;
		out.push({
			key: widget.blockKey,
			grade: widget.currentGrade(),
			revealed: widget.isAnswerRevealed(),
		});
	}
	return out;
}

export function checkAnsweredInNote(sourcePath: string): void {
	for (const widget of liveWidgetsInNote(sourcePath)) {
		if (widget.hasSelection()) widget.handleCheck();
	}
}

export function checkAllInNote(sourcePath: string): void {
	for (const widget of liveWidgetsInNote(sourcePath)) {
		widget.handleCheck();
	}
}

/** Show every answer if none are open; otherwise hide every answer. */
export function toggleRevealAllInNote(sourcePath: string): void {
	const widgets = liveWidgetsInNote(sourcePath);
	const anyRevealed = uniqueWidgets(widgets).some((widget) => widget.isAnswerRevealed());
	const next = !anyRevealed;
	for (const widget of widgets) {
		widget.setAnswerRevealed(next);
	}
}

export function resetAllInNote(sourcePath: string): void {
	for (const widget of liveWidgetsInNote(sourcePath)) {
		widget.handleReset();
	}
}

/**
 * Latest in-memory selection state per quaestio block, so remounts after our own
 * vault.write do not clobber clicks that happened during the write/remount window.
 */
const selectionCache = new Map<string, Record<number, boolean>>();

/**
 * Reveal / grade UI state per block. Survives Live Preview remounts that wipe
 * the widget instance (Show answer / Check / Reset would otherwise flash away).
 */
interface UiCache {
	revealed: boolean;
	graded: boolean;
	result: GradeResult | null;
	choicesLocked: boolean;
}

const uiCache = new Map<string, UiCache>();

export function getQuaestioWidgetForRoot(el: HTMLElement): QuaestioWidget | undefined {
	return widgetRegistry.get(el);
}

/** Flush every live widget's selections to disk (leaf change / plugin unload). */
export async function flushAllQuaestioSelections(): Promise<void> {
	const widgets = [...liveWidgets];
	await Promise.all(widgets.map((w) => w.flushNow()));
}

/**
 * Document-capture pointerdown: run before CodeMirror so the first press
 * toggles the option. Does not call preventDefault (that would cancel click).
 * Presses on the answer label wait for click so a drag can select text.
 */
export function onQuaestioPointerDown(ev: PointerEvent): void {
	// Primary pointer only (left mouse / main touch)
	if (ev.button !== 0) return;

	const target = ev.target;
	if (!(target instanceof Element)) return;

	const block = target.closest(".quaestio-block");
	if (!(block instanceof HTMLElement)) return;

	const widget = widgetRegistry.get(block);
	if (!widget || !widget.isLive()) return;

	const option = target.closest(".quaestio-option");
	if (option instanceof HTMLElement && block.contains(option)) {
		ev.stopPropagation();
		const locked = option.classList.contains("is-locked") || widget.isChoicesLocked();
		const action = classifyOptionPress(target, locked);
		if (action !== "toggle-now") return;
		const index = Number(option.dataset.index ?? "0");
		if (Number.isFinite(index) && index >= 1) {
			widget.handleOption(index);
		}
		return;
	}

	const checkBtn = target.closest(".quaestio-btn-check");
	if (checkBtn instanceof HTMLElement && block.contains(checkBtn)) {
		ev.stopPropagation();
		widget.handleCheck();
		return;
	}

	const showBtn = target.closest(".quaestio-btn-show");
	if (showBtn instanceof HTMLElement && block.contains(showBtn)) {
		ev.stopPropagation();
		widget.handleToggleAnswer();
		return;
	}

	const resetBtn = target.closest(".quaestio-btn-reset");
	if (resetBtn instanceof HTMLElement && block.contains(resetBtn)) {
		ev.stopPropagation();
		widget.handleReset();
	}
}

/**
 * Bubble-phase click: finish label toggles, or stop leftover clicks from
 * placing a Live Preview cursor after a pointerdown toggle.
 */
export function onQuaestioClick(ev: MouseEvent): void {
	const target = ev.target;
	if (!(target instanceof Element)) return;

	const block = target.closest(".quaestio-block");
	if (!(block instanceof HTMLElement)) return;

	const option = target.closest(".quaestio-option");
	if (option instanceof HTMLElement && block.contains(option)) {
		const widget = widgetRegistry.get(block);
		const selecting = hasTextSelectionIn(option, window.getSelection());
		if (selecting) {
			ev.stopPropagation();
			return;
		}

		if (
			widget &&
			widget.isLive() &&
			target.closest(".quaestio-option-label") &&
			shouldToggleOnLabelClick(option, window.getSelection())
		) {
			const locked = option.classList.contains("is-locked") || widget.isChoicesLocked();
			if (!locked) {
				const index = Number(option.dataset.index ?? "0");
				if (Number.isFinite(index) && index >= 1) {
					widget.handleOption(index);
				}
			}
		}

		ev.preventDefault();
		ev.stopPropagation();
		return;
	}

	const btn = target.closest(".quaestio-btn");
	if (btn instanceof HTMLElement && block.contains(btn)) {
		ev.preventDefault();
		ev.stopPropagation();
	}
}

export function renderQuaestio(
	app: App,
	source: string,
	el: HTMLElement,
	ctx: MarkdownPostProcessorContext,
): void {
	const existingWidget = widgetRegistry.get(el);

	// Same element still has a live widget → update in place (no DOM destroy)
	if (existingWidget && existingWidget.isLive()) {
		const parsed = parseQuaestio(source);
		if (parsed.ok) {
			existingWidget.update(parsed.question);
		} else {
			existingWidget.markDestroyed();
			widgetRegistry.delete(el);
			el.empty();
			el.addClass("quaestio-block");
			el.createEl("pre", {
				cls: "quaestio-error",
				text: parsed.error,
			});
		}
		return;
	}

	// Element was cleared or first render — build fresh
	if (existingWidget) {
		existingWidget.markDestroyed();
		widgetRegistry.delete(el);
	}

	el.empty();
	el.addClass("quaestio-block");

	const parsed = parseQuaestio(source);
	if (!parsed.ok) {
		el.createEl("pre", {
			cls: "quaestio-error",
			text: parsed.error,
		});
		return;
	}

	const key = blockKey(ctx, source);
	const cached = selectionCache.get(key);
	if (cached) {
		for (const opt of parsed.question.options) {
			if (Object.prototype.hasOwnProperty.call(cached, opt.index)) {
				opt.selected = Boolean(cached[opt.index]);
			}
		}
	}

	const widget = new QuaestioWidget(app, el, ctx, parsed.question, key);
	widgetRegistry.set(el, widget);
	ctx.addChild(widget);
	void widget.mount();
}

async function renderMd(
	app: App,
	component: MarkdownRenderChild,
	markdown: string,
	el: HTMLElement,
	sourcePath: string,
): Promise<void> {
	el.empty();
	await MarkdownRenderer.render(app, markdown, el, sourcePath, component);
}

class QuaestioWidget extends MarkdownRenderChild {
	private revealed = false;
	private graded = false;
	private lastResult: GradeResult | null = null;
	/** When true, option clicks are ignored until Reset. */
	private choicesLocked = false;
	private idleTimer: number | null = null;
	private optionEls: HTMLElement[] = [];
	private resultEl: HTMLElement | null = null;
	private revealEl: HTMLElement | null = null;
	private showBtn: HTMLElement | null = null;
	private multi = false;
	private destroyed = false;
	/** True when local selections may be ahead of the file. */
	private dirty = false;
	private persisting = false;

	constructor(
		private readonly app: App,
		readonly root: HTMLElement,
		private readonly ctx: MarkdownPostProcessorContext,
		private question: QuaestioQuestion,
		private readonly key: string,
	) {
		super(root);
	}

	onload(): void {
		liveWidgets.add(this);
	}

	onunload(): void {
		const sourcePath = this.ctx.sourcePath;
		liveWidgets.delete(this);
		widgetRegistry.delete(this.root);
		// Fire-and-forget flush; Obsidian may unload before it completes
		void this.flushNow();
		this.markDestroyed();
		notifyNoteChanged(sourcePath);
	}

	/** Still registered; selections are usable even before the options are in the DOM. */
	isActive(): boolean {
		return !this.destroyed;
	}

	/** Widget DOM is still attached and interactive. */
	isLive(): boolean {
		if (this.destroyed) return false;
		if (!this.root.isConnected) return false;
		const first = this.optionEls[0];
		if (!first) return false;
		return first.isConnected;
	}

	markDestroyed(): void {
		this.destroyed = true;
		this.clearIdleTimer();
		liveWidgets.delete(this);
	}

	/**
	 * Sync from a re-parsed question without destroying the DOM.
	 * When dirty, keep local selections (user may have clicked during persist).
	 */
	update(newQuestion: QuaestioQuestion): void {
		if (this.destroyed) return;

		const localSelected = this.dirty
			? Object.fromEntries(
					this.question.options.map((o) => [o.index, o.selected]),
				)
			: null;

		this.question = newQuestion;
		this.multi = newQuestion.numberOfCorrectAnswers > 1;

		if (localSelected) {
			for (const opt of this.question.options) {
				if (Object.prototype.hasOwnProperty.call(localSelected, opt.index)) {
					opt.selected = Boolean(localSelected[opt.index]);
				}
			}
		} else {
			// Overlay session cache so a flush-induced remount cannot roll back
			const cached = selectionCache.get(this.key);
			if (cached) {
				for (const opt of this.question.options) {
					if (Object.prototype.hasOwnProperty.call(cached, opt.index)) {
						opt.selected = Boolean(cached[opt.index]);
					}
				}
			}
		}

		this.updateOptionVisuals();

		if (this.revealed || this.graded) {
			this.applyFeedback();
		}

		if (this.choicesLocked || this.graded || this.revealed) {
			this.applyChoiceLockVisuals();
		}

		this.cacheSelections();
	}

	async mount(): Promise<void> {
		if (this.destroyed) return;

		this.multi = this.question.numberOfCorrectAnswers > 1;

		// Build the full interactive shell synchronously first so clicks work
		// immediately — even while markdown labels are still rendering.
		const title = this.root.createDiv( { cls: "quaestio-title" });
		const stem = this.root.createDiv( { cls: "quaestio-stem" });

		const optionsLabelId = `quaestio-options-label-${optionsLabelSeq++}`;
		const optionsWrap = this.root.createDiv( {
			cls: "quaestio-options",
			attr: {
				role: this.multi ? "group" : "radiogroup",
				"aria-labelledby": optionsLabelId,
			},
		});
		optionsWrap.createSpan({
			cls: "quaestio-visually-hidden",
			attr: { id: optionsLabelId },
			text: "Answer choices",
		});

		for (const opt of this.question.options) {
			// Use div (not button) so Obsidian theme button height/overflow rules
			// cannot clip wrapped option text.
			const btn = optionsWrap.createDiv( {
				cls: "quaestio-option",
				attr: {
					role: "button",
					tabindex: "0",
					"data-index": String(opt.index),
					"aria-pressed": opt.selected ? "true" : "false",
				},
			});
			if (opt.selected) btn.addClass("is-selected");

			const marker = btn.createSpan( { cls: "quaestio-option-marker" });
			if (opt.selected) marker.addClass("is-filled");

			// Plain-text fallback until markdown finishes
			const label = btn.createSpan( { cls: "quaestio-option-label" });
			label.setText(opt.text);

			this.optionEls.push(btn);
		}

		const actions = this.root.createDiv( { cls: "quaestio-actions" });

		actions.createEl("button", {
			cls: "quaestio-btn quaestio-btn-check",
			attr: { type: "button" },
			text: "Check",
		});

		this.showBtn = actions.createEl("button", {
			cls: "quaestio-btn quaestio-btn-show",
			attr: { type: "button" },
			text: "Show answer",
		});

		actions.createEl("button", {
			cls: "quaestio-btn quaestio-btn-reset",
			attr: { type: "button" },
			text: "Reset",
		});

		this.resultEl = this.root.createDiv( {
			cls: "quaestio-result",
			attr: { hidden: "true" },
		});

		this.revealEl = this.root.createDiv( {
			cls: "quaestio-reveal",
			attr: { hidden: "true" },
		});

		const caLabel = this.revealEl.createDiv( {
			cls: "quaestio-section-label",
		});
		caLabel.setText("Correct answer:");

		const caBody = this.revealEl.createDiv( {
			cls: "quaestio-correct-answer",
		});

		const explLabel = this.revealEl.createDiv( {
			cls: "quaestio-section-label",
		});
		explLabel.setText("Explanation:");

		const explBody = this.revealEl.createDiv( {
			cls: "quaestio-explanation",
		});

		// Restore Show answer / Check / result UI before async markdown fill
		// so a remount does not flash the panel away.
		this.restoreUiState();
		notifyNoteChanged(this.ctx.sourcePath);

		// Fill markdown content asynchronously; options are already interactive
		await renderMd(
			this.app,
			this,
			this.question.title,
			title,
			this.ctx.sourcePath,
		);
		if (this.destroyed) return;

		await renderMd(
			this.app,
			this,
			this.question.stem,
			stem,
			this.ctx.sourcePath,
		);
		if (this.destroyed) return;

		for (let i = 0; i < this.question.options.length; i++) {
			if (this.destroyed) return;
			const opt = this.question.options[i];
			const btn = this.optionEls[i];
			if (!opt || !btn) continue;
			const label = btn.querySelector(".quaestio-option-label");
			if (!(label instanceof HTMLElement)) continue;
			await renderMd(this.app, this, opt.text, label, this.ctx.sourcePath);
		}
		if (this.destroyed) return;

		await renderMd(
			this.app,
			this,
			this.question.correctAnswerRaw || "(none)",
			caBody,
			this.ctx.sourcePath,
		);
		if (this.destroyed) return;

		await renderMd(
			this.app,
			this,
			this.question.explanation || "(none)",
			explBody,
			this.ctx.sourcePath,
		);

		// Re-apply after markdown fill (labels replaced but feedback classes stay on buttons)
		if (!this.destroyed && (this.revealed || this.graded)) {
			this.applyFeedback();
		}
	}

	/** Called from document-level capture pointerdown. */
	handleOption(index: number): void {
		if (this.destroyed) return;
		this.onOptionClick(index, this.multi);
	}

	isChoicesLocked(): boolean {
		return this.choicesLocked || this.graded || this.revealed;
	}

	handleCheck(): void {
		if (this.destroyed) return;
		this.onCheck();
	}

	handleToggleAnswer(): void {
		if (this.destroyed) return;
		this.onToggleAnswer();
	}

	handleReset(): void {
		if (this.destroyed) return;
		this.onReset();
	}

	get sourcePath(): string {
		return this.ctx.sourcePath;
	}

	get blockKey(): string {
		return this.key;
	}

	currentGrade(): GradeResult {
		return gradeSelection(this.question);
	}

	hasSelection(): boolean {
		return this.question.options.some((opt) => opt.selected);
	}

	isAnswerRevealed(): boolean {
		return this.revealed;
	}

	/** Open or close the answer panel without toggling when already in that state. */
	setAnswerRevealed(revealed: boolean): void {
		if (this.destroyed) return;
		if (this.revealed === revealed) return;
		this.applyRevealState(revealed);
		this.dirty = true;
		void this.flushNow();
		notifyNoteChanged(this.sourcePath);
	}

	/** Immediate flush (Check / unload / leaf change). */
	async flushNow(): Promise<void> {
		this.clearIdleTimer();
		if (this.destroyed && !this.dirty) return;
		if (!this.dirty) return;
		if (this.persisting) return;

		this.persisting = true;
		const map = this.selectedMap();
		this.cacheSelections();
		this.cacheUiState();
		try {
			await persistSelections(
				this.app,
				this.ctx,
				this.root,
				map,
				this.revealed,
				this.graded,
			);
			if (!this.destroyed) {
				this.dirty = false;
				this.question.answerRevealed = this.revealed;
				this.question.answerChecked = this.graded;
			}
		} finally {
			this.persisting = false;
		}
	}

	private onOptionClick(index: number, multi: boolean): void {
		if (this.choicesLocked || this.graded || this.revealed) return;

		if (multi) {
			const opt = this.question.options.find((o) => o.index === index);
			if (opt) opt.selected = !opt.selected;
		} else {
			const current = this.question.options.find((o) => o.index === index);
			const wasSelected = current?.selected ?? false;
			for (const opt of this.question.options) {
				opt.selected = false;
			}
			if (current && !wasSelected) {
				current.selected = true;
			}
		}

		this.dirty = true;
		this.graded = false;
		this.lastResult = null;
		this.clearOptionFeedback();
		this.updateOptionVisuals();
		this.hideResult();
		this.cacheSelections();
		this.cacheUiState();
		// Do NOT persist on every click — schedule idle flush only
		this.scheduleIdlePersist();
		notifyNoteChanged(this.sourcePath);
	}

	private onCheck(): void {
		const result = gradeSelection(this.question);
		this.graded = true;
		this.lastResult = result;
		this.lockChoices();
		this.applyFeedback();
		this.showResult(result);
		this.cacheUiState();
		// Persist selections and answer-checked. Check does not open the reveal panel.
		this.dirty = true;
		void this.flushNow();
		notifyNoteChanged(this.sourcePath);
	}

	private applyRevealState(revealed: boolean): void {
		this.setRevealed(revealed);
		if (this.revealed) {
			this.lockChoices();
			this.applyFeedback();
		} else if (!this.graded) {
			this.clearOptionFeedback();
			this.updateOptionVisuals();
		}
	}

	private onToggleAnswer(): void {
		this.applyRevealState(!this.revealed);
		this.dirty = true;
		void this.flushNow();
		notifyNoteChanged(this.sourcePath);
	}

	/** Clear selections, grading, and reveal panel back to a fresh quaestio. */
	private onReset(): void {
		for (const opt of this.question.options) {
			opt.selected = false;
		}
		this.graded = false;
		this.lastResult = null;
		this.dirty = true;
		this.unlockChoices();
		this.clearOptionFeedback();
		this.updateOptionVisuals();
		this.hideResult();
		this.setRevealed(false);
		this.cacheSelections();
		this.cacheUiState();
		void this.flushNow();
		notifyNoteChanged(this.sourcePath);
	}

	private lockChoices(): void {
		this.choicesLocked = true;
		this.applyChoiceLockVisuals();
		this.cacheUiState();
	}

	private unlockChoices(): void {
		this.choicesLocked = false;
		this.applyChoiceLockVisuals();
		this.cacheUiState();
	}

	private applyChoiceLockVisuals(): void {
		const locked = this.choicesLocked || this.graded || this.revealed;
		for (const btn of this.optionEls) {
			btn.toggleClass("is-locked", locked);
			btn.setAttribute("aria-disabled", locked ? "true" : "false");
			btn.setAttribute("tabindex", locked ? "-1" : "0");
		}
	}

	private setRevealed(revealed: boolean): void {
		this.revealed = revealed;
		this.question.answerRevealed = revealed;
		if (this.revealEl) {
			if (revealed) {
				this.revealEl.removeAttribute("hidden");
			} else {
				this.revealEl.setAttribute("hidden", "true");
			}
		}
		if (this.showBtn) {
			this.showBtn.setText(revealed ? "Hide answer" : "Show answer");
		}
		this.cacheUiState();
	}

	private updateOptionVisuals(): void {
		for (const btn of this.optionEls) {
			const index = Number(btn.dataset.index ?? "0");
			const opt = this.question.options.find((o) => o.index === index);
			if (!opt) continue;

			btn.toggleClass("is-selected", opt.selected);
			btn.setAttribute("aria-pressed", opt.selected ? "true" : "false");

			const marker = btn.querySelector(".quaestio-option-marker");
			if (marker instanceof HTMLElement) {
				marker.toggleClass("is-filled", opt.selected);
			}
		}
	}

	private clearOptionFeedback(): void {
		for (const btn of this.optionEls) {
			btn.removeClass("is-correct");
			btn.removeClass("is-incorrect");
			btn.removeClass("is-missed");
		}
	}

	private applyFeedback(): void {
		this.clearOptionFeedback();
		const correct = new Set(this.question.correctIndexes);
		const showKey = this.revealed || this.graded;

		for (const btn of this.optionEls) {
			const index = Number(btn.dataset.index ?? "0");
			const opt = this.question.options.find((o) => o.index === index);
			if (!opt) continue;

			const isCorrect = correct.has(index);
			if (opt.selected && isCorrect) {
				btn.addClass("is-correct");
			} else if (opt.selected && !isCorrect) {
				btn.addClass("is-incorrect");
			} else if (!opt.selected && isCorrect && showKey) {
				btn.addClass("is-missed");
			}
		}

		this.updateOptionVisuals();
	}

	private showResult(result: GradeResult): void {
		if (!this.resultEl) return;
		this.resultEl.removeAttribute("hidden");
		this.resultEl.removeClass("is-correct");
		this.resultEl.removeClass("is-incorrect");
		this.resultEl.removeClass("is-unanswered");

		if (result === "correct") {
			this.resultEl.addClass("is-correct");
			this.resultEl.setText("Correct");
		} else if (result === "incorrect") {
			this.resultEl.addClass("is-incorrect");
			this.resultEl.setText("Incorrect");
		} else {
			this.resultEl.addClass("is-unanswered");
			this.resultEl.setText("Unanswered");
		}
	}

	private hideResult(): void {
		if (!this.resultEl) return;
		this.resultEl.setAttribute("hidden", "true");
		this.resultEl.setText("");
	}

	private selectedMap(): Record<number, boolean> {
		const map: Record<number, boolean> = {};
		for (const opt of this.question.options) {
			map[opt.index] = opt.selected;
		}
		return map;
	}

	private cacheSelections(): void {
		selectionCache.set(this.key, this.selectedMap());
	}

	private cacheUiState(): void {
		uiCache.set(this.key, {
			revealed: this.revealed,
			graded: this.graded,
			result: this.lastResult,
			choicesLocked: this.choicesLocked,
		});
	}

	/** Apply session cache or note flag after a remount / first open. */
	private restoreUiState(): void {
		const cached = uiCache.get(this.key);
		if (cached) {
			this.graded = cached.graded;
			this.lastResult = cached.result;

			if (cached.result && cached.graded) {
				this.showResult(cached.result);
			}

			this.setRevealed(cached.revealed);

			if (cached.choicesLocked || this.revealed || this.graded) {
				this.lockChoices();
			} else {
				this.applyChoiceLockVisuals();
			}

			if (this.revealed || this.graded) {
				this.applyFeedback();
			}
			return;
		}

		// Fresh open: restore Check and the answer panel from the note.
		if (this.question.answerChecked) {
			this.graded = true;
			this.lastResult = gradeSelection(this.question);
		}
		if (this.question.answerRevealed) {
			this.setRevealed(true);
		}
		if (this.graded || this.revealed) {
			this.lockChoices();
			this.applyFeedback();
		}
		if (this.graded && this.lastResult) {
			this.showResult(this.lastResult);
		}
		this.cacheUiState();
	}

	private clearIdleTimer(): void {
		if (this.idleTimer !== null) {
			window.clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
	}

	private scheduleIdlePersist(): void {
		this.clearIdleTimer();
		this.idleTimer = window.setTimeout(() => {
			this.idleTimer = null;
			if (this.destroyed) return;
			void this.flushNow();
		}, IDLE_PERSIST_MS);
	}
}
