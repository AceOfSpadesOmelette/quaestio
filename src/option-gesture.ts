/** How a pointer press on a choice row should behave. */
export type OptionPressAction = "toggle-now" | "defer-to-click" | "ignore";

/**
 * Marker and row padding toggle on pointerdown. Label presses wait for click
 * so a drag can highlight text without flipping the answer.
 */
export function classifyOptionPress(target: Element, locked: boolean): OptionPressAction {
	if (locked) return "ignore";
	if (target.closest(".quaestio-option-label")) return "defer-to-click";
	return "toggle-now";
}

/** True when the current selection spans text inside the option row. */
export function hasTextSelectionIn(option: HTMLElement, selection: Selection | null): boolean {
	if (!selection || selection.isCollapsed) return false;
	const anchor = selection.anchorNode;
	const focus = selection.focusNode;
	if (anchor && option.contains(anchor)) return true;
	if (focus && option.contains(focus)) return true;
	return false;
}

/**
 * Label click toggles only when the user did not drag to highlight text.
 * Marker presses already toggled on pointerdown and never call this.
 */
export function shouldToggleOnLabelClick(
	option: HTMLElement,
	selection: Selection | null,
): boolean {
	return !hasTextSelectionIn(option, selection);
}
