"use client";

import {
  cannotAddIndicator,
  createIndicatorInstance,
  DrawingHistory,
  findIndicator,
  type Drawing,
  type DrawingAnchor,
  type IndicatorDefinition,
  type IndicatorInstance,
  type IndicatorParams,
} from "@repo/trading";
import { useState } from "react";
import { chartLayoutKey, loadChartLayout, saveChartLayout, type LayoutStorage } from "../../lib/chart-layout-store";

interface LayoutState {
  key: string;
  assetId: string;
  timeframeId: string;
  indicators: IndicatorInstance[];
  history: DrawingHistory;
  selectedId: string | null;
  /** Bumped after history changes so React re-renders (the history object itself is mutable). */
  revision: number;
}

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function load(assetId: string, timeframeId: string, storage?: LayoutStorage): LayoutState {
  const saved = storage ? loadChartLayout(assetId, timeframeId, storage) : loadChartLayout(assetId, timeframeId);
  // Indicators that no longer exist are dropped instead of breaking the chart.
  const indicators = saved.indicators.filter((instance) => findIndicator(instance.indicatorId));
  return {
    key: chartLayoutKey(assetId, timeframeId),
    assetId,
    timeframeId,
    indicators,
    history: new DrawingHistory(saved.drawings),
    selectedId: null,
    revision: 0,
  };
}

/**
 * Indicators and drawings for one asset and chart interval, saved locally after each change. Switching
 * asset or interval loads that pair's own layout, so settings never leak between them.
 */
export function useChartLayout(assetId: string, timeframeId: string, storage?: LayoutStorage) {
  const key = chartLayoutKey(assetId, timeframeId);
  const [stored, setState] = useState(() => load(assetId, timeframeId, storage));
  let state = stored;
  if (stored.key !== key) {
    // Adjusting state during render (React's documented pattern) avoids a frame with the old layout.
    state = load(assetId, timeframeId, storage);
    setState(state);
  }

  const commit = (change: Partial<LayoutState>) => {
    const next = { ...state, ...change, revision: state.revision + 1 };
    const persist = { indicators: next.indicators, drawings: [...next.history.drawings] };
    if (storage) saveChartLayout(next.assetId, next.timeframeId, persist, storage);
    else saveChartLayout(next.assetId, next.timeframeId, persist);
    setState(next);
  };

  const history = state.history;
  return {
    indicators: state.indicators,
    drawings: history.drawings as readonly Drawing[],
    selectedId: state.selectedId,
    canUndo: history.canUndo,
    canRedo: history.canRedo,

    addIndicator(definition: IndicatorDefinition): IndicatorInstance | null {
      if (cannotAddIndicator(state.indicators, definition)) return null;
      const instance = createIndicatorInstance(state.indicators, definition, newId());
      commit({ indicators: [...state.indicators, instance] });
      return instance;
    },
    updateIndicator(id: string, params: IndicatorParams) {
      commit({ indicators: state.indicators.map((instance) => (instance.id === id ? { ...instance, params } : instance)) });
    },
    toggleIndicator(id: string) {
      commit({
        indicators: state.indicators.map((instance) => (instance.id === id ? { ...instance, visible: !instance.visible } : instance)),
      });
    },
    removeIndicator(id: string) {
      commit({ indicators: state.indicators.filter((instance) => instance.id !== id) });
    },

    addDrawing(drawing: Drawing) {
      if (history.add(drawing)) commit({ selectedId: drawing.id });
    },
    changeDrawing(id: string, anchors: DrawingAnchor[]) {
      history.update(id, anchors);
      commit({});
    },
    selectDrawing(id: string | null) {
      if (id !== state.selectedId) setState({ ...state, selectedId: id });
    },
    deleteSelected() {
      if (!state.selectedId) return;
      history.remove(state.selectedId);
      commit({ selectedId: null });
    },
    clearDrawings() {
      history.clear();
      commit({ selectedId: null });
    },
    undo() {
      history.undo();
      commit({ selectedId: null });
    },
    redo() {
      history.redo();
      commit({ selectedId: null });
    },
  };
}

export type ChartLayout = ReturnType<typeof useChartLayout>;
