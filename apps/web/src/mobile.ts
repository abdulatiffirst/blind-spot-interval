import { useEffect, useState } from "react";
import type { Review } from "./types";

export function dueReviews(reviews: Review[], now: number) {
  return reviews.filter(
    (review) => review.scheduled_at && Date.parse(review.scheduled_at) <= now,
  );
}

export function useReviewClock(
  reviews: Review[] | undefined,
  refresh: () => void,
  midnight: number,
) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const wake = () => {
      if (document.visibilityState === "visible") setNow(Date.now());
    };
    let next = Infinity;
    for (const review of reviews ?? []) {
      const at = Date.parse(review.scheduled_at ?? "");
      if (at > now && at < next) next = at;
    }
    const boundary = Math.min(next, midnight);
    const timer = Number.isFinite(boundary)
      ? setTimeout(
          () => {
            if (document.visibilityState !== "visible") return;
            wake();
            if (midnight <= Date.now() && navigator.onLine) refresh();
          },
          Math.max(0, boundary - Date.now()) + 25,
        )
      : undefined;
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [reviews, refresh, midnight, now]);
  return now;
}

export function iconBadge(count: number) {
  const action = count
    ? navigator.setAppBadge?.(count)
    : navigator.clearAppBadge?.();
  void action?.catch(() => {});
}

export function mobileRoute() {
  const params = new URLSearchParams(location.search);
  const section = params.get("section");
  return {
    section:
      section && ["Today", "Topics", "Calendar", "Settings"].includes(section)
        ? section
        : "Today",
    action: params.get("action"),
    topic: params.get("topic"),
    review: params.get("review"),
    schedule: params.get("schedule"),
  };
}
