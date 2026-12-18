import nodemailer from 'nodemailer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { sql, pool, poolConnect } from '../DatabaseConfig/DB.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const DEFAULT_DAILY_MIS_RECIPIENTS = [
  'richa.arora@securitas.in',
  'subhash.priyadarshi@securitas-india.com',
  'mayur.pitale@securitas.in',
  'sonu.nagar@securitas-india.com'
];

export const DEFAULT_DAILY_MIS_CC = ['bharat.sinha@securitas-india.com'];

export const DEFAULT_DAILY_MIS_BCC = [
  'archit.sharma@securitas-india.com',
  'umang.bhushan@securitas-india.com'
];

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);

const isValidDateString = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

/**
 * Returns today's YYYY-MM-DD in Asia/Kolkata (IST).
 */
const getIstTodayString = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
};

const addDaysToDateString = (dateStr, days) => {
  const date = new Date(`${dateStr}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

const formatDisplayDateSlash = (dateStr) => {
  if (!dateStr || !isValidDateString(dateStr)) return String(dateStr || '—');
  const [year, month, day] = dateStr.split('-');
  return `${day}/${month}/${year}`;
};

const formatMonthYearLabel = (dateStr) => {
  const parsed = new Date(`${dateStr}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return dateStr;
  return parsed.toLocaleDateString('en-IN', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC'
  });
};

const formatCurrency = (value) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(Number(value) || 0);

const formatCount = (value) => (Number(value) || 0).toLocaleString('en-IN');

const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;

const normalizeRecipients = (emailInput) => {
  const rawList = Array.isArray(emailInput)
    ? emailInput
    : String(emailInput ?? '').split(/[,;]+/);

  return [...new Set(
    rawList
      .map((item) => String(item || '').trim())
      .filter((item) => EMAIL_REGEX.test(item))
  )];
};

const getBrandAttachments = () => {
  const assetNames = [
    'Banner.png',
    'logo_w.png',
    'walson-h.png',
    'Pattern.png',
    'Email-icon.png',
    'Phone.png'
  ];

  return assetNames
    .map((name) => {
      const filePath = path.join(__dirname, name);
      return fs.existsSync(filePath)
        ? { filename: name, path: filePath, cid: name }
        : null;
    })
    .filter(Boolean);
};

/**
 * Computes Daily (yesterday), Monthly (1st of yesterday's month to yesterday),
 * and Yearly (1st of yesterday's year to yesterday) IST date windows.
 */
export const getDailyMisDateWindows = (referenceDate = null) => {
  if (referenceDate !== null && referenceDate !== undefined && !isValidDateString(referenceDate)) {
    throw new Error('referenceDate must use the YYYY-MM-DD format.');
  }

  const reportToday = referenceDate || getIstTodayString();
  const yesterday = addDaysToDateString(reportToday, -1);
  const [year, month] = yesterday.split('-');

  const monthStart = `${year}-${month}-01`;
  const yearStart = `${year}-01-01`;

  return {
    reportToday,
    yesterday,
    daily: {
      fromDate: yesterday,
      toDate: yesterday,
      title: `Daily Revenue MIS – ${formatDisplayDateSlash(yesterday)}`,
      rangeLabel: formatDisplayDateSlash(yesterday)
    },
    monthly: {
      fromDate: monthStart,
      toDate: yesterday,
      title: `MTD ${formatMonthYearLabel(yesterday)}`,
      rangeLabel: `${formatDisplayDateSlash(monthStart)} – ${formatDisplayDateSlash(yesterday)}`
    },
    yearly: {
      fromDate: yearStart,
      toDate: yesterday,
      title: `YTD ${year}`,
      rangeLabel: `${formatDisplayDateSlash(yearStart)} – ${formatDisplayDateSlash(yesterday)}`
    }
  };
};

/**
 * Queries OrganizationMaster (MISStatus = 1, IsDeleted = 0), WorktrailclientData (Total Request by Contributor),
 * and PaymentTransactions (Paid Status Amount & GST Collected using Client vs InternalClient rule).
 */
export const fetchDailyMisWorktrialStats = async (referenceDate = null) => {
  const windows = getDailyMisDateWindows(referenceDate);

  await poolConnect;
  const request = pool.request();
  request.input('dailyDate', sql.Date, new Date(`${windows.daily.fromDate}T00:00:00.000Z`));
  request.input('mtdFromDate', sql.Date, new Date(`${windows.monthly.fromDate}T00:00:00.000Z`));
  request.input('ytdFromDate', sql.Date, new Date(`${windows.yearly.fromDate}T00:00:00.000Z`));
  request.input('toDate', sql.Date, new Date(`${windows.daily.toDate}T00:00:00.000Z`));

  const payerDirectoryJoin = `
        LEFT JOIN (
            SELECT
                LOWER(LTRIM(RTRIM(EmailID))) AS NormalizedEmail,
                MAX(CASE WHEN LOWER(LTRIM(RTRIM(Usertype))) = 'client' THEN 1 ELSE 0 END) AS IsClient
            FROM Worktrialusers
            WHERE activestatus = 1
              AND LOWER(LTRIM(RTRIM(Usertype))) IN ('client', 'internalclient')
              AND EmailID IS NOT NULL
            GROUP BY LOWER(LTRIM(RTRIM(EmailID)))
        ) payer ON payer.NormalizedEmail = LOWER(LTRIM(RTRIM(p.Email)))
    `;

  const result = await request.query(`
        DECLARE @dailyStartUtc DATETIME2 = DATEADD(MINUTE, -330, CAST(@dailyDate AS DATETIME2));
        DECLARE @mtdStartUtc   DATETIME2 = DATEADD(MINUTE, -330, CAST(@mtdFromDate AS DATETIME2));
        DECLARE @ytdStartUtc   DATETIME2 = DATEADD(MINUTE, -330, CAST(@ytdFromDate AS DATETIME2));
        DECLARE @endUtc        DATETIME2 = DATEADD(MINUTE, -330, DATEADD(day, 1, CAST(@toDate AS DATETIME2)));

        -- 1. Active MIS Organizations from OrganizationMaster
        SELECT
            om.OrganizationID,
            LTRIM(RTRIM(om.OrganizationName)) AS OrganizationName,
            COALESCE(TRY_CAST(om.Amount AS DECIMAL(18, 2)), 0) AS UnitAmount,
            COALESCE(TRY_CAST(om.GSTPercent AS DECIMAL(10, 2)), 0) AS GSTPercent,
            COALESCE(TRY_CAST(om.PartnerShare AS DECIMAL(10, 2)), 0) AS PartnerSharePercent
        FROM OrganizationMaster om
        WHERE ISNULL(om.IsDeleted, 0) = 0
          AND TRY_CAST(om.MISStatus AS INT) = 1
        ORDER BY om.OrganizationName ASC;

        -- 2. Total Requests from WorktrailclientData mapped by Contributor
        SELECT
            LOWER(LTRIM(RTRIM(w.Contributor))) AS ContributorKey,
            SUM(CASE WHEN w.CreatedAt >= @dailyStartUtc AND w.CreatedAt < @endUtc THEN 1 ELSE 0 END) AS DailyRequests,
            SUM(CASE WHEN w.CreatedAt >= @mtdStartUtc   AND w.CreatedAt < @endUtc THEN 1 ELSE 0 END) AS MonthlyRequests,
            SUM(CASE WHEN w.CreatedAt >= @ytdStartUtc   AND w.CreatedAt < @endUtc THEN 1 ELSE 0 END) AS YearlyRequests
        FROM WorktrailclientData w
        WHERE w.CreatedAt >= @ytdStartUtc
          AND w.CreatedAt < @endUtc
          AND w.Contributor IS NOT NULL
        GROUP BY LOWER(LTRIM(RTRIM(w.Contributor)));

        -- 3. Paid Transactions & GST Collected (Client vs InternalClient) mapped by OrganizationID
        SELECT
            p.OrganizationID,
            COALESCE(SUM(CASE
                WHEN p.CreatedAt >= @dailyStartUtc AND p.CreatedAt < @endUtc
                THEN p.Amount ELSE 0 END), 0) AS DailyAmount,
            COALESCE(SUM(CASE
                WHEN p.CreatedAt >= @dailyStartUtc AND p.CreatedAt < @endUtc
                     AND TRY_CAST(om.GSTPercent AS DECIMAL(10, 2)) > 0 AND payer.IsClient = 1
                THEN ROUND(p.Amount * TRY_CAST(om.GSTPercent AS DECIMAL(10, 2)) / (100.0 + TRY_CAST(om.GSTPercent AS DECIMAL(10, 2))), 2)
                ELSE 0 END), 0) AS DailyGst,

            COALESCE(SUM(CASE
                WHEN p.CreatedAt >= @mtdStartUtc AND p.CreatedAt < @endUtc
                THEN p.Amount ELSE 0 END), 0) AS MonthlyAmount,
            COALESCE(SUM(CASE
                WHEN p.CreatedAt >= @mtdStartUtc AND p.CreatedAt < @endUtc
                     AND TRY_CAST(om.GSTPercent AS DECIMAL(10, 2)) > 0 AND payer.IsClient = 1
                THEN ROUND(p.Amount * TRY_CAST(om.GSTPercent AS DECIMAL(10, 2)) / (100.0 + TRY_CAST(om.GSTPercent AS DECIMAL(10, 2))), 2)
                ELSE 0 END), 0) AS MonthlyGst,

            COALESCE(SUM(CASE
                WHEN p.CreatedAt >= @ytdStartUtc AND p.CreatedAt < @endUtc
                THEN p.Amount ELSE 0 END), 0) AS YearlyAmount,
            COALESCE(SUM(CASE
                WHEN p.CreatedAt >= @ytdStartUtc AND p.CreatedAt < @endUtc
                     AND TRY_CAST(om.GSTPercent AS DECIMAL(10, 2)) > 0 AND payer.IsClient = 1
                THEN ROUND(p.Amount * TRY_CAST(om.GSTPercent AS DECIMAL(10, 2)) / (100.0 + TRY_CAST(om.GSTPercent AS DECIMAL(10, 2))), 2)
                ELSE 0 END), 0) AS YearlyGst
        FROM PaymentTransactions p
        INNER JOIN OrganizationMaster om ON om.OrganizationID = p.OrganizationID
        ${payerDirectoryJoin}
        WHERE p.Status = 'Paid'
          AND p.CreatedAt >= @ytdStartUtc
          AND p.CreatedAt < @endUtc
          AND ISNULL(om.IsDeleted, 0) = 0
          AND TRY_CAST(om.MISStatus AS INT) = 1
        GROUP BY p.OrganizationID;
    `);

  const orgRows = result.recordsets?.[0] || [];
  const reqRows = result.recordsets?.[1] || [];
  const payRows = result.recordsets?.[2] || [];

  const reqByKey = new Map(reqRows.map((r) => [String(r.ContributorKey || '').toLowerCase(), r]));
  const payByOrgId = new Map(payRows.map((p) => [Number(p.OrganizationID), p]));

  const buildPeriodRows = (periodKey) => {
    const reqField = `${periodKey}Requests`;
    const amtField = `${periodKey}Amount`;
    const gstField = `${periodKey}Gst`;

    const rows = orgRows.map((org, idx) => {
      const orgKey = String(org.OrganizationName || '').trim().toLowerCase();
      const reqMatch = reqByKey.get(orgKey);
      const payMatch = payByOrgId.get(Number(org.OrganizationID));
      const partnerSharePercent = Number(org.PartnerSharePercent || 0);

      const totalRequest = Number(reqMatch?.[reqField] || 0);
      const totalAmount = round2(payMatch?.[amtField] || 0);
      const gstCollected = round2(payMatch?.[gstField] || 0);
      const netRevenue = round2(Math.max(0, totalAmount - gstCollected));
      const partnerShare = partnerSharePercent > 0
        ? round2((netRevenue * partnerSharePercent) / 100)
        : 0;

      return {
        srNo: idx + 1,
        organizationId: Number(org.OrganizationID),
        contributorName: org.OrganizationName,
        gstPercent: Number(org.GSTPercent || 0),
        partnerSharePercent,
        totalRequest,
        totalAmount,
        gstCollected,
        netRevenue,
        partnerShare
      };
    });

    const totals = rows.reduce(
      (acc, row) => ({
        totalRequest: acc.totalRequest + row.totalRequest,
        totalAmount: round2(acc.totalAmount + row.totalAmount),
        gstCollected: round2(acc.gstCollected + row.gstCollected),
        netRevenue: round2(acc.netRevenue + row.netRevenue),
        partnerShare: round2(acc.partnerShare + row.partnerShare)
      }),
      { totalRequest: 0, totalAmount: 0, gstCollected: 0, netRevenue: 0, partnerShare: 0 }
    );

    return { rows, totals };
  };

  return {
    windows,
    daily: buildPeriodRows('Daily'),
    monthly: buildPeriodRows('Monthly'),
    yearly: buildPeriodRows('Yearly')
  };
};

// ============================================================================
// Professional MIS HTML & Plain-Text Email Builders
// ============================================================================

const renderSummaryPillCard = ({ badge, badgeBg, badgeColor, title, amount, requests, rangeLabel }) => `
<td width="33.33%" valign="top" class="summary-cell" style="padding: 5px;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #e2e8f0; border-top: 3px solid ${badgeColor}; border-radius: 12px;">
    <tr>
      <td style="padding: 13px 14px;">
        <span style="display: inline-block; background-color: ${badgeBg}; color: ${badgeColor}; font-size: 9px; font-weight: 800; letter-spacing: 0.8px; text-transform: uppercase; padding: 3px 8px; border-radius: 9999px;">
          ${escapeHtml(badge)}
        </span>
        <div style="font-size: 11px; font-weight: 700; color: #64748b; margin-top: 8px;">
          ${escapeHtml(title)}
        </div>
        <div style="font-size: 18px; font-weight: 800; color: #0f172a; margin-top: 3px; letter-spacing: -0.3px;">
          ${escapeHtml(formatCurrency(amount))}
        </div>
        <div style="font-size: 11px; font-weight: 600; color: #0d9488; margin-top: 4px;">
          ${escapeHtml(formatCount(requests))} Requests
        </div>
        <div style="font-size: 9.5px; color: #94a3b8; margin-top: 4px;">
          ${escapeHtml(rangeLabel)}
        </div>
      </td>
    </tr>
  </table>
</td>`;

const renderMisTableSection = ({
  sectionTitle,
  rangeLabel,
  badgeText,
  accentColor,
  badgeBg,
  badgeColor,
  dataset
}) => {
  const { rows, totals } = dataset;

  const bodyRowsHtml = rows.length
    ? rows.map((row, idx) => {
      const bg = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
      const shareTag = row.partnerSharePercent > 0
        ? `<span style="display: inline-block; margin-left: 4px; font-size: 9px; font-weight: 700; color: #6d28d9; background-color: #f5f3ff; border: 1px solid #ddd6fe; border-radius: 9999px; padding: 1px 6px;">${row.partnerSharePercent}%</span>`
        : '';

      return `
            <tr style="background-color: ${bg};">
              <td align="center" style="padding: 10px 10px; border-bottom: 1px solid #e2e8f0; font-size: 12px; font-weight: 700; color: #64748b;">
                ${row.srNo}
              </td>
              <td align="left" style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; font-size: 12.5px; font-weight: 700; color: #0f172a;">
                ${escapeHtml(row.contributorName)}
              </td>
              <td align="right" style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; font-size: 12.5px; font-weight: 700; color: #334155;">
                ${escapeHtml(formatCount(row.totalRequest))}
              </td>
              <td align="right" style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; font-size: 12.5px; font-weight: 700; color: #047857; white-space: nowrap;">
                ${escapeHtml(formatCurrency(row.totalAmount))}
              </td>
              <td align="right" style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; font-size: 12px; font-weight: 600; color: #475569; white-space: nowrap;">
                ${escapeHtml(formatCurrency(row.gstCollected))}
              </td>
              <td align="right" style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; font-size: 12px; font-weight: 700; color: #5b21b6; white-space: nowrap;">
                ${escapeHtml(formatCurrency(row.partnerShare))}${shareTag}
              </td>
            </tr>`;
    }).join('')
    : `
        <tr>
          <td colspan="6" align="center" style="padding: 18px; font-size: 12px; color: #94a3b8;">
            No active MIS organizations configured.
          </td>
        </tr>`;

  return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #cbd5e1; border-top: 4px solid ${accentColor}; border-radius: 14px; overflow: hidden; margin-top: 16px;">
      <tr>
        <td style="padding: 14px 18px; background-color: #f8fafc; border-bottom: 1px solid #e2e8f0;">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
            <tr>
              <td align="left" valign="middle">
                <span style="display: inline-block; background-color: ${badgeBg}; color: ${badgeColor}; font-size: 9px; font-weight: 800; letter-spacing: 0.8px; text-transform: uppercase; padding: 3px 9px; border-radius: 9999px; margin-bottom: 4px;">
                  ${escapeHtml(badgeText)}
                </span>
                <div style="font-size: 15px; font-weight: 800; color: #0f172a; letter-spacing: -0.2px;">
                  ${escapeHtml(sectionTitle)}
                </div>
              </td>
              <td align="right" valign="middle">
                <span style="display: inline-block; background-color: #ffffff; border: 1px solid #cbd5e1; color: #334155; font-size: 10.5px; font-weight: 700; padding: 4px 10px; border-radius: 8px; white-space: nowrap;">
                  ${escapeHtml(rangeLabel)}
                </span>
              </td>
            </tr>
          </table>
        </td>
      </tr>
      <tr>
        <td style="padding: 0;">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="border-collapse: collapse;">
            <thead>
              <tr style="background-color: #031f30;">
                <th align="center" width="7%" style="padding: 10px 8px; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; color: #e2e8f0; border-bottom: 1px solid #0f172a;">
                  Sr. #
                </th>
                <th align="left" width="27%" style="padding: 10px 12px; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; color: #e2e8f0; border-bottom: 1px solid #0f172a;">
                  Contributor Name
                </th>
                <th align="right" width="14%" style="padding: 10px 12px; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; color: #e2e8f0; border-bottom: 1px solid #0f172a;">
                  Total Request
                </th>
                <th align="right" width="18%" style="padding: 10px 12px; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; color: #e2e8f0; border-bottom: 1px solid #0f172a;">
                  Total Amount
                </th>
                <th align="right" width="17%" style="padding: 10px 12px; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; color: #e2e8f0; border-bottom: 1px solid #0f172a;">
                  GST Collected
                </th>
                <th align="right" width="17%" style="padding: 10px 12px; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; color: #e2e8f0; border-bottom: 1px solid #0f172a;">
                  Partner Share
                </th>
              </tr>
            </thead>
            <tbody>
              ${bodyRowsHtml}
              <tr style="background-color: #f1f5f9;">
                <td colspan="2" align="left" style="padding: 11px 12px; border-top: 2px solid #cbd5e1; font-size: 12px; font-weight: 800; color: #0f172a; text-transform: uppercase; letter-spacing: 0.4px;">
                  Total
                </td>
                <td align="right" style="padding: 11px 12px; border-top: 2px solid #cbd5e1; font-size: 12.5px; font-weight: 800; color: #0f172a;">
                  ${escapeHtml(formatCount(totals.totalRequest))}
                </td>
                <td align="right" style="padding: 11px 12px; border-top: 2px solid #cbd5e1; font-size: 12.5px; font-weight: 800; color: #047857; white-space: nowrap;">
                  ${escapeHtml(formatCurrency(totals.totalAmount))}
                </td>
                <td align="right" style="padding: 11px 12px; border-top: 2px solid #cbd5e1; font-size: 12.5px; font-weight: 800; color: #334155; white-space: nowrap;">
                  ${escapeHtml(formatCurrency(totals.gstCollected))}
                </td>
                <td align="right" style="padding: 11px 12px; border-top: 2px solid #cbd5e1; font-size: 12.5px; font-weight: 800; color: #5b21b6; white-space: nowrap;">
                  ${escapeHtml(formatCurrency(totals.partnerShare))}
                </td>
              </tr>
            </tbody>
          </table>
        </td>
      </tr>
    </table>`;
};

export const buildDailyMisWorktrialEmailHtml = ({ stats, generatedAt, cidPrefix = 'cid:' }) => {
  const { windows, daily, monthly, yearly } = stats;
  const currentYear = new Date().getFullYear();

  return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="en" style="background-color: #f1f5f9;">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="x-apple-disable-message-reformatting" />
  <title>WorkTrail - Daily MIS  Report</title>
  <style type="text/css">
    body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
    img { -ms-interpolation-mode: bicubic; border: 0; outline: none; text-decoration: none; }
    body { margin: 0; padding: 0; width: 100% !important; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
    @media only screen and (max-width: 680px) {
      .email-container { width: 100% !important; max-width: 100% !important; }
      .summary-cell { display: block !important; width: 100% !important; box-sizing: border-box !important; }
      .mobile-pad { padding-left: 12px !important; padding-right: 12px !important; }
    }
  </style>
</head>
<body style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">

  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f1f5f9; padding: 20px 0;">
    <tr>
      <td align="center" style="padding: 0 10px;">
        <!--[if (gte mso 9)|(IE)]>
        <table role="presentation" align="center" border="0" cellspacing="0" cellpadding="0" width="720"><tr><td>
        <![endif]-->

        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" class="email-container" style="max-width: 720px; margin: 0 auto; background-color: #f8fafc; border-radius: 18px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.08);">

          <!-- TOP BRAND BAR -->
          <tr>
            <td align="center" background="${cidPrefix}Banner.png" style="background-color: #031f30; background-image: url('${cidPrefix}Banner.png'); background-position: center; background-repeat: no-repeat; background-size: cover; padding: 14px 20px;">
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                <tr>
                  <td align="left" valign="middle" width="105" style="padding-right: 10px;">
                    <img src="${cidPrefix}logo_w.png" width="94" alt="Securitas" style="display: block; width: 94px; height: auto;" />
                  </td>
                  <td align="left" valign="middle">
                    <div style="font-size: 16px; font-weight: 800; color: #ffffff; letter-spacing: -0.2px; line-height: 20px;">
                      Work<span style="color: #10b981;">Trail</span> Daily Revenue MIS
                    </div>
                  </td>

                </tr>
              </table>
            </td>
          </tr>

          <!-- CONTENT AREA -->
          <tr>
            <td style="padding: 20px 20px 18px 20px;" class="mobile-pad">

              <!-- QUICK EXECUTIVE SUMMARY STRIP -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin: 0 -5px;">
                <tr>
                  ${renderSummaryPillCard({
    badge: 'Daily',
    badgeBg: '#ecfdf5',
    badgeColor: '#059669',
    title: 'Yesterday Paid Revenue',
    amount: daily.totals.totalAmount,
    requests: daily.totals.totalRequest,
    rangeLabel: windows.daily.rangeLabel
  })}
                  ${renderSummaryPillCard({
    badge: 'Monthly (MTD)',
    badgeBg: '#eff6ff',
    badgeColor: '#2563eb',
    title: 'Month-to-Date Paid Revenue',
    amount: monthly.totals.totalAmount,
    requests: monthly.totals.totalRequest,
    rangeLabel: windows.monthly.rangeLabel
  })}
                  ${renderSummaryPillCard({
    badge: 'Yearly (YTD)',
    badgeBg: '#f5f3ff',
    badgeColor: '#7c3aed',
    title: 'Year-to-Date Paid Revenue',
    amount: yearly.totals.totalAmount,
    requests: yearly.totals.totalRequest,
    rangeLabel: windows.yearly.rangeLabel
  })}
                </tr>
              </table>

              <!-- TABLE 1: DAILY -->
              ${renderMisTableSection({
    sectionTitle: windows.daily.title,
    rangeLabel: windows.daily.rangeLabel,
    badgeText: 'Daily MIS',
    accentColor: '#10b981',
    badgeBg: '#ecfdf5',
    badgeColor: '#047857',
    dataset: daily
  })}

              <!-- TABLE 2: MONTHLY (MTD) -->
              ${renderMisTableSection({
    sectionTitle: windows.monthly.title,
    rangeLabel: windows.monthly.rangeLabel,
    badgeText: 'Month-to-Date MIS',
    accentColor: '#0284c7',
    badgeBg: '#f0f9ff',
    badgeColor: '#0369a1',
    dataset: monthly
  })}

              <!-- TABLE 3: YEARLY (YTD) -->
              ${renderMisTableSection({
    sectionTitle: windows.yearly.title,
    rangeLabel: windows.yearly.rangeLabel,
    badgeText: 'Year-to-Date MIS',
    accentColor: '#6d28d9',
    badgeBg: '#f5f3ff',
    badgeColor: '#5b21b6',
    dataset: yearly
  })}

            </td>
          </tr>

          <!-- WALSONS SUB-BRANDING & FOOTER -->
          <tr>
            <td align="center" style="padding: 8px 20px 6px 20px; text-align: center;">
              <p style="margin: 0 0 4px 0; color: #64748b; font-size: 10px; font-weight: 700; letter-spacing: 0.8px; text-transform: uppercase;">
                WALSONS WORKTRAIL VERIFICATION NETWORK
              </p>
              <p style="margin: 0; color: #94a3b8; font-size: 10px; line-height: 15px;">
                Daily MIS Worktrail Report &bull; &copy; ${currentYear} Worktrail Technologies &bull; Powered by Walsons Group.
              </p>
            </td>
          </tr>

          <tr>
            <td align="center" style="padding: 6px 20px 10px 20px;">
              <img src="${cidPrefix}walson-h.png" width="135" alt="Walsons Building Faith" style="display: block; width: 135px; height: auto; margin: 0 auto;" />
            </td>
          </tr>

          <tr>
            <td align="center" style="line-height: 0; font-size: 0; padding: 0;">
              <img src="${cidPrefix}Pattern.png" width="720" alt="Pattern" style="display: block; width: 100%; max-width: 720px; max-height: 36px; object-fit: cover;" />
            </td>
          </tr>

          <tr>
            <td style="background-color: #011627; padding: 18px 22px; text-align: center;">
              <p style="margin: 0 0 8px 0; color: #ef4444; font-size: 13px; font-weight: 800; letter-spacing: 0.3px;">
                Making Workplaces Safer!
              </p>
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="center" style="margin: 0 auto 8px auto;">
                <tr>
                  <td align="center" style="padding: 0 10px;">
                    <img src="${cidPrefix}Email-icon.png" width="13" height="13" alt="Email" style="display: inline-block; vertical-align: middle; margin-right: 5px;" />
                    <a href="mailto:worktrail.support@securitas-india.com" style="color: #ffffff; font-size: 11px; text-decoration: none; vertical-align: middle;">worktrail.support@securitas-india.com</a>
                  </td>
                  <td align="center" style="padding: 0 10px;">
                    <img src="${cidPrefix}Phone.png" width="13" height="13" alt="Phone" style="display: inline-block; vertical-align: middle; margin-right: 5px;" />
                    <a href="tel:+918527256769" style="color: #ffffff; font-size: 11px; text-decoration: none; vertical-align: middle;">+91 8527 256 769</a>
                  </td>
                </tr>
              </table>
              <p style="margin: 0; color: #94a3b8; font-size: 8px; line-height: 12px; font-style: italic; max-width: 560px; margin-left: auto; margin-right: auto;">
                Confidentiality Notice: This Daily MIS Worktrail digest contains confidential operational and financial statistics intended solely for authorized recipients.
              </p>
            </td>
          </tr>

        </table>

        <!--[if (gte mso 9)|(IE)]>
        </td></tr></table>
        <![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;
};

const formatPeriodPlainText = (title, rangeLabel, dataset) => {
  const header = `${title} (${rangeLabel})`;
  const lines = dataset.rows.map(
    (r) => `  ${r.srNo}. ${r.contributorName} | Req: ${r.totalRequest} | Amt: ${formatCurrency(r.totalAmount)} | GST: ${formatCurrency(r.gstCollected)} | Partner Share: ${formatCurrency(r.partnerShare)}`
  );
  const t = dataset.totals;
  lines.push(
    `  TOTAL | Req: ${t.totalRequest} | Amt: ${formatCurrency(t.totalAmount)} | GST: ${formatCurrency(t.gstCollected)} | Partner Share: ${formatCurrency(t.partnerShare)}`
  );
  return `${header}\n${lines.join('\n')}`;
};

export const buildDailyMisWorktrialPlainText = ({ stats, generatedAt }) => {
  const { windows, daily, monthly, yearly } = stats;
  return [
    'DAILY MIS WORKTRAIL REPORT',
    `As Of: ${windows.daily.rangeLabel} (IST)`,
    `Generated: ${generatedAt}`,
    '',
    formatPeriodPlainText(windows.daily.title, windows.daily.rangeLabel, daily),
    '',
    formatPeriodPlainText(windows.monthly.title, windows.monthly.rangeLabel, monthly),
    '',
    formatPeriodPlainText(windows.yearly.title, windows.yearly.rangeLabel, yearly)
  ].join('\n');
};

/**
 * Generates and sends the Daily MIS Worktrial email.
 * Defaults To, CC, and BCC to the configured Daily MIS distribution lists.
 */
export const sendDailyMisWorktrialEmail = async (emailOrOptions = {}, maybeOptions = {}) => {
  const options = typeof emailOrOptions === 'object' && emailOrOptions !== null && !Array.isArray(emailOrOptions)
    ? emailOrOptions
    : { ...maybeOptions, email: emailOrOptions };

  const rawEmail = options.email ?? options.to ?? options.Email ?? process.env.DAILY_MIS_RECIPIENTS ?? DEFAULT_DAILY_MIS_RECIPIENTS;
  const recipients = normalizeRecipients(rawEmail);
  if (recipients.length === 0) {
    throw new Error('A valid recipient email address is required.');
  }

  const rawCc = options.cc ?? options.CC ?? process.env.DAILY_MIS_CC ?? DEFAULT_DAILY_MIS_CC;
  const ccRecipients = normalizeRecipients(rawCc);

  const rawBcc = options.bcc ?? options.BCC ?? process.env.DAILY_MIS_BCC ?? DEFAULT_DAILY_MIS_BCC;
  const bccRecipients = normalizeRecipients(rawBcc);

  const { SMTP_SERVER, SMTP_PORT, SMTP_USER_NAME, SMTP_PASSWORD } = process.env;
  if (!SMTP_SERVER || !SMTP_USER_NAME || !SMTP_PASSWORD) {
    throw new Error('SMTP email configuration is incomplete.');
  }

  const stats = await fetchDailyMisWorktrialStats(options.referenceDate ?? null);
  const generatedAt = new Date().toLocaleString('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata'
  });

  const html = buildDailyMisWorktrialEmailHtml({ stats, generatedAt, cidPrefix: 'cid:' });
  const text = buildDailyMisWorktrialPlainText({ stats, generatedAt });

  const port = Number(SMTP_PORT) || 587;
  const mailTransport = nodemailer.createTransport({
    host: SMTP_SERVER,
    port,
    secure: port === 465,
    auth: { user: SMTP_USER_NAME, pass: SMTP_PASSWORD }
  });

  const subject = options.subject || `WorkTrail - Daily MIS  – ${stats.windows.daily.rangeLabel}`;

  const info = await mailTransport.sendMail({
    from: `"WorkTrail - Daily MIS" <${SMTP_USER_NAME}>`,
    to: recipients,
    ...(ccRecipients.length > 0 ? { cc: ccRecipients } : {}),
    ...(bccRecipients.length > 0 ? { bcc: bccRecipients } : {}),
    subject,
    text,
    html,
    attachments: getBrandAttachments()
  });

  return {
    sent: true,
    recipients,
    cc: ccRecipients,
    bcc: bccRecipients,
    messageId: info.messageId,
    subject,
    windows: stats.windows,
    stats: {
      daily: stats.daily,
      monthly: stats.monthly,
      yearly: stats.yearly
    }
  };
};

export default sendDailyMisWorktrialEmail;
