import "server-only";
import { LineCapStyle, PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { documentMoney } from "@/lib/money";

// Hand-drawn PDF, same style as mgcj-app's send-ride-receipt Edge Function
// (also pdf-lib) — kept consistent rather than introducing a second PDF
// paradigm (e.g. react-pdf) into the stack.
//
// Vellon isn't incorporated yet, so every "from" field (legal name, address,
// business/HST number, payment instructions) may be blank — this builder
// omits each blank section entirely rather than printing "undefined" or a
// placeholder on a document a real company receives.

/**
 * Rides billed to a business account (0011): payable like cash. The taxi
 * company bills the business; the driver collected nothing; Vellon's fee and
 * the whole booking fee are owed here. Both are inside amountDue, and their
 * tax is inside the one payable `tax` line.
 */
export type InvoiceAccountSection = {
  faresTotal: number;
  rideCount: number;
  fee: number;
  bookingFees: { amount: number; rideCount: number } | null;
};

/** `ratePercent` NULL prints the line without a percentage. */
export type InvoiceTaxLine = { label: string; ratePercent: number | null; amount: number };

// WHAT THIS DOCUMENT MUST CARRY once it shows tax. CRA Memorandum 8-4, the
// $500-and-over tier (thresholds $100 / $500 since 2021-04-20), which is the
// superset: supplier's name, date, total, the tax charged, the supplier's
// GST/HST registration number, the recipient's name, terms of payment, and a
// description of the service. Each has a line below; do not drop one.
export type InvoicePdfInput = {
  /** ISO 4217; every amount below is in it. */
  currency: string;
  invoiceNumber: string;
  periodLabel: string; // e.g. "June 2026"
  issueDate: string; // pre-formatted, e.g. "July 18, 2026"
  companyName: string;
  billingAddress: string | null;
  billingEmail: string | null;
  cashFaresTotal: number;
  feePercent: number;
  rideCount: number;
  /**
   * The platform FEE alone, never fee+tax — see 0008_invoice_tax.sql. Includes
   * `bookingFees`.
   */
  amountDue: number;
  /**
   * Passenger booking fees on cash rides, pre-tax, owed to Vellon (0010). Part
   * of amountDue; its tax is in `tax`. NULL = no line.
   */
  bookingFees: { amount: number; rideCount: number } | null;
  /** Rides billed to business accounts. Inside amountDue. NULL = none. */
  account: InvoiceAccountSection | null;
  /**
   * NULL = no tax line on this document, which is correct whenever Vellon is
   * not GST/HST-registered. Snapshotted on the invoice row, never read live
   * off the company, so an issued document cannot be rewritten by a later
   * rate change. Tax is EXCLUSIVE here: added to the fee, not extracted.
   */
  tax: InvoiceTaxLine | null;
  /**
   * Vellon's fee on CARD fares: collected through Stripe when each fare was
   * charged, so stated here and never payable. NULL = no card rides this
   * period. Its tax line is what lets the company claim the input tax credit
   * on fees it never received a bill for.
   */
  card: {
    faresTotal: number;
    rideCount: number;
    fee: number;
    tax: InvoiceTaxLine | null;
    /**
     * Fees Vellon returned to the company DURING this period, whichever month
     * the ride was in. The tax line here is the credit the company adjusts its
     * input tax credit by. NULL = none returned.
     */
    returned: {
      rideCount: number;
      fee: number;
      tax: InvoiceTaxLine | null;
    } | null;
    /**
     * Vellon's flat fee on charged cancellations / no-shows this period (0014),
     * collected by Stripe with each cancellation charge: stated with its tax,
     * never payable. NULL / absent = none.
     */
    cancellations?: {
      count: number;
      fee: number;
      tax: InvoiceTaxLine | null;
    } | null;
  } | null;
  /**
   * Stripe's fee on business statements charged by card this period, given
   * back to the company (0012; capped at those statements' booking fees).
   * PRE-TAX and already subtracted from amountDue; the tax in it is already
   * off `tax`. Printed before the subtotal. NULL = no line.
   */
  processingCredit?: { amount: number; count: number } | null;
  /**
   * Corrections Vellon made on the tab this period (0016), signed, PRE-TAX and
   * already inside amountDue; their tax is inside `tax`. Printed before the
   * subtotal. NULL = no line.
   */
  corrections?: { amount: number; count: number } | null;
  /** amountDue + tax. Equals amountDue when there is no tax. */
  totalDue: number;
  /** What is already paid of totalDue, and what is left. Absent = a month before the tab. */
  payments?: { rows: { label: string; amount: number }[]; left: number } | null;
  vellon: {
    legalName: string | null;
    // No business number: 8-4 asks for the GST/HST registration number, which
    // already carries the BN as its first nine digits.
    hstNumber: string | null;
    mailingAddress: string | null;
    paymentInstructions: string | null;
  };
  /**
   * Set only for an unsaved preview: the text of a banner across the top. It
   * also prints a placeholder where a missing GST/HST number would otherwise
   * leave the registration line out, since the real generator refuses that
   * case and a preview does not.
   */
  preview?: string | null;
};

export async function buildInvoicePdf(input: InvoicePdfInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  let page = doc.addPage([612, 792]); // Letter

  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const black = rgb(0.1, 0.1, 0.1);
  const gray = rgb(0.45, 0.45, 0.45);
  const lightGray = rgb(0.94, 0.94, 0.94);

  const left = 50;
  const right = 562;
  const W = right - left;

  const draw = (
    text: string,
    x: number,
    y: number,
    opts: { size?: number; font?: PDFFont; color?: ReturnType<typeof rgb>; align?: "left" | "right" } = {},
  ) => {
    const { size = 11, font = regular, color = black, align = "left" } = opts;
    const drawX = align === "right" ? x - font.widthOfTextAtSize(text, size) : x;
    page.drawText(text, { x: drawX, y, size, font, color });
  };

  const rule = (y: number, color = lightGray) => {
    page.drawLine({ start: { x: left, y }, end: { x: right, y }, thickness: 0.5, color });
  };

  const vellonName = input.vellon.legalName || "Vellon";

  let y = 742;

  if (input.preview) {
    page.drawRectangle({ x: 0, y: 768, width: 612, height: 24, color: rgb(0.75, 0.15, 0.15) });
    page.drawText(input.preview, { x: left, y: 776, size: 9, font: bold, color: rgb(1, 1, 1) });
  }

  const footer = () => {
    rule(62);
    draw(`${vellonName} — monthly platform fee statement and invoice, Vellon Dispatch`, left, 50, {
      size: 8,
      color: gray,
    });
  };
  // Starts a second page when a block of this height would reach the footer.
  const room = (height: number) => {
    if (y - height >= 72) return;
    footer();
    page = doc.addPage([612, 792]);
    y = 742;
    draw(`${input.invoiceNumber}, continued`, left, y, { size: 9, color: gray });
  };

  // ── Header ──────────────────────────────────────────────────────────
  // The Vellon mark, drawn from vellon-webpage/src/app/icon.svg (64-unit box)
  // rather than embedded as an image, so it stays sharp at any zoom.
  const mark = 26;
  const k = mark / 64;
  const markTop = y + 19;
  page.drawRectangle({ x: left, y: markTop - mark, width: mark, height: mark, color: rgb(0.059, 0.067, 0.078) });
  page.drawSvgPath("M17 18 L31 43 L45 18", {
    x: left,
    y: markTop,
    scale: k,
    borderColor: rgb(0.886, 0.902, 0.914),
    borderWidth: 5,
    borderLineCap: LineCapStyle.Projecting,
  });
  page.drawRectangle({ x: left + 46 * k, y: markTop - 46 * k, width: 6 * k, height: 6 * k, color: rgb(0.769, 0.627, 0.416) });
  draw(vellonName, left + mark + 10, y, { size: 18, font: bold });
  draw("INVOICE", right, y, { size: 20, font: bold, align: "right" });

  y -= 20;
  if (input.vellon.mailingAddress) {
    draw(input.vellon.mailingAddress, left, y, { size: 9, color: gray });
  }
  draw(input.invoiceNumber, right, y, { size: 10, color: gray, align: "right" });

  y -= 14;
  // The registration line is gated on `tax`, NOT on hstNumber alone. Printing
  // "HST Reg: 12345" beside a document with no tax line was the original §3
  // defect: it asserts a taxable supply the invoice never charged for. One
  // gate, so the two halves of that claim cannot disagree. (BN is not a tax
  // claim.) "Either section": a month of card rides only still charged tax.
  const anyTax =
    input.tax ?? input.card?.tax ?? input.card?.returned?.tax ?? input.card?.cancellations?.tax ?? null;
  // "GST/HST No." whatever the tax is called locally: CRA issues one number
  // for both, the same RT account in a GST-only province.
  const regNumber =
    anyTax && input.vellon.hstNumber
      ? `GST/HST No. ${input.vellon.hstNumber}`
      : anyTax && input.preview
        ? "GST/HST No. [not set]"
        : null;
  draw(input.issueDate, right, y, { size: 10, color: gray, align: "right" });
  if (regNumber) {
    draw(regNumber, left, y, { size: 9, color: gray });
    y -= 13;
  }
  draw(SUPPORT_EMAIL, left, y, { size: 9, color: gray });

  y -= 18;
  rule(y);

  // ── Bill to ───────────────────────────────────────────────────────────
  y -= 16;
  draw("BILL TO", left, y, { size: 9, color: gray });

  y -= 16;
  draw(input.companyName, left, y, { size: 13, font: bold });

  if (input.billingAddress) {
    y -= 15;
    draw(input.billingAddress, left, y, { size: 10, color: gray });
  }
  if (input.billingEmail) {
    y -= 15;
    draw(input.billingEmail, left, y, { size: 10, color: gray });
  }

  y -= 12;
  draw(`Period: ${input.periodLabel}`, right, y + 15, { size: 10, color: gray, align: "right" });

  y -= 14;
  rule(y);

  // ── Line items ────────────────────────────────────────────────────────
  y -= 16;
  page.drawRectangle({ x: left, y: y - 5, width: W, height: 20, color: lightGray });
  draw("Description", left + 6, y, { size: 9, color: gray });
  draw("Amount", right - 6, y, { size: 9, color: gray, align: "right" });

  const taxText = (t: InvoiceTaxLine) =>
    t.ratePercent != null ? `${t.label} (${formatRate(t.ratePercent)}%)` : t.label;
  const money = documentMoney(input.currency);
  const row = (text: string, amount: string, strong = false) => {
    draw(text, left + 6, y, strong ? { size: 11 } : { size: 10, color: gray });
    draw(amount, right - 6, y, strong ? { size: 11, align: "right" } : { size: 10, color: gray, align: "right" });
  };
  const plural = (n: number) => `${n} ride${n === 1 ? "" : "s"}`;

  // The service, described once (8-4: "sufficient to identify it").
  y -= 22;
  draw(`Vellon Dispatch platform fee — dispatch software service, ${input.periodLabel}`, left + 6, y, {
    size: 10,
  });

  // ── Cash fares: fee payable ───────────────────────────────────────────
  y -= 24;
  // Its tax is NOT here: the cash fee is what is payable, so its subtotal and
  // tax sit at the bottom with the amount due.
  draw("CASH FARES", left + 6, y, { size: 9, color: gray });
  y -= 18;
  row(`Cash fares this period (${plural(input.rideCount)})`, money(input.cashFaresTotal), true);
  y -= 18;
  const bookingFee = input.bookingFees?.amount ?? 0;
  const accountPayable = input.account
    ? input.account.fee + (input.account.bookingFees?.amount ?? 0)
    : 0;
  // amountDue is net of the processing credit (pre-tax); add it back here.
  const creditPre = input.processingCredit?.amount ?? 0;
  const correctionPre = input.corrections?.amount ?? 0;
  row(
    `Platform fee (${input.feePercent}%)`,
    money(input.amountDue + creditPre - correctionPre - bookingFee - accountPayable),
  );
  if (input.bookingFees) {
    // Collected from passengers by the driver, on top of the fare; Vellon's.
    y -= 18;
    row(
      `Booking fees collected from passengers (${plural(input.bookingFees.rideCount)})`,
      money(bookingFee),
    );
  }

  // ── Account rides: billed by you to businesses; fee payable, like cash ──
  if (input.account && input.account.rideCount > 0) {
    const a = input.account;
    room(80);
    y -= 26;
    draw("ACCOUNT RIDES (BILLED TO BUSINESSES)", left + 6, y, { size: 9, color: gray });
    y -= 18;
    row(`Account ride fares this period (${plural(a.rideCount)})`, money(a.faresTotal), true);
    y -= 18;
    // Same rule as the card section: print the rate only if it holds here.
    const atRate = (a.faresTotal * input.feePercent) / 100;
    const rateHolds = Math.abs(atRate - a.fee) <= 0.01 * a.rideCount;
    row(rateHolds ? `Platform fee (${input.feePercent}%)` : "Platform fee", money(a.fee));
    if (a.bookingFees) {
      // No cash changed hands, so the whole booking fee is Vellon's.
      y -= 18;
      row(`Booking fees on account rides (${plural(a.bookingFees.rideCount)})`, money(a.bookingFees.amount));
    }
  }

  // ── Card fares: fee and its tax, already paid, so the section nets to 0 ──
  if (input.card && input.card.rideCount > 0) {
    room(98);
    y -= 26;
    draw("CARD FARES", left + 6, y, { size: 9, color: gray });
    y -= 18;
    row(`Card fares this period (${plural(input.card.rideCount)})`, money(input.card.faresTotal), true);
    y -= 18;
    // The document carries one rate (fee_percent, the cash side's blend). Print
    // it here only if the card fee agrees with it to within a cent a ride —
    // a mid-month rate change would make it the wrong number for this side.
    const cardAtRate = (input.card.faresTotal * input.feePercent) / 100;
    const cardRateHolds = Math.abs(cardAtRate - input.card.fee) <= 0.01 * input.card.rideCount;
    row(cardRateHolds ? `Platform fee (${input.feePercent}%)` : "Platform fee", money(input.card.fee));
    if (input.card.tax) {
      y -= 18;
      row(taxText(input.card.tax), money(input.card.tax.amount));
    }
    y -= 18;
    row(
      "Already paid — taken from your card payments",
      `-${money(input.card.fee + (input.card.tax?.amount ?? 0))}`,
    );
  }

  // ── Cancellation fees: Vellon's flat fee, already paid, nets to 0 ─────
  const cxl = input.card?.cancellations;
  if (cxl && cxl.count > 0) {
    room(80);
    y -= 26;
    draw("CARD CANCELLATION AND NO-SHOW FEES", left + 6, y, { size: 9, color: gray });
    y -= 18;
    row(`Vellon cancellation fee (${cxl.count} charged)`, money(cxl.fee), true);
    if (cxl.tax) {
      y -= 18;
      row(taxText(cxl.tax), money(cxl.tax.amount));
    }
    y -= 18;
    row(
      "Already paid — taken from the cancellation charges",
      `-${money(cxl.fee + (cxl.tax?.amount ?? 0))}`,
    );
  }

  // ── Fees returned: a credit, already paid back ────────────────────────
  const returned = input.card?.returned;
  if (returned) {
    room(80);
    y -= 26;
    draw("CARD FARES — FEE RETURNED TO YOU (CREDIT)", left + 6, y, { size: 9, color: gray });
    y -= 18;
    row(`Platform fee returned this period (${plural(returned.rideCount)})`, `-${money(returned.fee)}`, true);
    if (returned.tax) {
      y -= 18;
      row(`${taxText(returned.tax)} returned`, `-${money(returned.tax.amount)}`);
    }
    y -= 18;
    row(
      "Paid back to your Stripe balance when each fee was returned",
      money(returned.fee + (returned.tax?.amount ?? 0)),
    );
  }

  // The totals stay together: rule, up to four rows, the amount due, the terms.
  const pay = input.payments ?? null;
  const paid = !!pay && pay.left === 0;
  room(22 + 18 * (5 + (pay ? pay.rows.length + 1 : 0)) + 6 + 16);
  y -= 22;
  rule(y, rgb(0.8, 0.8, 0.8));

  // ── Total: the cash fee, its tax, what is owed ───────────────────────
  if (input.processingCredit) {
    // The business paid the booking fees above in one card charge per
    // statement; what the card processor kept on those charges comes back to
    // the company. PRE-TAX, before the subtotal: no tax is charged on money
    // that went to the processor, so the tax line below is already net of it.
    // Never name Stripe on the company's document.
    const n = input.processingCredit.count;
    y -= 18;
    row(
      `Card processing on business statements (${n} charge${n === 1 ? "" : "s"})`,
      `-${money(input.processingCredit.amount)}`,
    );
  }
  if (input.corrections) {
    y -= 18;
    row(`Corrections (${input.corrections.count})`, money(input.corrections.amount));
  }
  if (input.tax) {
    y -= 18;
    row("Subtotal", money(input.amountDue));
    y -= 18;
    row(taxText(input.tax), money(input.tax.amount));
    y -= 6;
  } else if (input.processingCredit || input.corrections) {
    y -= 6;
  }
  y -= 18;
  const inCurrency = (s: string) => (input.currency === "CAD" ? s : `${s} (${input.currency})`);
  if (pay && pay.rows.length > 0) {
    row(inCurrency("Total"), money(input.totalDue), true);
    for (const p of pay.rows) {
      y -= 18;
      row(p.label, money(p.amount));
    }
    y -= 22;
  }
  draw(inCurrency(pay && pay.rows.length > 0 ? "Left to pay" : "Amount due"), left + 6, y, { size: 13, font: bold });
  draw(money(pay ? pay.left : input.totalDue), right - 6, y, { size: 13, font: bold, align: "right" });

  // Terms of payment (8-4). Card fees need none: they are already paid.
  y -= 16;
  draw(
    paid && input.totalDue > 0
      ? "Paid in full. Card-fare fees were paid at the time of each charge."
      : input.totalDue > 0
      ? input.account && input.account.rideCount > 0
        ? "Terms: cash-fare and account-ride fees are due on receipt. Card-fare fees were paid at the time of each charge."
        : "Terms: cash-fare fees are due on receipt. Card-fare fees were paid at the time of each charge."
      : "Terms: nothing is payable. Card-fare fees were paid at the time of each charge.",
    left + 6,
    y,
    { size: 9, color: gray },
  );

  y -= 18;
  rule(y);

  // ── Payment instructions — omitted entirely if not yet configured ─────
  if (input.vellon.paymentInstructions && !paid) {
    const width = regular.widthOfTextAtSize(input.vellon.paymentInstructions, 10);
    room(20 + 14 + 14 * Math.ceil((width * 1.1) / W));
    y -= 20;
    draw("PAYMENT INSTRUCTIONS", left, y, { size: 9, color: gray });
    y = drawWrapped(page, input.vellon.paymentInstructions, left, y - 14, W, regular, 10, black);
  }

  // ── Footer ────────────────────────────────────────────────────────────
  footer();

  return doc.save();
}

const SUPPORT_EMAIL = "support@vellon.ca";

// 14 rather than 14.00. Deliberately the same one-liner as mgcj's
// send-ride-receipt: two documents in one system should print a rate
// identically. (A trailing-zero strip by regex is the trap here — it turns a
// 10% rate into "1".)
function formatRate(percent: number): string {
  return String(Number(percent.toFixed(2)));
}

// Simple word-wrap for the free-text payment-instructions field, since it can
// be arbitrarily long. Returns the y position after the last line drawn.
function drawWrapped(
  page: PDFPage,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  font: PDFFont,
  size: number,
  color: ReturnType<typeof rgb>,
): number {
  const words = text.split(/\s+/);
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) > maxWidth && line) {
      page.drawText(line, { x, y, size, font, color });
      y -= size + 4;
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) {
    page.drawText(line, { x, y, size, font, color });
    y -= size + 4;
  }
  return y;
}
