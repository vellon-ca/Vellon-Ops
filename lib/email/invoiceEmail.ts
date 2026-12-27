import "server-only";
import { documentMoney } from "@/lib/money";

// Email body for the cash-invoice send — same visual language as mgcj-app's
// ride-receipt email (centered container, boxed total, muted detail table),
// so anything a company receives from Vellon looks like it's from one system.

export function buildInvoiceEmailHtml(params: {
  /** ISO 4217; every amount below is in it. */
  currency: string;
  companyName: string;
  invoiceNumber: string;
  periodLabel: string;
  /** The platform fee alone. `totalDue` is the payable figure. Includes `bookingFees`. */
  amountDue: number;
  /** Passenger booking fees on cash rides, pre-tax. NULL = no line. */
  bookingFees: { amount: number; rideCount: number } | null;
  /** Rides billed to business accounts (0011), inside amountDue. NULL = none. */
  account: {
    faresTotal: number;
    rideCount: number;
    fee: number;
    bookingFees: { amount: number; rideCount: number } | null;
  } | null;
  /** Stripe's fee on business statements charged by card, given back (0012). PRE-TAX,
   *  already off amountDue (its tax already off `tax`). NULL = none. */
  processingCredit?: { amount: number; count: number } | null;
  /** Corrections on the tab (0016), signed, PRE-TAX, already inside amountDue. NULL = none. */
  corrections?: { amount: number; count: number } | null;
  /** NULL = no tax line, which is correct while Vellon is unregistered. */
  tax: { label: string; ratePercent: number | null; amount: number } | null;
  totalDue: number;
  cashFaresTotal: number;
  feePercent: number;
  rideCount: number;
  paymentInstructions: string | null;
  mailingAddress: string | null;
}): string {
  const {
    currency,
    companyName,
    invoiceNumber,
    periodLabel,
    amountDue,
    bookingFees,
    account,
    processingCredit,
    corrections,
    tax,
    totalDue,
    cashFaresTotal,
    feePercent,
    rideCount,
    paymentInstructions,
    mailingAddress,
  } = params;
  const money = documentMoney(currency);
  const year = new Date().getFullYear();
  const rides = (n: number) => `${n} ride${n === 1 ? "" : "s"}`;
  const accountTotal = account ? account.fee + (account.bookingFees?.amount ?? 0) : 0;

  return `
  <div style="font-family: -apple-system, Helvetica, Arial, sans-serif; max-width: 480px; margin: 0 auto; color: #1a1a1a;">
    <div style="text-align: center; padding: 24px 0;">
      <h1 style="font-size: 20px; margin: 0; color: #1a1a1a;">Vellon</h1>
      <p style="color: #6B7280; font-size: 13px; margin-top: 4px;">Platform fee invoice</p>
    </div>

    <p style="font-size: 14px; margin: 0 0 16px;">Hi ${companyName} team,</p>
    <p style="font-size: 14px; margin: 0 0 16px;">
      Attached is your platform fee invoice for cash${account ? " and account" : ""} rides in ${periodLabel}.
    </p>

    <div style="background: #f7f7f7; border-radius: 12px; padding: 20px; margin-bottom: 16px;">
      <p style="margin: 0 0 4px; font-size: 13px; color: #6B7280;">Amount due${currency === "CAD" ? "" : ` (${currency})`}</p>
      <p style="margin: 0; font-size: 32px; font-weight: 700; color: #1a1a1a;">${money(totalDue)}</p>
      <p style="margin: 4px 0 0; font-size: 13px; color: #6B7280;">Invoice ${invoiceNumber}</p>
    </div>

    <table style="width: 100%; border-collapse: collapse; margin-bottom: 16px;">
      <tr>
        <td style="padding: 8px 0; color: #6B7280; font-size: 13px; width: 140px;">Period</td>
        <td style="padding: 8px 0; font-size: 13px;">${periodLabel}</td>
      </tr>
      <tr>
        <td style="padding: 8px 0; color: #6B7280; font-size: 13px;">Cash fares total</td>
        <td style="padding: 8px 0; font-size: 13px;">${money(cashFaresTotal)} (${rideCount} ride${rideCount === 1 ? "" : "s"})</td>
      </tr>
      <tr>
        <td style="padding: 8px 0; color: #6B7280; font-size: 13px;">Platform fee</td>
        <td style="padding: 8px 0; font-size: 13px;">${feePercent}% — ${money(amountDue + (processingCredit?.amount ?? 0) - (corrections?.amount ?? 0) - (bookingFees?.amount ?? 0) - accountTotal)}</td>
      </tr>
      ${
        bookingFees
          ? `
      <tr>
        <td style="padding: 8px 0; color: #6B7280; font-size: 13px;">Booking fees</td>
        <td style="padding: 8px 0; font-size: 13px;">${money(bookingFees.amount)} (${bookingFees.rideCount} ride${bookingFees.rideCount === 1 ? "" : "s"})</td>
      </tr>`
          : ""
      }
      ${
        account
          ? `
      <tr>
        <td style="padding: 8px 0; color: #6B7280; font-size: 13px;">Account rides total</td>
        <td style="padding: 8px 0; font-size: 13px;">${money(account.faresTotal)} (${rides(account.rideCount)})</td>
      </tr>
      <tr>
        <td style="padding: 8px 0; color: #6B7280; font-size: 13px;">Platform fee, account rides</td>
        <td style="padding: 8px 0; font-size: 13px;">${money(account.fee)}</td>
      </tr>${
        account.bookingFees
          ? `
      <tr>
        <td style="padding: 8px 0; color: #6B7280; font-size: 13px;">Booking fees, account rides</td>
        <td style="padding: 8px 0; font-size: 13px;">${money(account.bookingFees.amount)} (${rides(account.bookingFees.rideCount)})</td>
      </tr>`
          : ""
      }`
          : ""
      }
      ${
        processingCredit
          ? `
      <tr>
        <td style="padding: 8px 0; color: #6B7280; font-size: 13px;">Card processing on business statements</td>
        <td style="padding: 8px 0; font-size: 13px;">-${money(processingCredit.amount)} (${processingCredit.count} charge${processingCredit.count === 1 ? "" : "s"})</td>
      </tr>`
          : ""
      }
      ${
        corrections
          ? `
      <tr>
        <td style="padding: 8px 0; color: #6B7280; font-size: 13px;">Corrections</td>
        <td style="padding: 8px 0; font-size: 13px;">${money(corrections.amount)} (${corrections.count})</td>
      </tr>`
          : ""
      }
      ${
        tax
          ? `
      <tr>
        <td style="padding: 8px 0; color: #6B7280; font-size: 13px;">${tax.label}${tax.ratePercent != null ? ` (${formatRate(tax.ratePercent)}%)` : ""}</td>
        <td style="padding: 8px 0; font-size: 13px;">${money(tax.amount)}</td>
      </tr>`
          : ""
      }
    </table>

    ${
      paymentInstructions
        ? `
    <div style="border: 1px solid #E5E7EB; border-radius: 12px; padding: 16px; margin-bottom: 16px;">
      <p style="margin: 0 0 4px; font-size: 12px; color: #6B7280; text-transform: uppercase; letter-spacing: 0.03em;">Payment instructions</p>
      <p style="margin: 0; font-size: 13px; white-space: pre-wrap;">${paymentInstructions}</p>
    </div>`
        : ""
    }

    <p style="font-size: 12px; color: #9CA3AF; text-align: center; margin-top: 24px;">
      Questions about this invoice? Just reply to this email.
    </p>

    <div style="margin-top: 24px; padding-top: 16px; border-top: 1px solid #E5E7EB; text-align: center;">
      <p style="margin: 0; font-size: 11px; color: #9CA3AF;">
        Vellon &middot; <a href="mailto:support@vellon.ca" style="color: #9CA3AF;">support@vellon.ca</a>
      </p>
      ${mailingAddress ? `<p style="margin: 4px 0 0; font-size: 11px; color: #9CA3AF;">${mailingAddress}</p>` : ""}
      <p style="margin: 4px 0 0; font-size: 11px; color: #9CA3AF;">&copy; ${year} Vellon. All rights reserved.</p>
    </div>
  </div>
  `;
}

// Same one-liner as the PDF builder and mgcj's send-ride-receipt: 14 rather
// than 14.00, and one rate format across every document Vellon issues.
function formatRate(percent: number): string {
  return String(Number(percent.toFixed(2)));
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/**
 * For a month on the tab: says what is paid and what is left. Wording approved by Victor
 * (billing canvas, artboards 13 and 14); same look as mgcj _shared/companyFeeEmail.ts.
 */
export function buildTabInvoiceEmail(p: {
  currency: string;
  periodLabel: string;
  /** Fees with tax, before payments. */
  total: number;
  left: number;
  payments: { label: string; amount: number }[];
  hasCard: boolean;
  paymentInstructions: string | null;
}): { subject: string; html: string } {
  const money = documentMoney(p.currency);
  const P = (s: string) => `<p style="margin:0 0 16px">${s}</p>`;
  const row = (a: string, b: string, strong = false) =>
    `<tr><th scope="row" style="text-align:left;font-weight:400;color:#52525b;padding:9px 0;border-bottom:1px solid #e4e4e7">${esc(a)}</th>` +
    `<td style="text-align:right;padding:9px 0;border-bottom:1px solid #e4e4e7${strong ? ";font-weight:600" : ""}">${b}</td></tr>`;
  const button = (s: string) =>
    `<p style="margin:0 0 20px"><a href="https://dashboard.vellon.ca/settings/vellon-billing" style="display:inline-block;padding:12px 18px;border-radius:6px;background:#2F5BE0;color:#ffffff;font-weight:600;text-decoration:none">${s}</a></p>`;
  const nothing = p.total <= 0;
  const paid = !nothing && p.left === 0;
  const lead = nothing
    ? "There is nothing to pay."
    : paid
      ? "It is <strong>paid</strong>, so there is nothing to do."
      : p.hasCard
        ? "It is not fully paid yet. You can pay it from your billing page."
        : "There is no card on file, so it has not been paid.";
  return {
    subject: `Your Vellon invoice for ${p.periodLabel}: ${nothing ? "nothing to pay" : paid ? "paid" : `${money(p.left)} to pay`}`,
    html:
      `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;padding:8px;color:#18181b;font-size:16px;line-height:1.5">` +
      P(`Your invoice for ${esc(p.periodLabel)} is attached. ${lead}`) +
      `<table style="width:100%;border-collapse:collapse;margin:0 0 20px;font-size:15px">` +
      row(`Fees for ${p.periodLabel}, tax included`, money(p.total)) +
      p.payments.map((x) => row(x.label, money(x.amount))).join("") +
      row("Left to pay", money(p.left), true) +
      `</table>` +
      (p.left > 0
        ? button(p.hasCard ? "Pay now" : "Add a card and pay") +
          (p.paymentInstructions ? P(`Other ways to pay: <span style="white-space:pre-wrap">${esc(p.paymentInstructions)}</span>`) : "")
        : "") +
      `<p style="margin:0;padding-top:16px;border-top:1px solid #e4e4e7;font-size:14px;color:#52525b">Questions? Reply to this email.<br>Vellon</p></div>`,
  };
}
