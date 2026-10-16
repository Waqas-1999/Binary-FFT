/**
 * Chart drawings in market coordinates: anchors are (time, price), never pixels, so drawings stay put
 * through zoom, pan, resize, theme changes and reloads.
 */

export type DrawingTool = "trend-line" | "horizontal-line" | "vertical-line" | "ray" | "rectangle";

export interface DrawingAnchor {
  /** Unix epoch milliseconds. May fall between or beyond candles. */
  time: number;
  price: number;
}

export interface Drawing {
  id: string;
  tool: DrawingTool;
  /** One anchor for horizontal/vertical lines (only its price/time is used), two for the rest. */
  anchors: DrawingAnchor[];
}

export const drawingTools: ReadonlyArray<{ id: DrawingTool; label: string; anchors: 1 | 2; hint: string }> = [
  { id: "trend-line", label: "Trend line", anchors: 2, hint: "Tap the start, then the end" },
  { id: "ray", label: "Ray", anchors: 2, hint: "Tap the start, then a point it passes through" },
  { id: "horizontal-line", label: "Horizontal line", anchors: 1, hint: "Tap a price" },
  { id: "vertical-line", label: "Vertical line", anchors: 1, hint: "Tap a time" },
  { id: "rectangle", label: "Rectangle", anchors: 2, hint: "Tap one corner, then the opposite corner" },
];

export function anchorCount(tool: DrawingTool): 1 | 2 {
  return drawingTools.find((entry) => entry.id === tool)?.anchors ?? 2;
}

export const maxDrawingsPerChart = 100;
export const maxDrawingHistory = 50;

/**
 * Drawings with bounded undo/redo. Each change is one step; a new change discards the redo stack, and
 * only the last `maxDrawingHistory` steps are kept. Immutable snapshots, so readers can't corrupt it.
 */
export class DrawingHistory {
  private past: Drawing[][] = [];
  private future: Drawing[][] = [];
  private current: readonly Drawing[];

  constructor(initial: readonly Drawing[] = [], private readonly limit = maxDrawingHistory) {
    this.current = initial;
  }

  get drawings(): readonly Drawing[] {
    return this.current;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  add(drawing: Drawing): boolean {
    if (this.current.length >= maxDrawingsPerChart) return false;
    this.commit([...this.current, drawing]);
    return true;
  }

  /** Replaces a drawing's anchors (a move or an edit). No-op for unknown ids or unchanged anchors. */
  update(id: string, anchors: DrawingAnchor[]): void {
    const existing = this.current.find((drawing) => drawing.id === id);
    if (!existing || JSON.stringify(existing.anchors) === JSON.stringify(anchors)) return;
    this.commit(this.current.map((drawing) => (drawing.id === id ? { ...drawing, anchors } : drawing)));
  }

  remove(id: string): void {
    if (!this.current.some((drawing) => drawing.id === id)) return;
    this.commit(this.current.filter((drawing) => drawing.id !== id));
  }

  /** Removes everything as one undoable step. */
  clear(): void {
    if (this.current.length === 0) return;
    this.commit([]);
  }

  undo(): void {
    const previous = this.past.pop();
    if (!previous) return;
    this.future.push([...this.current]);
    this.current = previous;
  }

  redo(): void {
    const next = this.future.pop();
    if (!next) return;
    this.past.push([...this.current]);
    this.current = next;
  }

  private commit(next: Drawing[]) {
    this.past.push([...this.current]);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
    this.current = next;
  }
}

// ---------------------------------------------------------------------------------------------
// Screen geometry for hit testing (pixels, computed by the chart from the anchors).
// ---------------------------------------------------------------------------------------------

export interface Point {
  x: number;
  y: number;
}

export function distanceToSegment(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

/** Far end of a ray from `a` through `b`, extended to `reach` pixels (past any chart edge). */
export function extendRay(a: Point, b: Point, reach = 100_000): Point {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  if (length === 0) return b;
  return { x: a.x + ((b.x - a.x) / length) * reach, y: a.y + ((b.y - a.y) / length) * reach };
}

/** Distance from `point` to the visible stroke of a drawing whose anchors are already in pixels. */
export function distanceToDrawing(tool: DrawingTool, anchors: Point[], point: Point): number {
  const [a, b] = anchors as [Point, Point | undefined];
  switch (tool) {
    case "horizontal-line":
      return Math.abs(point.y - a.y);
    case "vertical-line":
      return Math.abs(point.x - a.x);
    case "trend-line":
      return b ? distanceToSegment(point, a, b) : Infinity;
    case "ray":
      return b ? distanceToSegment(point, a, extendRay(a, b)) : Infinity;
    case "rectangle": {
      if (!b) return Infinity;
      const corners = [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }];
      return Math.min(...corners.map((corner, index) => distanceToSegment(point, corner, corners[(index + 1) % 4]!)));
    }
  }
}
