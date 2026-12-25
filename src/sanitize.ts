export const ACTIVITY_TYPES = ["ride", "run", "walk", "hike"] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

export const escapeHTML = (value: unknown) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

export const jsonForScript = (value: unknown) =>
  JSON.stringify(value ?? null).replace(/</g, "\\u003c");

export const sanitizeActivityType = (value: unknown): ActivityType => {
  const type = String(value || "ride")
    .trim()
    .toLowerCase();
  return (ACTIVITY_TYPES as readonly string[]).includes(type)
    ? (type as ActivityType)
    : "ride";
};

export const sanitizeRoomId = (value: unknown) =>
  String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, "")
    .slice(0, 48);

export const sanitizeRideName = (value: unknown) =>
  String(value || "Aktivitas")
    .trim()
    .slice(0, 80) || "Aktivitas";

export const sanitizeChunkUuid = (value: unknown) => {
  const uuid = String(value || "").trim();
  return /^[a-zA-Z0-9_-]{8,80}$/.test(uuid) ? uuid : "";
};

export const isAllowedActivityType = (value: unknown) =>
  (ACTIVITY_TYPES as readonly string[]).includes(
    String(value || "")
      .trim()
      .toLowerCase(),
  );
