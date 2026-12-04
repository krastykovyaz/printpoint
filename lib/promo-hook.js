// ==================================================================================================
// HOOK: where the promo redemption record is sent to Grandlivre.
//
// Grandlivre is adding a promo endpoint for this. When its URL and format are known, fill in THIS ONE
// FUNCTION and nothing else needs to change: the server calls it once for every redemption, after the order
// is saved, and never lets it break the order (errors are caught and logged by the caller).
//
// `record` is: { code, redeemedAt ("YYYY-MM-DD HH:MM:SS" UTC), orderCode, listPriceCents, discountCents, person }
// Amounts are in cents. Keep the key on the server only; never log it or put it in the browser or the repo.
//
// Return { sent: true } when the record was accepted, or { sent: false, reason } when it was not.
// ==================================================================================================
export async function sendPromoRedemptionRecord(_record) {
  return { sent: false, reason: "not configured yet" };
}
