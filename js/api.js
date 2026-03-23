/**
 * Nest Egg — shared frontend utilities
 * Loaded by every page. Provides apiFetch, formatCents, formatDate.
 */

/** Fetch wrapper: handles 401 → redirect to login, returns Response or null. */
async function apiFetch(path, options = {}) {
  const { body, ...rest } = options;
  const res = await fetch(path, {
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.headers ?? {}),
    },
    credentials: "same-origin",
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...rest,
  });
  if (res.status === 401) {
    window.location.href = "/login.html";
    return null;
  }
  return res;
}

/** Format signed cents to a currency string. Credits positive, debits negative. */
function formatCents(cents, currency = "USD") {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
  }).format(cents / 100);
}

/** Format absolute cents as a positive currency string (no sign). */
function formatCentsAbs(cents, currency = "USD") {
  return formatCents(Math.abs(cents), currency);
}

/** Format a unix timestamp (seconds) to a short relative or absolute date. */
function formatDate(ts) {
  const d = new Date(ts * 1000);
  const now = new Date();
  const diffDays = Math.floor((now.setHours(0,0,0,0) - new Date(ts * 1000).setHours(0,0,0,0)) / 86400000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  if (diffDays < 7) return `${diffDays} days ago`;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** Show a transient toast message at the bottom of the screen. */
function showToast(message, type = "info") {
  const el = document.createElement("div");
  el.className = [
    "fixed bottom-40 left-1/2 -translate-x-1/2 z-[9999]",
    "px-5 py-3 rounded-2xl text-sm font-bold shadow-xl",
    type === "error" ? "bg-red-600 text-white" : "bg-[#4b0082] text-white",
  ].join(" ");
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

/** Escape HTML special characters to prevent XSS when injecting user content. */
function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
