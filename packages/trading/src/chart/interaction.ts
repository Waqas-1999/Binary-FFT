import {
  anchorCount,
  distanceToDrawing,
  type Drawing,
  type DrawingAnchor,
  type DrawingTool,
  type Point,
} from "../drawings/drawings.ts";

/** What the interaction layer needs from the chart engine. */
export interface InteractionHost {
  container: HTMLElement;
  drawings(): readonly Drawing[];
  selectedId(): string | null;
  /** Pixel anchors of a drawing, or null if it can't be placed. */
  points(drawing: Drawing): Point[] | null;
  toAnchor(point: Point): DrawingAnchor | null;
  /** Shifts an anchor by whole/fractional candles and by price. */
  shift(anchor: DrawingAnchor, logicalDelta: number, priceDelta: number): DrawingAnchor;
  xToLogical(x: number): number | null;
  yToPrice(y: number): number | null;
  setDraft(drawing: Drawing | null): void;
  /** Turns the chart's own pan/zoom gestures off while a drawing gesture owns the pointer. */
  setChartGestures(enabled: boolean): void;
  overlaysVisible(): boolean;
}

export interface DrawingCallbacks {
  onCreate?(drawing: Drawing): void;
  onChange?(id: string, anchors: DrawingAnchor[]): void;
  onSelect?(id: string | null): void;
}

type Gesture =
  | { kind: "create"; drawing: Drawing; start: Point; placed: number }
  | { kind: "move"; drawing: Drawing; start: Point; startLogical: number; startPrice: number; moved: boolean }
  | { kind: "handle"; drawing: Drawing; index: number; moved: boolean };

const chartEvents = ["mousedown", "mousemove", "mouseup", "touchstart", "touchmove", "touchend"] as const;

/**
 * Pointer handling for drawing tools. Pointer events fire before the mouse/touch events the chart uses,
 * so while a drawing gesture is in progress those are stopped in the capture phase; otherwise the chart
 * pans and zooms as usual. Only documented chart options are changed.
 */
export class DrawingInteraction {
  private tool: DrawingTool | null = null;
  private gesture: Gesture | null = null;
  private nextId: () => string;

  constructor(
    private readonly host: InteractionHost,
    private callbacks: DrawingCallbacks,
    createId: () => string,
  ) {
    this.nextId = createId;
    const { container } = host;
    container.addEventListener("pointerdown", this.onDown, true);
    container.addEventListener("pointermove", this.onMove, true);
    container.addEventListener("pointerup", this.onUp, true);
    container.addEventListener("pointercancel", this.onCancel, true);
    for (const type of chartEvents) container.addEventListener(type, this.swallow, true);
  }

  setCallbacks(callbacks: DrawingCallbacks) {
    this.callbacks = callbacks;
  }

  /** Selects a tool (null leaves drawing mode). The next tap or drag on the chart creates a drawing. */
  setTool(tool: DrawingTool | null) {
    this.cancel();
    this.tool = tool;
    this.host.setChartGestures(tool === null);
    this.updateTouchAction();
  }

  /** Re-evaluates touch scrolling after the selection changes. */
  refresh() {
    this.updateTouchAction();
  }

  destroy() {
    const { container } = this.host;
    container.removeEventListener("pointerdown", this.onDown, true);
    container.removeEventListener("pointermove", this.onMove, true);
    container.removeEventListener("pointerup", this.onUp, true);
    container.removeEventListener("pointercancel", this.onCancel, true);
    for (const type of chartEvents) container.removeEventListener(type, this.swallow, true);
  }

  private updateTouchAction() {
    // Touch drags must reach drawings rather than scroll the page while drawing or editing.
    const owned = this.tool !== null || this.host.selectedId() !== null;
    this.host.container.style.touchAction = owned ? "none" : "";
  }

  private point(event: PointerEvent): Point {
    const rect = this.host.container.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  private hit(point: Point, event: PointerEvent) {
    if (!this.host.overlaysVisible()) return null;
    const tolerance = event.pointerType === "touch" ? 14 : 7;
    const selected = this.host.drawings().find((drawing) => drawing.id === this.host.selectedId());
    if (selected) {
      const points = this.host.points(selected) ?? [];
      const index = points.findIndex((handle) => Math.hypot(handle.x - point.x, handle.y - point.y) <= tolerance + 3);
      if (index >= 0) return { drawing: selected, handle: index };
    }
    let best: { drawing: Drawing; distance: number } | null = null;
    for (const drawing of this.host.drawings()) {
      const points = this.host.points(drawing);
      if (!points) continue;
      const distance = distanceToDrawing(drawing.tool, points, point);
      if (distance <= tolerance && (!best || distance < best.distance)) best = { drawing, distance };
    }
    return best ? { drawing: best.drawing, handle: -1 } : null;
  }

  private onDown = (event: PointerEvent) => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    const point = this.point(event);

    if (this.tool) {
      const anchor = this.host.toAnchor(point);
      if (!anchor) return;
      this.own(event);
      const gesture = this.gesture;
      if (gesture?.kind === "create") return this.finishCreate({ ...gesture.drawing, anchors: [gesture.drawing.anchors[0]!, anchor] });
      const drawing: Drawing = { id: this.nextId(), tool: this.tool, anchors: [anchor] };
      if (anchorCount(this.tool) === 1) return this.finishCreate(drawing);
      this.gesture = { kind: "create", drawing: { ...drawing, anchors: [anchor, anchor] }, start: point, placed: 1 };
      this.host.setDraft(this.gesture.drawing);
      return;
    }

    const hit = this.hit(point, event);
    if (!hit) {
      if (this.host.selectedId() !== null) this.callbacks.onSelect?.(null);
      return;
    }
    this.own(event);
    if (hit.drawing.id !== this.host.selectedId()) this.callbacks.onSelect?.(hit.drawing.id);
    if (hit.handle >= 0) {
      this.gesture = { kind: "handle", drawing: hit.drawing, index: hit.handle, moved: false };
    } else {
      const logical = this.host.xToLogical(point.x);
      const price = this.host.yToPrice(point.y);
      if (logical === null || price === null) return;
      this.gesture = { kind: "move", drawing: hit.drawing, start: point, startLogical: logical, startPrice: price, moved: false };
    }
    this.host.setChartGestures(false);
  };

  private onMove = (event: PointerEvent) => {
    const gesture = this.gesture;
    if (!gesture) return;
    const point = this.point(event);
    event.stopPropagation();

    if (gesture.kind === "create") {
      const anchor = this.host.toAnchor(point);
      if (anchor) this.host.setDraft({ ...gesture.drawing, anchors: [gesture.drawing.anchors[0]!, anchor] });
      gesture.drawing = { ...gesture.drawing, anchors: [gesture.drawing.anchors[0]!, anchor ?? gesture.drawing.anchors[1]!] };
      return;
    }
    if (gesture.kind === "handle") {
      const anchor = this.host.toAnchor(point);
      if (!anchor) return;
      const anchors = gesture.drawing.anchors.map((existing, index) => (index === gesture.index ? anchor : existing));
      gesture.moved = true;
      this.host.setDraft({ ...gesture.drawing, anchors });
      return;
    }
    const logical = this.host.xToLogical(point.x);
    const price = this.host.yToPrice(point.y);
    if (logical === null || price === null) return;
    if (!gesture.moved && Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y) < 3) return;
    gesture.moved = true;
    const anchors = gesture.drawing.anchors.map((anchor) =>
      this.host.shift(anchor, logical - gesture.startLogical, price - gesture.startPrice),
    );
    this.host.setDraft({ ...gesture.drawing, anchors });
  };

  private onUp = (event: PointerEvent) => {
    const gesture = this.gesture;
    if (!gesture) return;
    event.stopPropagation();
    const point = this.point(event);

    if (gesture.kind === "create") {
      // Press-drag-release finishes the drawing; a plain tap waits for the second tap.
      if (Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y) > 6) {
        const anchor = this.host.toAnchor(point);
        if (anchor) this.finishCreate({ ...gesture.drawing, anchors: [gesture.drawing.anchors[0]!, anchor] });
      }
      return;
    }

    const draft = gesture.moved ? this.currentDraftAnchors(gesture, point) : null;
    this.gesture = null;
    this.host.setDraft(null);
    this.host.setChartGestures(this.tool === null);
    if (draft) this.callbacks.onChange?.(gesture.drawing.id, draft);
  };

  private onCancel = () => this.cancel();

  private currentDraftAnchors(gesture: Exclude<Gesture, { kind: "create" }>, point: Point): DrawingAnchor[] | null {
    if (gesture.kind === "handle") {
      const anchor = this.host.toAnchor(point);
      return anchor ? gesture.drawing.anchors.map((existing, index) => (index === gesture.index ? anchor : existing)) : null;
    }
    const logical = this.host.xToLogical(point.x);
    const price = this.host.yToPrice(point.y);
    if (logical === null || price === null) return null;
    return gesture.drawing.anchors.map((anchor) => this.host.shift(anchor, logical - gesture.startLogical, price - gesture.startPrice));
  }

  private finishCreate(drawing: Drawing) {
    this.gesture = null;
    this.host.setDraft(null);
    this.callbacks.onCreate?.(drawing);
  }

  private cancel() {
    if (!this.gesture) return;
    this.gesture = null;
    this.host.setDraft(null);
    this.host.setChartGestures(this.tool === null);
  }

  private own(event: PointerEvent) {
    event.preventDefault();
    event.stopPropagation();
  }

  /** Keeps the chart from also panning or showing a crosshair drag while a drawing gesture is active. */
  private swallow = (event: Event) => {
    if (this.gesture || this.tool) event.stopPropagation();
  };
}
