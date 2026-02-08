import { describe, it, expect } from "vitest";
import { preprocessNoteContent } from "./search/expressions/note_content_fulltext.js";

describe("preprocessNoteContent", () => {
    it("strips HTML tags from text/html content", () => {
        const result = preprocessNoteContent(
            "<p>Hello <b>world</b></p><div>Second paragraph</div>",
            "text",
            "text/html"
        );
        expect(result).toContain("hello");
        expect(result).toContain("world");
        expect(result).toContain("second paragraph");
        expect(result).not.toContain("<p>");
        expect(result).not.toContain("<b>");
    });

    it("preserves raw HTML when raw=true", () => {
        const result = preprocessNoteContent(
            "<p>Hello <b>world</b></p>",
            "text",
            "text/html",
            true
        );
        // raw mode should not strip tags (except &nbsp; replacement)
        expect(result).toContain("<p>");
    });

    it("replaces &nbsp; with spaces in HTML", () => {
        const result = preprocessNoteContent(
            "hello&nbsp;world",
            "text",
            "text/html"
        );
        expect(result).toContain("hello world");
    });

    it("extracts text from mindmap JSON", () => {
        const mindmap = JSON.stringify({
            nodedata: {
                id: "1",
                topic: "Root Topic",
                children: [
                    { id: "2", topic: "Child One", children: [] },
                    { id: "3", topic: "Child Two", children: [] }
                ]
            }
        });
        const result = preprocessNoteContent(mindmap, "mindMap", "application/json");
        expect(result).toContain("root topic");
        expect(result).toContain("child one");
        expect(result).toContain("child two");
    });

    it("extracts text elements from canvas JSON", () => {
        const canvas = JSON.stringify({
            elements: [
                { type: "text", text: "Canvas Text", id: "1" },
                { type: "rectangle", id: "2" },
                { type: "text", text: "Another Text", id: "3" }
            ]
        });
        const result = preprocessNoteContent(canvas, "canvas", "application/json");
        expect(result).toContain("canvas text");
        expect(result).toContain("another text");
    });

    it("handles canvas with no text elements", () => {
        const canvas = JSON.stringify({
            elements: [
                { type: "rectangle", id: "1" }
            ]
        });
        const result = preprocessNoteContent(canvas, "canvas", "application/json");
        expect(result).toBe("");
    });

    it("handles canvas with no elements array", () => {
        const canvas = JSON.stringify({ something: "else" });
        const result = preprocessNoteContent(canvas, "canvas", "application/json");
        expect(result).toBe("");
    });

    it("handles malformed canvas JSON without crashing", () => {
        const result = preprocessNoteContent("not valid json {{{", "canvas", "application/json");
        expect(result).toBe("");
    });

    it("normalizes code content (lowercase + diacritics removal)", () => {
        const result = preprocessNoteContent(
            "function Résumé() { return true; }",
            "code",
            "text/javascript"
        );
        expect(result).toContain("resume");
        expect(result).toContain("function");
    });

    it("handles empty content", () => {
        const result = preprocessNoteContent("", "text", "text/html");
        expect(result).toBe("");
    });

    it("handles Buffer input", () => {
        const buf = Buffer.from("Hello World");
        const result = preprocessNoteContent(buf, "code", "text/plain");
        expect(result).toContain("hello world");
    });
});
