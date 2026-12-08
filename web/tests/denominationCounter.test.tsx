import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DenominationCounter } from "@/components/terminal/DenominationCounter";
import * as client from "@/api-client/client";

const USD = {
  currency: "USD",
  denominations: [
    { valueCents: 2000, kind: "note", label: "$20" },
    { valueCents: 500, kind: "note", label: "$5" },
    { valueCents: 25, kind: "coin", label: "25¢" },
  ],
};

afterEach(() => vi.restoreAllMocks());

describe("DenominationCounter", () => {
  it("renders the currency's notes and coins and reports the running total + breakdown", async () => {
    vi.spyOn(client, "apiGet").mockResolvedValue(USD as never);
    const onChange = vi.fn();
    render(<DenominationCounter onChange={onChange} />);

    const twenties = await screen.findByLabelText("Number of $20 notes");
    await userEvent.type(twenties, "3");
    await userEvent.type(screen.getByLabelText("Number of 25¢ coins"), "4");

    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(6100, [
      { valueCents: 2000, count: 3 }, { valueCents: 500, count: 0 }, { valueCents: 25, count: 4 },
    ]));
    expect(screen.getByText("Counted cash").parentElement?.textContent).toContain("61.00");
  });

  it("falls back to a clear message when denominations can't load", async () => {
    vi.spyOn(client, "apiGet").mockRejectedValue(new Error("offline"));
    render(<DenominationCounter onChange={vi.fn()} />);
    expect(await screen.findByText(/enter the counted total instead/)).toBeTruthy();
  });
});
