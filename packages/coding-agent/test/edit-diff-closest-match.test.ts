import { describe, expect, it } from "vitest";
import { applyEditsToNormalizedContent } from "../src/core/tools/edit-diff.ts";

function expectError(fn: () => unknown): Error {
	try {
		fn();
	} catch (err) {
		return err as Error;
	}
	throw new Error("expected applyEditsToNormalizedContent to throw");
}

describe("edit-diff closest match on not-found", () => {
	it("appends the closest region when oldText drifted from the file", () => {
		const content = [
			"function greet(name) {",
			'\tconst prefix = "Hello";',
			'\treturn prefix + ", " + name + "!";',
			"}",
		].join("\n");
		// Same shape, but the second line drifted (prefix -> greeting).
		const oldText = [
			"function greet(name) {",
			'\tconst greeting = "Hello";',
			'\treturn prefix + ", " + name + "!";',
			"}",
		].join("\n");

		const error = expectError(() =>
			applyEditsToNormalizedContent(content, [{ oldText, newText: "replaced" }], "greet.ts"),
		);

		expect(error.message).toMatch(/^Could not find the exact text in greet\.ts\./);
		expect(error.message).toContain("Closest match at lines 1-4:");
		expect(error.message).toContain('  2 | \tconst prefix = "Hello";');
		expect(error.message).toContain("Re-read the file");
	});

	it("omits the closest-match section when nothing in the file is similar", () => {
		const content = "alpha\nbravo\ncharlie\n";
		const oldText = "one\ntwo\nthree";

		const error = expectError(() =>
			applyEditsToNormalizedContent(content, [{ oldText, newText: "x" }], "letters.txt"),
		);

		expect(error.message).toMatch(/^Could not find the exact text in letters\.txt\./);
		expect(error.message).not.toContain("Closest match");
	});

	it("reports the failing edit index and its own closest region for multi-edit calls", () => {
		const content = ["const a = 1;", "const b = 2;", "const c = 3;"].join("\n");
		const edits = [
			{ oldText: "const a = 1;", newText: "const a = 10;" },
			// Drifted: file has "const c = 3;".
			{ oldText: "const c = 4;", newText: "const c = 40;" },
		];

		const error = expectError(() => applyEditsToNormalizedContent(content, edits, "consts.ts"));

		expect(error.message).toMatch(/^Could not find edits\[1\] in consts\.ts\./);
		expect(error.message).toContain("Closest match at lines 3-3:");
		expect(error.message).toContain("  3 | const c = 3;");
	});

	it("caps the rendered excerpt at 20 lines for large oldText windows", () => {
		const fileLines = Array.from({ length: 40 }, (_, i) => `line number ${i + 1}`);
		const content = fileLines.join("\n");
		// Copy the first 30 lines but drift one of them so the edit cannot match.
		const oldLines = fileLines.slice(0, 30);
		oldLines[10] = "line number drifted";
		const oldText = oldLines.join("\n");

		const error = expectError(() => applyEditsToNormalizedContent(content, [{ oldText, newText: "x" }], "big.txt"));

		expect(error.message).toContain("Closest match at lines 1-20:");
		expect(error.message).toContain("  20 | line number 20");
		expect(error.message).not.toContain("  21 | line number 21");
		expect(error.message).toContain("…");
	});
});
