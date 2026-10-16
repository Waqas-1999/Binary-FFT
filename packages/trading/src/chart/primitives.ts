import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  ISeriesPrimitiveAxisView,
  SeriesAttachedParameter,
  Time,
} from "lightweight-charts";
import { extendRay, type Drawing, type Point } from "../drawings/drawings.ts";

type RenderTarget = Parameters<IPrimitivePaneRenderer["draw"]>[0];
type Context = CanvasRenderingContext2D;

/** Converts market coordinates to pane pixels; owned by the chart engine. */
export interface CoordinateMapper {
  timeToX(time: number): number | null;
  priceToY(price: number): number | null;
}

/** Base for the two overlays: keeps `requestUpdate` and frees it on detach (no leaks across re-attach). */
abstract class Overlay implements ISeriesPrimitive<Time> {
  private request: (() => void) | null = null;

  attached({ requestUpdate }: SeriesAttachedParameter<Time>) {
    this.request = requestUpdate;
  }

  detached() {
    this.request = null;
  }

  protected redraw() {
    this.request?.();
  }

  abstract paneViews(): readonly IPrimitivePaneView[];
}

function view(draw: (context: Context, width: number, height: number) => void, zOrder: "top" | "normal" = "top"): IPrimitivePaneView {
  return {
    zOrder: () => zOrder,
    renderer: () => ({
      draw: (target: RenderTarget) =>
        target.useMediaCoordinateSpace(({ context, mediaSize }) => draw(context, mediaSize.width, mediaSize.height)),
    }),
  };
}

export interface DrawingStyle {
  stroke: string;
  fill: string;
  handleFill: string;
}

/** Renders user drawings (and the one being drawn) from their market-coordinate anchors. */
export class DrawingsOverlay extends Overlay {
  private drawings: readonly Drawing[] = [];
  private selectedId: string | null = null;
  private draft: Drawing | null = null;
  private visible = true;

  constructor(
    private readonly mapper: CoordinateMapper,
    private style: DrawingStyle,
  ) {
    super();
  }

  set(drawings: readonly Drawing[], selectedId: string | null) {
    this.drawings = drawings;
    this.selectedId = selectedId;
    this.redraw();
  }

  /** A drawing being created or dragged: shown instead of its saved version, not saved until committed. */
  setDraft(draft: Drawing | null) {
    this.draft = draft;
    this.redraw();
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    this.redraw();
  }

  setStyle(style: DrawingStyle) {
    this.style = style;
    this.redraw();
  }

  /** Pixel positions of a drawing's anchors (null if the chart can't place them yet). */
  points(drawing: Drawing): Point[] | null {
    const points: Point[] = [];
    for (const anchor of drawing.anchors) {
      const x = this.mapper.timeToX(anchor.time);
      const y = this.mapper.priceToY(anchor.price);
      if (x === null || y === null) return null;
      points.push({ x, y });
    }
    return points;
  }

  paneViews() {
    return [
      view((context, width, height) => {
        if (!this.visible) return;
        const draft = this.draft;
        for (const drawing of this.drawings) {
          if (drawing.id === draft?.id) continue;
          this.paint(context, drawing, width, height, drawing.id === this.selectedId, false);
        }
        if (draft) this.paint(context, draft, width, height, true, !this.drawings.some((drawing) => drawing.id === draft.id));
      }),
    ];
  }

  private paint(context: Context, drawing: Drawing, width: number, height: number, selected: boolean, creating: boolean) {
    const points = this.points(drawing);
    if (!points) return;
    const [a, b] = points as [Point, Point | undefined];
    context.save();
    context.strokeStyle = this.style.stroke;
    context.lineWidth = selected ? 2 : 1.5;
    context.setLineDash(creating ? [6, 4] : []);
    context.beginPath();
    switch (drawing.tool) {
      case "horizontal-line":
        context.moveTo(0, a.y);
        context.lineTo(width, a.y);
        break;
      case "vertical-line":
        context.moveTo(a.x, 0);
        context.lineTo(a.x, height);
        break;
      case "trend-line":
        if (b) {
          context.moveTo(a.x, a.y);
          context.lineTo(b.x, b.y);
        }
        break;
      case "ray":
        if (b) {
          const end = extendRay(a, b);
          context.moveTo(a.x, a.y);
          context.lineTo(end.x, end.y);
        }
        break;
      case "rectangle":
        if (b) {
          context.fillStyle = this.style.fill;
          context.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
          context.rect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
        }
        break;
    }
    context.stroke();

    if (selected) {
      context.setLineDash([]);
      context.fillStyle = this.style.handleFill;
      for (const point of points) {
        context.beginPath();
        context.arc(point.x, point.y, 5, 0, Math.PI * 2);
        context.fill();
        context.stroke();
      }
    }
    context.restore();
  }
}

export interface ExpiryStyle {
  line: string;
  labelText: string;
  labelBackground: string;
}

/**
 * Vertical marker at the previewed trade expiry, with its time on the time axis. Independent of the
 * candle interval: it can sit inside the forming candle or several candles into the future. When the
 * time is right of the visible area, a tag at the right edge points to it instead.
 */
export class ExpiryOverlay extends Overlay {
  private expiry: number | null = null;

  constructor(
    private readonly mapper: CoordinateMapper,
    private style: ExpiryStyle,
    private readonly formatTime: (time: number) => string,
  ) {
    super();
  }

  set(expiry: number | null) {
    if (expiry === this.expiry) return;
    this.expiry = expiry;
    this.redraw();
  }

  setStyle(style: ExpiryStyle) {
    this.style = style;
    this.redraw();
  }

  private x(): number | null {
    return this.expiry === null ? null : this.mapper.timeToX(this.expiry);
  }

  paneViews() {
    return [
      view((context, width, height) => {
        const x = this.x();
        if (x === null || this.expiry === null || x < 0) return;
        context.save();
        context.font = "600 11px system-ui, sans-serif";
        const label = x > width ? `Expiry preview ${this.formatTime(this.expiry)} →` : "Expiry preview";
        const labelWidth = context.measureText(label).width + 12;
        if (x <= width) {
          context.strokeStyle = this.style.line;
          context.lineWidth = 1.5;
          context.setLineDash([4, 4]);
          context.beginPath();
          context.moveTo(Math.round(x) + 0.5, 0);
          context.lineTo(Math.round(x) + 0.5, height);
          context.stroke();
        }
        const left = Math.max(0, Math.min(x > width ? width - labelWidth : x - labelWidth / 2, width - labelWidth));
        context.fillStyle = this.style.labelBackground;
        context.fillRect(left, height - 26, labelWidth, 18);
        context.fillStyle = this.style.labelText;
        context.fillText(label, left + 6, height - 13);
        context.restore();
      }),
    ];
  }

  timeAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    const x = this.x();
    const expiry = this.expiry;
    return [
      {
        coordinate: () => x ?? -1,
        text: () => (expiry === null ? "" : this.formatTime(expiry)),
        textColor: () => this.style.labelText,
        backColor: () => this.style.labelBackground,
        visible: () => x !== null && x >= 0,
      },
    ];
  }
}
