const key = "blind-spot-new-topic";
export type NewTopicDraft = {
  title: string;
  knowledge: number | null;
  importance: number | null;
  duration: number;
  selectedTags: string[];
  tagText: string;
  materials: string[];
  manual: string | null;
  submissionKey?: string;
};

export function loadTopicDraft(owner: string): NewTopicDraft | undefined {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) ?? "null");
    const draft: NewTopicDraft | undefined =
      stored?.owner === owner ? stored.value : undefined;
    if (
      draft &&
      typeof draft.title === "string" &&
      typeof draft.tagText === "string" &&
      Number.isFinite(draft.duration) &&
      Array.isArray(draft.selectedTags) &&
      draft.selectedTags.every((tag) => typeof tag === "string") &&
      Array.isArray(draft.materials) &&
      draft.materials.every((material) => typeof material === "string")
    )
      return draft;
  } catch {
    return undefined;
  }
}

export function storeTopicDraft(owner: string, value: NewTopicDraft) {
  try {
    sessionStorage.setItem(key, JSON.stringify({ owner, value }));
  } catch {
    // The open editor still holds the draft when tab storage is unavailable.
  }
}

export function clearTopicDraft() {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Tab storage can be unavailable in restricted browsing contexts.
  }
}

export function discardForeignDraft(owner: string) {
  if (!loadTopicDraft(owner)) clearTopicDraft();
}
