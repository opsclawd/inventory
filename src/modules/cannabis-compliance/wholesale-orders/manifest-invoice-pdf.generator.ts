import QRCode from 'qrcode';
import type {
  WholesaleOrderOrganizationMeta,
  WholesaleOrderRecord,
} from './wholesale-orders.contracts';

const PAGE_WIDTH_PT = 612;
const PAGE_HEIGHT_PT = 792;

function escapePdfText(input: string): string {
  return input
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatCentsAsCad(cents: bigint): string {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const dollars = abs / 100n;
  const rem = abs % 100n;
  const formattedDollars = dollars
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}$${formattedDollars}.${rem.toString().padStart(2, '0')} CAD`;
}

export function formatTenthGramsAsGrams(tenthGrams: bigint): string {
  const whole = tenthGrams / 10n;
  const tenth = tenthGrams % 10n;
  return `${whole.toString()}.${tenth.toString()} g`;
}

function formatDateDisplay(d: Date | null): string {
  if (!d) return 'Pending';
  return d.toISOString().slice(0, 10);
}

function buildQrRectStream(
  payload: string,
  originX: number,
  originY: number,
  boxSizePt: number,
): string {
  const qr = QRCode.create(payload, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const mod = boxSizePt / size;
  const ops: string[] = ['q', '1 1 1 rg', `${originX} ${originY} ${boxSizePt} ${boxSizePt} re f`, '0 0 0 rg'];

  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (qr.modules.get(row, col)) {
        const rx = originX + col * mod;
        // PDF y-axis is bottom-up
        const ry = originY + boxSizePt - (row + 1) * mod;
        ops.push(`${rx.toFixed(2)} ${ry.toFixed(2)} ${mod.toFixed(2)} ${mod.toFixed(2)} re f`);
      }
    }
  }
  ops.push('Q');
  return ops.join('\n');
}

export function generateWholesaleManifestPdfAndHtml(
  order: WholesaleOrderRecord,
  org: WholesaleOrderOrganizationMeta,
): { readonly pdfBytes: Uint8Array; readonly html: string; readonly filename: string } {
  const sellerName = org.legalEntityName ?? org.name;
  const sellerLicence = org.healthCanadaLicenseNumber ?? 'LICENCE-PENDING';
  const sellerBn15 = org.craBusinessNumberBn15 ?? 'BN15-PENDING';
  const ratePct = (order.appliedTaxRateBps / 100).toFixed(2);
  const outstandingCents = order.totalCents - order.amountPaidCents;

  const ops: string[] = [];
  const drawText = (
    x: number,
    y: number,
    text: string,
    opts?: { font?: 'F1' | 'F2'; size?: number; rgb?: string },
  ) => {
    const font = opts?.font ?? 'F1';
    const size = opts?.size ?? 10;
    const rgb = opts?.rgb ?? '0.06 0.09 0.16';
    ops.push(
      `BT /${font} ${size} Tf ${rgb} rg 1 0 0 1 ${x} ${y} Tm (${escapePdfText(text)}) Tj ET`,
    );
  };

  // Header Banner
  ops.push('0.08 0.33 0.18 rg 36 700 540 64 re f');
  drawText(48, 742, 'CANNABIS B2B TRANSFER MANIFEST & TAX INVOICE', {
    font: 'F2',
    size: 14,
    rgb: '1 1 1',
  });
  drawText(
    48,
    724,
    `Order: ${order.orderNumber}  |  Status: ${order.status}  |  Excise-Free Bulk Unpackaged B2B`,
    { font: 'F1', size: 9, rgb: '0.92 0.97 0.93' },
  );
  drawText(
    48,
    710,
    `Seller: ${sellerName}  |  HC Licence: ${sellerLicence}  |  CRA BN15: ${sellerBn15}`,
    { font: 'F1', size: 8, rgb: '0.92 0.97 0.93' },
  );

  // QR Code in top-right of banner
  const qrPayload = `${order.orderNumber}|${order.buyerLicenseNumber}|${order.totalCents.toString()}`;
  ops.push(buildQrRectStream(qrPayload, 514, 704, 56));

  // Buyer & Fulfillment Box
  ops.push('0.97 0.98 0.99 rg 36 604 540 84 re f');
  ops.push('0.80 0.84 0.88 RG 0.75 w 36 604 540 84 re S');

  drawText(48, 670, 'LICENSED BUYER / DESTINATION', { font: 'F2', size: 9 });
  drawText(48, 655, `Buyer: ${order.buyerName}`, { font: 'F1', size: 9 });
  drawText(
    48,
    641,
    `Licence #: ${order.buyerLicenseNumber}   |   Tax Jurisdiction: CA-${order.buyerJurisdiction}`,
    { font: 'F1', size: 9 },
  );
  if (order.buyerAddress) {
    drawText(48, 627, `Address: ${order.buyerAddress}`, { font: 'F1', size: 8 });
  }
  if (order.buyerContactEmail) {
    drawText(48, 614, `Contact: ${order.buyerContactEmail}`, { font: 'F1', size: 8 });
  }

  drawText(340, 670, 'FULFILLMENT & CTLS DATES', { font: 'F2', size: 9 });
  drawText(340, 655, `Created: ${formatDateDisplay(order.createdAt)}`, {
    font: 'F1',
    size: 9,
  });
  drawText(340, 641, `Invoiced: ${formatDateDisplay(order.invoicedAt)}`, {
    font: 'F1',
    size: 9,
  });
  drawText(
    340,
    627,
    `Shipped (CTLS): ${formatDateDisplay(order.shippedAt)}`,
    { font: 'F1', size: 9 },
  );
  drawText(
    340,
    614,
    `Delivered: ${formatDateDisplay(order.deliveredToPurchaserAt)}`,
    { font: 'F1', size: 9 },
  );

  // Regulatory Disclosure Strip
  ops.push('0.94 0.97 0.95 rg 36 576 540 20 re f');
  drawText(
    48,
    583,
    'REGULATORY: Year 1 Bulk Unpackaged B2B Transfer (Non-Dutiable CRA B300 / $0.00 Excise) - Subject to CRA Destination GST/HST',
    { font: 'F2', size: 7.5, rgb: '0.08 0.33 0.18' },
  );

  // Line Items Header
  ops.push('0.12 0.16 0.23 rg 36 546 540 20 re f');
  drawText(44, 553, 'LOT BARCODE', { font: 'F2', size: 8, rgb: '1 1 1' });
  drawText(145, 553, 'STRAIN / CULTIVAR', { font: 'F2', size: 8, rgb: '1 1 1' });
  drawText(265, 553, 'TYPE', { font: 'F2', size: 8, rgb: '1 1 1' });
  drawText(335, 553, 'QUANTITY', { font: 'F2', size: 8, rgb: '1 1 1' });
  drawText(415, 553, 'UNIT PRICE', { font: 'F2', size: 8, rgb: '1 1 1' });
  drawText(498, 553, 'SUBTOTAL', { font: 'F2', size: 8, rgb: '1 1 1' });

  let cursorY = 530;
  for (const line of order.lines.slice(0, 14)) {
    const qtyLabel =
      line.lineItemKind === 'BULK_FLOWER'
        ? formatTenthGramsAsGrams(line.quantityTenthGrams)
        : `${line.quantityDiscreteUnits} clones`;
    const priceLabel =
      line.lineItemKind === 'BULK_FLOWER'
        ? `${formatCentsAsCad(line.unitPriceCents)}/g`
        : `${formatCentsAsCad(line.unitPriceCents)}/ea`;

    drawText(44, cursorY, line.lotBarcodeSnapshot, { font: 'F2', size: 8.5 });
    drawText(145, cursorY, line.strainNameSnapshot.slice(0, 22), {
      font: 'F1',
      size: 8.5,
    });
    drawText(265, cursorY, line.lineItemKind, { font: 'F1', size: 8 });
    drawText(335, cursorY, qtyLabel, { font: 'F1', size: 8.5 });
    drawText(415, cursorY, priceLabel, { font: 'F1', size: 8 });
    drawText(498, cursorY, formatCentsAsCad(line.lineSubtotalCents), {
      font: 'F2',
      size: 8.5,
    });

    if (
      line.lineItemKind === 'CLONE' &&
      (line.pathogenStatusSnapshot === 'UNTESTED' ||
        line.pathogenStatusSnapshot === 'PENDING_LAB')
    ) {
      cursorY -= 12;
      drawText(
        52,
        cursorY,
        `Pathogen Advisory: ${line.pathogenStatusSnapshot} (Acknowledged: ${line.pathogenWarningAcknowledged ? 'Yes' : 'No'})`,
        { font: 'F1', size: 7.5, rgb: '0.68 0.35 0.04' },
      );
    }

    ops.push(
      `0.88 0.90 0.93 RG 0.5 w 36 ${cursorY - 6} m 576 ${cursorY - 6} l S`,
    );
    cursorY -= 20;
  }

  if (order.lines.length > 14) {
    const omittedCount = order.lines.length - 14;
    drawText(
      44,
      cursorY,
      `Notice: ${omittedCount} additional line item(s) omitted from single-page PDF; refer to digital order ${order.orderNumber} for full schedule.`,
      { font: 'F2', size: 7.5, rgb: '0.68 0.35 0.04' },
    );
    cursorY -= 14;
  }

  // Totals Summary Box
  const totalsTop = Math.max(cursorY - 12, 190);
  ops.push(`0.97 0.98 0.99 rg 320 ${totalsTop - 98} 256 98 re f`);
  ops.push(`0.80 0.84 0.88 RG 0.75 w 320 ${totalsTop - 98} 256 98 re S`);

  drawText(332, totalsTop - 16, 'Pre-Tax Subtotal:', { font: 'F1', size: 9 });
  drawText(462, totalsTop - 16, formatCentsAsCad(order.subtotalCents), {
    font: 'F2',
    size: 9,
  });

  drawText(
    332,
    totalsTop - 32,
    `GST/HST (${ratePct}% CA-${order.appliedTaxJurisdiction}):`,
    { font: 'F1', size: 9 },
  );
  drawText(462, totalsTop - 32, formatCentsAsCad(order.taxCents), {
    font: 'F1',
    size: 9,
  });

  drawText(332, totalsTop - 48, 'Federal Excise Duty:', { font: 'F1', size: 9 });
  drawText(462, totalsTop - 48, '$0.00 CAD (Excise-Free)', {
    font: 'F1',
    size: 8.5,
  });

  drawText(332, totalsTop - 66, 'Invoice Total:', { font: 'F2', size: 10 });
  drawText(462, totalsTop - 66, formatCentsAsCad(order.totalCents), {
    font: 'F2',
    size: 10,
  });

  drawText(332, totalsTop - 82, 'Amount Paid:', { font: 'F1', size: 9 });
  drawText(462, totalsTop - 82, formatCentsAsCad(order.amountPaidCents), {
    font: 'F1',
    size: 9,
  });

  drawText(332, totalsTop - 94, 'Balance Due:', { font: 'F2', size: 9 });
  drawText(462, totalsTop - 94, formatCentsAsCad(outstandingCents), {
    font: 'F2',
    size: 9,
  });

  // Chain-of-Custody Signature Block
  drawText(36, 95, 'CHAIN OF CUSTODY & TRANSFER SIGN-OFF', {
    font: 'F2',
    size: 9,
  });
  ops.push('0.45 0.50 0.58 RG 0.75 w 36 62 m 276 62 l S');
  ops.push('0.45 0.50 0.58 RG 0.75 w 320 62 m 576 62 l S');
  drawText(36, 50, 'Authorized Shipper (QAP / Dispatch) & Date', {
    font: 'F1',
    size: 8,
  });
  drawText(320, 50, 'Licensed Buyer Receiver Signature & Date', {
    font: 'F1',
    size: 8,
  });

  const contentStream = `${ops.join('\n')}\n`;
  const contentLen = Buffer.byteLength(contentStream, 'latin1');

  const bodies: Buffer[] = [];
  bodies[1] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1');
  bodies[2] = Buffer.from('<< /Type /Pages /Kids [5 0 R] /Count 1 >>', 'latin1');
  bodies[3] = Buffer.from(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    'latin1',
  );
  bodies[4] = Buffer.from(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    'latin1',
  );
  bodies[5] = Buffer.from(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH_PT} ${PAGE_HEIGHT_PT}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents 6 0 R >>`,
    'latin1',
  );
  bodies[6] = Buffer.from(
    `<< /Length ${contentLen} >>\nstream\n${contentStream}endstream`,
    'latin1',
  );

  const chunks: Buffer[] = [];
  const offsets: number[] = [0];
  let cursor = 0;
  const push = (buf: Buffer) => {
    chunks.push(buf);
    cursor += buf.byteLength;
  };

  push(Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1'));
  for (let i = 1; i <= 6; i += 1) {
    offsets[i] = cursor;
    push(Buffer.from(`${i} 0 obj\n`, 'latin1'));
    push(bodies[i]!);
    push(Buffer.from('\nendobj\n', 'latin1'));
  }
  const xrefStart = cursor;
  push(Buffer.from('xref\n0 7\n0000000000 65535 f \n', 'latin1'));
  for (let i = 1; i <= 6; i += 1) {
    push(Buffer.from(`${String(offsets[i]!).padStart(10, '0')} 00000 n \n`, 'latin1'));
  }
  push(
    Buffer.from(
      `trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
      'latin1',
    ),
  );

  const lineRowsHtml = order.lines
    .map((line) => {
      const qty =
        line.lineItemKind === 'BULK_FLOWER'
          ? escapeHtml(formatTenthGramsAsGrams(line.quantityTenthGrams))
          : `${line.quantityDiscreteUnits} clones`;
      const unitPrice =
        line.lineItemKind === 'BULK_FLOWER'
          ? `${escapeHtml(formatCentsAsCad(line.unitPriceCents))}/g`
          : `${escapeHtml(formatCentsAsCad(line.unitPriceCents))}/ea`;
      return `<tr>
        <td>${escapeHtml(line.lotBarcodeSnapshot)}</td>
        <td>${escapeHtml(line.strainNameSnapshot)}</td>
        <td>${escapeHtml(line.lineItemKind)}</td>
        <td>${qty}</td>
        <td>${unitPrice}</td>
        <td>${escapeHtml(formatCentsAsCad(line.lineSubtotalCents))}</td>
      </tr>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(order.orderNumber)} — B2B Transfer Manifest & Invoice</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; color: #0f172a; }
    header { background: #14532d; color: #fff; padding: 16px 20px; border-radius: 6px; }
    table { width: 100%; border-collapse: collapse; margin-top: 16px; }
    th, td { border: 1px solid #cbd5e1; padding: 8px; text-align: left; font-size: 13px; }
    th { background: #1e293b; color: #fff; }
    .totals { margin-top: 16px; max-width: 340px; margin-left: auto; }
    .totals div { display: flex; justify-content: space-between; padding: 4px 0; }
  </style>
</head>
<body>
  <header>
    <h1>Cannabis B2B Transfer Manifest &amp; Tax Invoice</h1>
    <p>${escapeHtml(order.orderNumber)} | Status: ${escapeHtml(order.status)} | Seller: ${escapeHtml(sellerName)} | HC Licence: ${escapeHtml(sellerLicence)} | CRA BN15: ${escapeHtml(sellerBn15)}</p>
  </header>
  <section style="margin-top:16px">
    <strong>Buyer:</strong> ${escapeHtml(order.buyerName)} (Licence: ${escapeHtml(order.buyerLicenseNumber)}, Jurisdiction: CA-${escapeHtml(order.buyerJurisdiction)})<br/>
    <strong>Shipped (CTLS):</strong> ${escapeHtml(formatDateDisplay(order.shippedAt))} | <strong>Delivered:</strong> ${escapeHtml(formatDateDisplay(order.deliveredToPurchaserAt))}
  </section>
  <table>
    <thead><tr><th>Lot Barcode</th><th>Strain</th><th>Kind</th><th>Quantity</th><th>Unit Price</th><th>Subtotal</th></tr></thead>
    <tbody>${lineRowsHtml}</tbody>
  </table>
  <div class="totals">
    <div><span>Pre-Tax Subtotal</span><strong>${escapeHtml(formatCentsAsCad(order.subtotalCents))}</strong></div>
    <div><span>GST/HST (${escapeHtml(ratePct)}% CA-${escapeHtml(order.appliedTaxJurisdiction)})</span><span>${escapeHtml(formatCentsAsCad(order.taxCents))}</span></div>
    <div><span>Federal Excise Duty</span><span>$0.00 CAD (Excise-Free)</span></div>
    <div><span>Total</span><strong>${escapeHtml(formatCentsAsCad(order.totalCents))}</strong></div>
    <div><span>Amount Paid</span><span>${escapeHtml(formatCentsAsCad(order.amountPaidCents))}</span></div>
    <div><span>Balance Due</span><strong>${escapeHtml(formatCentsAsCad(outstandingCents))}</strong></div>
  </div>
</body>
</html>`;

  return {
    pdfBytes: new Uint8Array(Buffer.concat(chunks)),
    html,
    filename: `${order.orderNumber}-manifest-invoice.pdf`,
  };
}
