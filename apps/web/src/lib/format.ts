// "2026-07-21" is a calendar date, not an instant. `new Date("2026-07-21")` reads it as
// midnight UTC, which is still July 20 anywhere west of UTC, so date-only values are
// built as local dates instead.
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

export const parseDate = (value: string) => {
  const m = DATE_ONLY.exec(value);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(value);
};

/** The calendar day where the user is. `toISOString()` gives the UTC day, which is already tomorrow on a US evening. */
export const localDay = (value = new Date()) =>
  `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;

/** Whole days from today to a calendar date. */
export const daysUntil = (day: string) =>
  Math.round((parseDate(day).getTime() - parseDate(localDay()).getTime()) / 86400000);

export const formatDate = (value?: string) =>
  value
    ? new Intl.DateTimeFormat("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
      }).format(parseDate(value))
    : "";

export const formatTime = (value?: string) => {
  if (!value) return "";
  if (value.includes("T")) {
    return new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(value));
  }

  const [hour, minute] = value.split(":").map(Number);
  const date = new Date();
  date.setHours(hour, minute, 0, 0);
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
};

export const relativeTime = (value?: string) => {
  if (!value) return "";
  const now = Date.now();
  const then = new Date(value).getTime();
  const hours = Math.round((now - then) / 3600000);
  if (hours < 1) return "just now";
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
};

export const calcAge = (dob?: string) => {
  if (!dob) return 0;
  const birth = parseDate(dob);
  const today = new Date();
  let age = today.getFullYear() - birth.getFullYear();
  const monthDiff = today.getMonth() - birth.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birth.getDate())) {
    age -= 1;
  }
  return age;
};

export const sentenceCase = (value: string) => value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " ");
