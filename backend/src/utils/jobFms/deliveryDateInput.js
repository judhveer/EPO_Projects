import { DateTime } from "luxon";

// Parses what the job form sends ("YYYY-MM-DDTHH:mm" = IST wall time, no offset),
// plus ISO strings with an offset/Z, epoch ms and Date objects. Returns a Date or null.
export const parseDeliveryInput = (value) => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  let dt;
  if (typeof value === "number") dt = DateTime.fromMillis(value);
  else if (typeof value === "string")
    dt = DateTime.fromISO(value.trim(), { zone: "Asia/Kolkata" });
  else return null;
  return dt.isValid ? dt.toJSDate() : null;
};