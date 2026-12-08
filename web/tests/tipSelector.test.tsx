import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TipSelector, tipForPercent } from "@/components/terminal/TipSelector";

describe("TipSelector", () => {
  it("rounds percentage tips to the nearest cent", () => {
    expect(tipForPercent(1999, 15)).toBe(300); // 299.85 → 300
    expect(tipForPercent(1000, 10)).toBe(100);
  });

  it("reports preset, custom and no-tip choices", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<TipSelector orderCents={4000} tipCents={0} onChange={onChange} />);

    await user.click(screen.getByRole("button", { name: /20%/ }));
    expect(onChange).toHaveBeenLastCalledWith(800);

    await user.click(screen.getByRole("button", { name: "Custom" }));
    await user.type(screen.getByLabelText("Custom tip amount"), "2.50");
    expect(onChange).toHaveBeenLastCalledWith(250);

    await user.click(screen.getByRole("button", { name: "None" }));
    expect(onChange).toHaveBeenLastCalledWith(0);
  });
});
