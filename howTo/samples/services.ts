// Stand-ins for the outside world. The samples call these where your code
// would call a payment provider, a mail service or another API.

export async function chargeCard(request: {
  orderId: string;
  amountCents: number;
  /** The provider uses this to recognise a repeated request. */
  key: string;
}): Promise<{ chargeId: string }> {
  return { chargeId: `charge-${request.orderId}` };
}

export async function refundCharge(request: { chargeId: string; key: string }): Promise<void> {
  console.log(`Refunded ${request.chargeId}`);
}

export async function reserveStock(orderId: string): Promise<{ reserved: boolean }> {
  return { reserved: orderId !== "" };
}

export async function sendEmail(request: { to: string; subject: string }): Promise<void> {
  console.log(`To ${request.to}: ${request.subject}`);
}

/** A request that stops early when its signal fires. */
export async function fetchReport(url: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(url, { signal });
  return response.text();
}

/** Heavy work that doesn't pause: nothing else in the process runs while it does. */
export function resizeImages(paths: string[]): number {
  return paths.length;
}

export async function payExpense(request: { expenseId: string; key: string }): Promise<void> {
  console.log(`Paid ${request.expenseId}`);
}
