/**
 * Normalises a 10-digit Indian mobile number (same rules as the backend's
 * utils/jobFms/indianMobile.js — keep both in sync).
 * Accepts spaces, dashes, brackets and dots, and a leading "+91", "91" or "0".
 * Returns the 10 digits (starting with 6, 7, 8 or 9), or null when invalid.
 */
export function normalizeIndianMobile(input) {
  if (typeof input !== "string" && typeof input !== "number") return null;
  const s = String(input).trim();
  if (!/^\+?[\d\s\-().]+$/.test(s)) return null;
  const hadPlus = s.startsWith("+");
  let digits = s.replace(/\D/g, "");

  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (!hadPlus && digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  else if (hadPlus) return null; // "+" is only valid as "+91"

  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}