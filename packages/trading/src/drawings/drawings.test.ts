import { describe, expect, it } from "vitest";
import { distanceToDrawing, DrawingHistory, maxDrawingsPerChart, type Drawing } from "./drawings.ts";

const line = (id: string, price = 100): Drawing => ({ id, tool: "horizontal-line", anchors: [{ time: 0, price }] });

describe("DrawingHistory", () => {
  it("adds, edits, removes and clears, each as one undoable step", () => {
    const history = new DrawingHistory();
    history.add(line("a"));
    history.add(line("b"));
    history.update("a", [{ time: 0, price: 120 }]);
    expect(history.drawings.map((drawing) => drawing.anchors[0]!.price)).toEqual([120, 100]);
    history.remove("b");
    expect(history.drawings.map((drawing) => drawing.id)).toEqual(["a"]);
    history.clear();
    expect(history.drawings).toEqual([]);

    history.undo();
    expect(history.drawings.map((drawing) => drawing.id)).toEqual(["a"]);
    history.undo();
    history.undo();
    expect(history.drawings.map((drawing) => drawing.anchors[0]!.price)).toEqual([100, 100]);
    history.redo();
    expect(history.drawings[0]!.anchors[0]!.price).toBe(120);
  });

  it("drops the redo stack after a new change", () => {
    const history = new DrawingHistory();
    history.add(line("a"));
    history.undo();
    expect(history.canRedo).toBe(true);
    history.add(line("b"));
    expect(history.canRedo).toBe(false);
    history.redo();
    expect(history.drawings.map((drawing) => drawing.id)).toEqual(["b"]);
  });

  it("keeps a bounded history", () => {
    const history = new DrawingHistory([], 3);
    for (const id of ["a", "b", "c", "d", "e"]) history.add(line(id));
    let undos = 0;
    while (history.canUndo) {
      history.undo();
      undos++;
    }
    expect(undos).toBe(3);
    expect(history.drawings.map((drawing) => drawing.id)).toEqual(["a", "b"]);
  });

  it("ignores no-op changes and caps the number of drawings", () => {
    const history = new DrawingHistory([line("a")]);
    history.update("a", [{ time: 0, price: 100 }]);
    history.update("missing", [{ time: 0, price: 1 }]);
    history.remove("missing");
    expect(history.canUndo).toBe(false);
    history.clear();
    history.clear();
    history.undo();
    expect(history.canUndo).toBe(false);

    const full = new DrawingHistory(Array.from({ length: maxDrawingsPerChart }, (_, index) => line(String(index))));
    expect(full.add(line("x"))).toBe(false);
  });

  it("starts from restored drawings without making them undoable", () => {
    const history = new DrawingHistory([line("saved")]);
    expect(history.drawings).toHaveLength(1);
    expect(history.canUndo).toBe(false);
  });
});

describe("distanceToDrawing", () => {
  const a = { x: 0, y: 0 };
  const b = { x: 100, y: 0 };

  it("measures to each drawing's visible stroke", () => {
    expect(distanceToDrawing("horizontal-line", [a], { x: 500, y: 4 })).toBe(4);
    expect(distanceToDrawing("vertical-line", [a], { x: 3, y: 500 })).toBe(3);
    expect(distanceToDrawing("trend-line", [a, b], { x: 50, y: 5 })).toBe(5);
    // A trend line ends at its anchors; a ray continues.
    expect(distanceToDrawing("trend-line", [a, b], { x: 300, y: 0 })).toBe(200);
    expect(distanceToDrawing("ray", [a, b], { x: 300, y: 0 })).toBe(0);
    expect(distanceToDrawing("ray", [a, b], { x: -50, y: 0 })).toBe(50);
    // Rectangles are hit on their edges, not inside.
    expect(distanceToDrawing("rectangle", [a, { x: 100, y: 100 }], { x: 50, y: 2 })).toBe(2);
    expect(distanceToDrawing("rectangle", [a, { x: 100, y: 100 }], { x: 50, y: 50 })).toBe(50);
  });

  it("handles degenerate drawings", () => {
    expect(distanceToDrawing("trend-line", [a, a], { x: 3, y: 4 })).toBe(5);
    expect(distanceToDrawing("trend-line", [a], { x: 3, y: 4 })).toBe(Infinity);
  });
});
