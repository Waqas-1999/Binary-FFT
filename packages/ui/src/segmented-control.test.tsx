import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { SegmentedControl } from "./segmented-control.tsx";

const options = [
  { value: "1m", label: "1m", ariaLabel: "1 minute" },
  { value: "5m", label: "5m", ariaLabel: "5 minutes" },
  { value: "1h", label: "1h", ariaLabel: "1 hour", disabled: true },
] as const;

function Harness({ onChange = () => {} }: { onChange?: (value: string) => void }) {
  const [value, setValue] = useState<(typeof options)[number]["value"]>("1m");
  return (
    <SegmentedControl
      label="Interval"
      options={options}
      value={value}
      onValueChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

describe("SegmentedControl", () => {
  it("is a labelled radio group with accessible option names", () => {
    render(<Harness />);
    expect(screen.getByRole("group", { name: "Interval" })).toBeTruthy();
    expect((screen.getByRole("radio", { name: "1 minute" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("radio", { name: "1 hour" }) as HTMLInputElement).disabled).toBe(true);
  });

  it("selects by click and by arrow keys", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);

    await user.click(screen.getByText("5m"));
    expect(onChange).toHaveBeenLastCalledWith("5m");
    expect((screen.getByRole("radio", { name: "5 minutes" }) as HTMLInputElement).checked).toBe(true);

    await user.keyboard("{ArrowLeft}");
    expect(onChange).toHaveBeenLastCalledWith("1m");
  });
});
