"use client";

import { drawingTools, type DrawingTool } from "@repo/trading";
import { BottomSheet, Button, Dialog } from "@repo/ui";
import { cx } from "@repo/utils";
import { Minus, MoveUpRight, PenLine, Redo2, RectangleHorizontal, Slash, Trash2, Undo2, X, type LucideIcon } from "lucide-react";
import { useState } from "react";
import type { ChartLayout } from "./use-chart-layout";

const toolIcons: Record<DrawingTool, LucideIcon> = {
  "trend-line": Slash,
  ray: MoveUpRight,
  "horizontal-line": Minus,
  "vertical-line": Minus,
  rectangle: RectangleHorizontal,
};

/** Picks a drawing tool; also holds undo, redo and "clear all". */
export function DrawingToolsSheet({
  open,
  onClose,
  layout,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  layout: ChartLayout;
  onPick: (tool: DrawingTool) => void;
}) {
  const [confirming, setConfirming] = useState(false);

  return (
    <>
      <BottomSheet open={open && !confirming} onClose={onClose} title="Drawing tools" description="Drawings are saved on this device for this market and interval.">
        <div className="flex flex-col gap-5">
          <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {drawingTools.map((tool) => {
              const Icon = toolIcons[tool.id];
              return (
                <li key={tool.id}>
                  <button
                    type="button"
                    onClick={() => {
                      onPick(tool.id);
                      onClose();
                    }}
                    className="transition-control pressable focus-ring flex min-h-14 w-full items-center gap-3 rounded-md border border-border bg-surface px-3 text-left text-body-small font-medium hover:bg-surface-muted"
                  >
                    <Icon aria-hidden="true" className={cx("size-5 shrink-0 text-brand", tool.id === "vertical-line" && "rotate-90")} />
                    {tool.label}
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" icon={<Undo2 />} onClick={layout.undo} disabled={!layout.canUndo}>
              Undo
            </Button>
            <Button variant="secondary" icon={<Redo2 />} onClick={layout.redo} disabled={!layout.canRedo}>
              Redo
            </Button>
            <Button variant="ghost" icon={<Trash2 />} onClick={() => setConfirming(true)} disabled={layout.drawings.length === 0}>
              Clear all drawings
            </Button>
          </div>
        </div>
      </BottomSheet>
      <Dialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title="Clear all drawings?"
        description={`This removes ${layout.drawings.length} drawing${layout.drawings.length === 1 ? "" : "s"} from this chart. You can undo it.`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                layout.clearDrawings();
                setConfirming(false);
              }}
            >
              Clear drawings
            </Button>
          </>
        }
      />
    </>
  );
}

/**
 * Contextual bar above the chart while drawing or when a drawing is selected. Every action here is also
 * on the keyboard (Escape, Delete, Ctrl+Z, Ctrl+Shift+Z) when the chart has focus.
 */
export function DrawingBar({
  tool,
  layout,
  onExit,
}: {
  tool: DrawingTool | null;
  layout: ChartLayout;
  onExit: () => void;
}) {
  if (!tool && !layout.selectedId) return null;
  const active = drawingTools.find((entry) => entry.id === tool);
  return (
    <div role="toolbar" aria-label="Drawing" className="flex min-h-12 flex-wrap items-center gap-1 border-b border-border bg-brand-soft px-2 py-1">
      <p className="flex min-w-0 flex-1 items-center gap-2 px-1 text-caption font-medium text-brand-soft-text" aria-live="polite">
        <PenLine aria-hidden="true" className="size-4 shrink-0" />
        {active ? `${active.label}: ${active.hint}` : "Drawing selected. Drag it or its handles to move it."}
      </p>
      {!tool && (
        <>
          <Button variant="ghost" icon={<Undo2 />} onClick={layout.undo} disabled={!layout.canUndo} className="px-3">
            <span className="sr-only sm:not-sr-only">Undo</span>
          </Button>
          <Button variant="ghost" icon={<Redo2 />} onClick={layout.redo} disabled={!layout.canRedo} className="px-3">
            <span className="sr-only sm:not-sr-only">Redo</span>
          </Button>
          <Button variant="ghost" icon={<Trash2 />} onClick={layout.deleteSelected} className="px-3">
            Delete
          </Button>
        </>
      )}
      <Button variant="ghost" icon={<X />} onClick={onExit} className="px-3">
        {tool ? "Cancel" : "Done"}
      </Button>
    </div>
  );
}
