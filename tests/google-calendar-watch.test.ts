import { describe, expect, it } from "vitest";
import { eventDescription, isNewerChannelMessage } from "../apps/api/src/google.ts";

describe("Google Calendar watch message sequencing", () => {
  it("links a Calendar event to its topic, not its review-schedule row", () => {
    const description = eventDescription(
      {
        id: "schedule-row-id",
        topic_id: "topic-id",
        title: "Business strategy",
        importance: 4,
      },
      [{ text: "https://example.com/resource" }],
      ["business"],
    );
    expect(description).toContain("review=topic-id");
    expect(description).not.toContain("review=schedule-row-id");
  });

  it("accepts the first positive message number", () => {
    expect(isNewerChannelMessage(null, "1")).toBe(true);
  });

  it("rejects duplicate and out-of-order notifications", () => {
    expect(isNewerChannelMessage("8", "8")).toBe(false);
    expect(isNewerChannelMessage("9", "8")).toBe(false);
  });

  it("accepts a strictly newer message number", () => {
    expect(isNewerChannelMessage("8", "9")).toBe(true);
  });

  it("compares large message numbers without JavaScript precision loss", () => {
    expect(
      isNewerChannelMessage("9007199254740992", "9007199254740993"),
    ).toBe(true);
  });

  it("rejects malformed sequence values", () => {
    expect(isNewerChannelMessage(null, "not-a-number")).toBe(false);
    expect(isNewerChannelMessage("bad", "2")).toBe(false);
  });
});
