"use client";

import {
  cannotAddIndicator,
  findIndicator,
  indicatorCategories,
  indicatorLabel,
  searchIndicators,
  validateIndicatorParams,
  type IndicatorDefinition,
  type IndicatorInstance,
  type IndicatorParams,
} from "@repo/trading";
import { BottomSheet, Button, EmptyState, IconButton, NumberInput, SearchInput } from "@repo/ui";
import { ArrowLeft, Eye, EyeOff, Plus, RotateCcw, SearchX, SlidersHorizontal, Trash2 } from "lucide-react";
import { useState } from "react";
import type { ChartLayout } from "./use-chart-layout";

/** Indicator library: what's on the chart (show/hide, edit, remove) and what can be added, searchable. */
export function IndicatorsSheet({ open, onClose, layout }: { open: boolean; onClose: () => void; layout: ChartLayout }) {
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = layout.indicators.find((instance) => instance.id === editingId);

  const close = () => {
    setQuery("");
    setEditingId(null);
    onClose();
  };

  if (editing) {
    return (
      <BottomSheet open={open} onClose={close} title={`Edit ${indicatorLabel(editing)}`}>
        <IndicatorSettings
          key={editing.id}
          instance={editing}
          onBack={() => setEditingId(null)}
          onSave={(params) => {
            layout.updateIndicator(editing.id, params);
            setEditingId(null);
          }}
        />
      </BottomSheet>
    );
  }

  const results = searchIndicators(query);
  return (
    <BottomSheet open={open} onClose={close} title="Indicators" description="Indicators only help you read the chart. They don't affect trades.">
      <div className="flex flex-col gap-5">
        {layout.indicators.length > 0 && (
          <section aria-labelledby="indicators-on-chart" className="flex flex-col gap-1">
            <h3 id="indicators-on-chart" className="text-body-small font-medium text-text-secondary">
              On this chart
            </h3>
            <ul className="-mx-2 flex flex-col">
              {layout.indicators.map((instance) => {
                const label = indicatorLabel(instance);
                return (
                  <li key={instance.id} className="flex min-h-12 items-center gap-1 rounded-md px-2">
                    <span className={instance.visible ? "flex-1 font-medium" : "flex-1 font-medium text-text-muted"}>
                      {label}
                      {!instance.visible && <span className="text-caption font-normal"> · hidden</span>}
                    </span>
                    <IconButton
                      label={instance.visible ? `Hide ${label}` : `Show ${label}`}
                      icon={instance.visible ? <Eye /> : <EyeOff />}
                      aria-pressed={!instance.visible}
                      onClick={() => layout.toggleIndicator(instance.id)}
                    />
                    {(findIndicator(instance.indicatorId)?.params.length ?? 0) > 0 && (
                      <IconButton label={`Edit ${label}`} icon={<SlidersHorizontal />} onClick={() => setEditingId(instance.id)} />
                    )}
                    <IconButton label={`Remove ${label}`} icon={<Trash2 />} onClick={() => layout.removeIndicator(instance.id)} />
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <SearchInput label="Search indicators" hideLabel placeholder="Search, e.g. RSI" value={query} onValueChange={setQuery} />
        {results.length === 0 ? (
          <EmptyState icon={<SearchX />} title="No indicators found" description="Try another name, like EMA or MACD." className="py-6" />
        ) : (
          indicatorCategories.map((category) => {
            const items = results.filter((definition) => definition.category === category.id);
            if (items.length === 0) return null;
            return (
              <section key={category.id} aria-labelledby={`indicator-category-${category.id}`} className="flex flex-col gap-1">
                <h3 id={`indicator-category-${category.id}`} className="text-body-small font-medium text-text-secondary">
                  {category.label}
                </h3>
                <ul className="-mx-2 flex flex-col">
                  {items.map((definition) => (
                    <AddRow key={definition.id} definition={definition} reason={cannotAddIndicator(layout.indicators, definition)} onAdd={() => layout.addIndicator(definition)} />
                  ))}
                </ul>
              </section>
            );
          })
        )}
      </div>
    </BottomSheet>
  );
}

function AddRow({ definition, reason, onAdd }: { definition: IndicatorDefinition; reason: string | null; onAdd: () => void }) {
  return (
    <li className="flex min-h-14 items-center gap-3 rounded-md px-2">
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="font-medium">
          {definition.name} <span className="text-text-secondary">({definition.shortName})</span>
        </span>
        <span className="text-caption text-text-secondary">{reason ?? definition.description}</span>
      </span>
      <Button variant="secondary" icon={<Plus />} onClick={onAdd} disabled={reason !== null} aria-label={`Add ${definition.name}`}>
        Add
      </Button>
    </li>
  );
}

function IndicatorSettings({
  instance,
  onBack,
  onSave,
}: {
  instance: IndicatorInstance;
  onBack: () => void;
  onSave: (params: IndicatorParams) => void;
}) {
  const definition = findIndicator(instance.indicatorId)!;
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(definition.params.map((spec) => [spec.key, String(instance.params[spec.key] ?? definition.defaults[spec.key])])),
  );
  const [submitted, setSubmitted] = useState(false);
  const params: IndicatorParams = Object.fromEntries(
    definition.params.map((spec) => [spec.key, values[spec.key]?.trim() ? Number(values[spec.key]) : Number.NaN]),
  );
  const errors = validateIndicatorParams(definition, params);
  const valid = Object.keys(errors).length === 0;

  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        setSubmitted(true);
        if (valid) onSave(params);
      }}
    >
      {definition.params.map((spec) => (
        <NumberInput
          key={spec.key}
          label={spec.label}
          value={values[spec.key] ?? ""}
          onValueChange={(value) => setValues((current) => ({ ...current, [spec.key]: value }))}
          min={spec.min}
          max={spec.max}
          step={spec.step}
          stepper
          inputMode={spec.integer ? "numeric" : "decimal"}
          hint={`${spec.min} to ${spec.max}. Default ${definition.defaults[spec.key]}.`}
          error={submitted || values[spec.key] !== String(instance.params[spec.key]) ? errors[spec.key] : undefined}
        />
      ))}
      {errors._ && (
        <p role="alert" className="text-caption font-medium text-danger-text">
          {errors._}
        </p>
      )}
      <div className="flex flex-wrap gap-2 pt-2">
        <Button type="submit" disabled={!valid}>
          Save
        </Button>
        <Button
          variant="secondary"
          icon={<RotateCcw />}
          onClick={() => setValues(Object.fromEntries(definition.params.map((spec) => [spec.key, String(definition.defaults[spec.key])])))}
        >
          Restore defaults
        </Button>
        <Button variant="ghost" icon={<ArrowLeft />} onClick={onBack}>
          Back
        </Button>
      </div>
    </form>
  );
}
