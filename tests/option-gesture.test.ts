/**
 * @jest-environment jsdom
 */
import {
	classifyOptionPress,
	hasTextSelectionIn,
	shouldToggleOnLabelClick,
} from "../src/option-gesture";

function optionRow(): { option: HTMLElement; marker: HTMLElement; label: HTMLElement } {
	const option = document.createElement("div");
	option.className = "quaestio-option";
	const marker = document.createElement("span");
	marker.className = "quaestio-option-marker";
	const label = document.createElement("span");
	label.className = "quaestio-option-label";
	label.textContent = "Answer text";
	option.append(marker, label);
	document.body.append(option);
	return { option, marker, label };
}

describe("option gesture", () => {
	afterEach(() => {
		document.body.replaceChildren();
		window.getSelection()?.removeAllRanges();
	});

	it("toggles on marker and row padding, defers label presses, ignores locked rows", () => {
		const { option, marker, label } = optionRow();
		expect(classifyOptionPress(marker, false)).toBe("toggle-now");
		expect(classifyOptionPress(option, false)).toBe("toggle-now");
		expect(classifyOptionPress(label, false)).toBe("defer-to-click");
		expect(classifyOptionPress(label, true)).toBe("ignore");
		expect(classifyOptionPress(marker, true)).toBe("ignore");
	});

	it("toggles a label click only when the selection is collapsed", () => {
		const { option, label } = optionRow();
		const selection = window.getSelection();
		expect(selection).not.toBeNull();
		if (!selection) return;

		expect(shouldToggleOnLabelClick(option, selection)).toBe(true);
		expect(hasTextSelectionIn(option, selection)).toBe(false);

		const range = document.createRange();
		range.selectNodeContents(label);
		selection.removeAllRanges();
		selection.addRange(range);

		expect(hasTextSelectionIn(option, selection)).toBe(true);
		expect(shouldToggleOnLabelClick(option, selection)).toBe(false);
	});
});
