import nodemailer from 'nodemailer';
import { createPaymentInvoicePdf } from './PaymentInvoiceService.js';

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
})[character]);

const formatSlipDate = (value) => {
    const date = new Date(value || Date.now());
    return Number.isNaN(date.getTime())
        ? new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })
        : date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
};

const createPaymentEmailHtml = ({
    transactionId,
    candidateName,
    amount,
    subtotalAmount,
    gstPercent,
    gstAmount,
    currency,
    orderId,
    paymentId,
    paidDate,
    status,
    failureReason
}) => {
    const isPaid = status === 'Paid';
    const statusColor = isPaid ? '#15803d' : '#b91c1c';
    const title = isPaid ? 'Payment successful' : 'Payment unsuccessful';
    const message = isPaid
        ? 'Your payment for the candidate verification request was received successfully. Please find your acknowledgement slip attached as a PDF.'
        : 'We could not complete your payment for the candidate verification request. You can try again from the candidate verification form.';

    const totalNum = Number(amount) || 0;
    const gstPct = Number(gstPercent) > 0 ? Number(gstPercent) : 0;
    const gstNum = Number.isFinite(Number(gstAmount)) && Number(gstAmount) >= 0
        ? Number(gstAmount)
        : gstPct > 0
            ? Number(((totalNum * gstPct) / (100 + gstPct)).toFixed(2))
            : 0;
    const subtotalNum = Number.isFinite(Number(subtotalAmount)) && Number(subtotalAmount) >= 0
        ? Number(subtotalAmount)
        : Number(Math.max(0, totalNum - gstNum).toFixed(2));
    const slipNumber = `WT-${String(transactionId || orderId || 'PAYMENT').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'PAYMENT'}`;
    const taxLabel = gstPct > 0
        ? `GST (${Number.isInteger(gstPct) ? gstPct : gstPct.toFixed(2)}%)`
        : 'Taxes & Fees (GST 0%)';

    return `<!doctype html>
<html lang="en">
  <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;padding:24px;background:#f1f5f9;font-family:Arial,sans-serif;color:#0f172a">
    <table role="presentation" style="width:100%;max-width:600px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px">
      <tr><td style="padding:28px">
        <h1 style="margin:0 0 16px;color:${statusColor};font-size:24px">${title}</h1>
        <p style="font-size:15px;line-height:1.6">Hello ${escapeHtml(candidateName)},</p>
        <p style="font-size:15px;line-height:1.6">${message}</p>
        <table role="presentation" style="width:100%;border-collapse:collapse;margin:20px 0">
          ${isPaid ? `<tr><td style="padding:10px;border-bottom:1px solid #e2e8f0;color:#64748b">Acknowledgement Slip No.</td><td style="padding:10px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:600">${escapeHtml(slipNumber)}</td></tr>` : ''}
          ${isPaid ? `<tr><td style="padding:10px;border-bottom:1px solid #e2e8f0;color:#64748b">Acknowledgement Slip Date</td><td style="padding:10px;border-bottom:1px solid #e2e8f0;text-align:right">${escapeHtml(paidDate)}</td></tr>` : ''}
          ${isPaid ? `<tr><td style="padding:10px;border-bottom:1px solid #e2e8f0;color:#64748b">Subtotal (Base Fare)</td><td style="padding:10px;border-bottom:1px solid #e2e8f0;text-align:right">${escapeHtml(currency)} ${escapeHtml(subtotalNum.toFixed(2))}</td></tr>` : ''}
          ${isPaid ? `<tr><td style="padding:10px;border-bottom:1px solid #e2e8f0;color:#64748b">${escapeHtml(taxLabel)}</td><td style="padding:10px;border-bottom:1px solid #e2e8f0;text-align:right">${escapeHtml(currency)} ${escapeHtml(gstNum.toFixed(2))}</td></tr>` : ''}
          <tr><td style="padding:10px;border-bottom:1px solid #e2e8f0;color:#64748b;font-weight:600">${isPaid ? 'Total Paid' : 'Amount'}</td><td style="padding:10px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700">${escapeHtml(currency)} ${escapeHtml(totalNum.toFixed(2))}</td></tr>
          <tr><td style="padding:10px;border-bottom:1px solid #e2e8f0;color:#64748b">Order ID</td><td style="padding:10px;border-bottom:1px solid #e2e8f0;text-align:right">${escapeHtml(orderId)}</td></tr>
          ${paymentId ? `<tr><td style="padding:10px;border-bottom:1px solid #e2e8f0;color:#64748b">Payment ID</td><td style="padding:10px;border-bottom:1px solid #e2e8f0;text-align:right">${escapeHtml(paymentId)}</td></tr>` : ''}
          ${!isPaid && failureReason ? `<tr><td style="padding:10px;color:#64748b">Reason</td><td style="padding:10px;text-align:right">${escapeHtml(failureReason)}</td></tr>` : ''}
        </table>
        <p style="font-size:13px;line-height:1.6;color:#64748b">This is an automatic payment status update from Worktrail. Please contact support if you need assistance.</p>
      </td></tr>
    </table>
  </body>
</html>`;
};

export const sendPaymentStatusEmail = async (transaction, status, failureReason = '') => {
    const { SMTP_SERVER, SMTP_PORT, SMTP_USER_NAME, SMTP_PASSWORD } = process.env;
    if (!SMTP_SERVER || !SMTP_USER_NAME || !SMTP_PASSWORD) {
        throw new Error('SMTP email configuration is incomplete.');
    }
    if (!transaction.Email) {
        throw new Error('No recipient email address is stored for this payment.');
    }

    const mailTransport = nodemailer.createTransport({
        host: SMTP_SERVER,
        port: Number(SMTP_PORT) || 587,
        secure: Number(SMTP_PORT) === 465,
        auth: { user: SMTP_USER_NAME, pass: SMTP_PASSWORD }
    });
    const isPaid = status === 'Paid';
    const paidDate = formatSlipDate(transaction.PaidAt || transaction.CreatedAt);

    const mail = {
        from: `"Worktrail Payments" <${SMTP_USER_NAME}>`,
        to: transaction.Email,
        subject: isPaid
            ? 'Candidate verification payment successful - Acknowledgement Slip'
            : 'Candidate verification payment failed',
        html: createPaymentEmailHtml({
            transactionId: transaction.TransactionID,
            candidateName: transaction.CandidateName,
            amount: transaction.Amount,
            subtotalAmount: transaction.SubtotalAmount,
            gstPercent: transaction.GSTPercent,
            gstAmount: transaction.GstAmount,
            currency: transaction.Currency || 'INR',
            orderId: transaction.RazorpayOrderID,
            paymentId: transaction.RazorpayPaymentID,
            paidDate,
            status,
            failureReason
        })
    };

    if (isPaid) {
        const fileOrderId = String(transaction.RazorpayOrderID || 'payment').replace(/[^A-Za-z0-9_-]/g, '_');
        mail.attachments = [{
            filename: `Worktrail-Acknowledgement-Slip-${fileOrderId}.pdf`,
            content: createPaymentInvoicePdf(transaction),
            contentType: 'application/pdf'
        }];
    }

    await mailTransport.sendMail(mail);
};
