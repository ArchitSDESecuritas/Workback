import nodemailer from 'nodemailer';
import path from 'path';
import fs from 'fs';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { sql, pool, poolConnect } from '../DatabaseConfig/DB.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const escapeHtml = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (character) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[character]);

const isValidDate = (value) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return false;
    }
    const parsedDate = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === value;
};

const toLocalDateString = (date) => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

const formatCurrency = (value, currency = 'INR') =>
    new Intl.NumberFormat('en-IN', {
        style: 'currency',
        currency,
        maximumFractionDigits: 2
    }).format(Number(value) || 0);

const formatCompactRupee = (value) => {
    const num = Number(value) || 0;
    if (num >= 100000) return `₹${(num / 100000).toFixed(1)}L`;
    if (num >= 1000) return `₹${(num / 1000).toFixed(0)}k`;
    return `₹${Math.round(num)}`;
};

const formatCount = (value) => {
    const num = Number(value) || 0;
    return num < 10 && num >= 0 ? String(num).padStart(2, '0') : num.toLocaleString('en-IN');
};

const formatDateShort = (value) => {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

const formatDayMonth = (value) => {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value).slice(5, 10);
    return date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
};

// ============================================================================
// Pure-Node Zero-Dependency PNG Chart Generators (CID-embedded for Email)
// ============================================================================

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c >>> 0;
    }
    return table;
})();

const crc32 = (buffer) => {
    let crc = 0xffffffff;
    for (let i = 0; i < buffer.length; i++) {
        crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
};

const pngChunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcInput = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
};

const encodeRgbaPng = (width, height, rgba) => {
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const stride = width * 4;
    const raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) {
        const rowStart = y * (stride + 1);
        raw[rowStart] = 0; // filter type 0
        rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
    }

    const compressed = zlib.deflateSync(raw, { level: 6 });

    return Buffer.concat([
        signature,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', compressed),
        pngChunk('IEND', Buffer.alloc(0))
    ]);
};

const blendPixel = (rgba, width, height, x, y, r, g, b, alpha) => {
    if (x < 0 || x >= width || y < 0 || y >= height || alpha <= 0) return;
    const idx = (y * width + x) * 4;
    const a = Math.min(1, Math.max(0, alpha));
    const inv = 1 - a;
    rgba[idx] = Math.round(rgba[idx] * inv + r * a);
    rgba[idx + 1] = Math.round(rgba[idx + 1] * inv + g * a);
    rgba[idx + 2] = Math.round(rgba[idx + 2] * inv + b * a);
    rgba[idx + 3] = 255;
};

const distToSegment = (px, py, x1, y1, x2, y2) => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(px - x1, py - y1);
    const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
};

/**
 * Supersampled 4x4 anti-aliased Donut Chart PNG generator
 */
export const generateDonutChartPng = (segments, size = 190) => {
    const rgba = Buffer.alloc(size * size * 4, 255);
    const cx = size / 2;
    const cy = size / 2;
    const rIn = size * 0.30;
    const rOut = size * 0.45;

    const validSegs = (segments || []).filter((s) => Number(s.value) > 0);
    const total = validSegs.reduce((acc, s) => acc + Number(s.value), 0);

    // Precompute angle arcs starting from 12 o'clock (-PI/2) clockwise
    const arcs = [];
    if (total > 0) {
        const gapRad = validSegs.length > 1 ? 0.035 : 0;
        const usableRad = Math.max(0.1, Math.PI * 2 - gapRad * validSegs.length);
        let cursor = 0;
        for (const seg of validSegs) {
            const span = (Number(seg.value) / total) * usableRad;
            arcs.push({
                start: cursor,
                end: cursor + span,
                color: seg.color
            });
            cursor += span + gapRad;
        }
    }

    const subSamples = 4;
    const invSamples = 1 / (subSamples * subSamples);

    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            let rSum = 0;
            let gSum = 0;
            let bSum = 0;

            for (let sy = 0; sy < subSamples; sy++) {
                for (let sx = 0; sx < subSamples; sx++) {
                    const px = x + (sx + 0.5) / subSamples;
                    const py = y + (sy + 0.5) / subSamples;
                    const dx = px - cx;
                    const dy = py - cy;
                    const dist = Math.hypot(dx, dy);

                    if (dist >= rIn && dist <= rOut) {
                        if (arcs.length === 0) {
                            rSum += 241;
                            gSum += 245;
                            bSum += 249;
                        } else {
                            // Angle clockwise from top (12 o'clock) in [0, 2*PI)
                            let angle = Math.atan2(dy, dx) + Math.PI / 2;
                            if (angle < 0) angle += Math.PI * 2;

                            let matched = null;
                            for (const arc of arcs) {
                                if (angle >= arc.start && angle <= arc.end) {
                                    matched = arc.color;
                                    break;
                                }
                            }
                            if (matched) {
                                rSum += matched[0];
                                gSum += matched[1];
                                bSum += matched[2];
                            } else {
                                rSum += 255;
                                gSum += 255;
                                bSum += 255;
                            }
                        }
                    } else {
                        rSum += 255;
                        gSum += 255;
                        bSum += 255;
                    }
                }
            }

            const idx = (y * size + x) * 4;
            rgba[idx] = Math.round(rSum * invSamples);
            rgba[idx + 1] = Math.round(gSum * invSamples);
            rgba[idx + 2] = Math.round(bSum * invSamples);
            rgba[idx + 3] = 255;
        }
    }

    return encodeRgbaPng(size, size, rgba);
};

/**
 * Anti-aliased Teal Area Chart PNG generator matching ManagementDashboard's "Paid revenue trend"
 */
export const generateAreaChartPng = (values, width = 560, height = 180) => {
    const rgba = Buffer.alloc(width * height * 4, 255);
    const padL = 14;
    const padR = 14;
    const padT = 16;
    const padB = 14;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;
    const baseY = padT + plotH;

    // Horizontal grid lines (#eef2f6)
    for (let i = 0; i < 4; i++) {
        const gy = Math.round(padT + (plotH * i) / 3);
        const isBase = i === 3;
        const [gr, gg, gb] = isBase ? [203, 213, 225] : [238, 242, 246];
        for (let x = padL; x <= width - padR; x++) {
            blendPixel(rgba, width, height, x, gy, gr, gg, gb, 1);
        }
    }

    const series = Array.isArray(values) && values.length > 0 ? values.map((v) => Number(v) || 0) : [0, 0];
    const normalized = series.length === 1 ? [series[0], series[0]] : series;
    const maxVal = Math.max(...normalized, 1);

    const pts = normalized.map((val, i) => ({
        x: padL + (i / (normalized.length - 1)) * plotW,
        y: baseY - (val / maxVal) * (plotH - 6)
    }));

    // Gradient area fill (#0d9488 from 0.28 alpha down to 0.03)
    const strokeR = 13;
    const strokeG = 148;
    const strokeB = 136;

    for (let x = Math.floor(padL); x <= Math.ceil(width - padR); x++) {
        // Find segment for x
        let segIdx = 0;
        while (segIdx < pts.length - 2 && x > pts[segIdx + 1].x) {
            segIdx++;
        }
        const p1 = pts[segIdx];
        const p2 = pts[segIdx + 1];
        const dx = p2.x - p1.x;
        const t = dx > 0 ? Math.max(0, Math.min(1, (x - p1.x) / dx)) : 0;
        const yCurve = p1.y + (p2.y - p1.y) * t;

        for (let y = Math.ceil(yCurve); y < baseY; y++) {
            const frac = (y - yCurve) / Math.max(1, baseY - yCurve);
            const alpha = 0.28 * (1 - frac) + 0.03 * frac;
            blendPixel(rgba, width, height, x, y, strokeR, strokeG, strokeB, alpha);
        }
    }

    // Anti-aliased line stroke (thickness 2.4px)
    const halfStroke = 1.3;
    for (let i = 0; i < pts.length - 1; i++) {
        const p1 = pts[i];
        const p2 = pts[i + 1];
        const minX = Math.max(0, Math.floor(Math.min(p1.x, p2.x) - 3));
        const maxX = Math.min(width - 1, Math.ceil(Math.max(p1.x, p2.x) + 3));
        const minY = Math.max(0, Math.floor(Math.min(p1.y, p2.y) - 3));
        const maxY = Math.min(height - 1, Math.ceil(Math.max(p1.y, p2.y) + 3));

        for (let y = minY; y <= maxY; y++) {
            for (let x = minX; x <= maxX; x++) {
                const d = distToSegment(x + 0.5, y + 0.5, p1.x, p1.y, p2.x, p2.y);
                if (d < halfStroke + 1) {
                    const alpha = Math.max(0, Math.min(1, halfStroke + 0.6 - d));
                    blendPixel(rgba, width, height, x, y, strokeR, strokeG, strokeB, alpha);
                }
            }
        }
    }

    // Data point dots (when <= 35 points)
    if (pts.length <= 35) {
        const dotR = 3.2;
        for (const p of pts) {
            const minX = Math.max(0, Math.floor(p.x - dotR - 2));
            const maxX = Math.min(width - 1, Math.ceil(p.x + dotR + 2));
            const minY = Math.max(0, Math.floor(p.y - dotR - 2));
            const maxY = Math.min(height - 1, Math.ceil(p.y + dotR + 2));
            for (let y = minY; y <= maxY; y++) {
                for (let x = minX; x <= maxX; x++) {
                    const d = Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y);
                    if (d <= dotR + 1.2) {
                        if (d <= 1.4) {
                            blendPixel(rgba, width, height, x, y, 255, 255, 255, 1);
                        } else {
                            const alpha = Math.max(0, Math.min(1, dotR + 0.6 - d));
                            blendPixel(rgba, width, height, x, y, strokeR, strokeG, strokeB, alpha);
                        }
                    }
                }
            }
        }
    }

    return encodeRgbaPng(width, height, rgba);
};

export const buildDashboardChartAttachments = (superadminStats, financeStats) => {
    const sa = normalizeSuperadminStats(superadminStats);
    const fin = normalizeFinanceStats(financeStats);

    const complianceDonutPng = generateDonutChartPng([
        { value: sa.caseResponded, color: [16, 185, 129] }, // #10B981
        { value: sa.casePending, color: [245, 158, 11] },   // #F59E0B
        { value: sa.caseRejected, color: [239, 68, 68] }    // #EF4444
    ], 176);

    const statusDonutPng = generateDonutChartPng(
        fin.statusBreakdown.map((item) => {
            const st = String(item.Status || '').toLowerCase();
            const color = st === 'paid'
                ? [16, 185, 129]  // #10b981
                : st === 'failed'
                    ? [244, 63, 94] // #f43f5e
                    : [245, 158, 11]; // #f59e0b
            return { value: Number(item.TransactionCount || 0), color };
        }),
        176
    );

    const dailyAsc = [...fin.daily].sort((a, b) =>
        new Date(a.TransactionDate).getTime() - new Date(b.TransactionDate).getTime()
    );
    const areaValues = dailyAsc.map((d) => Number(d.PaidAmount || 0));
    const revenueAreaPng = generateAreaChartPng(areaValues, 560, 175);

    return [
        { filename: 'chart-compliance-donut.png', content: complianceDonutPng, cid: 'chart-compliance-donut.png' },
        { filename: 'chart-status-donut.png', content: statusDonutPng, cid: 'chart-status-donut.png' },
        { filename: 'chart-revenue-area.png', content: revenueAreaPng, cid: 'chart-revenue-area.png' }
    ];
};

const getEmailAttachments = (chartAttachments = []) => {
    const assetNames = [
        'Banner.png',
        'logo_w.png',
        'Shield-12th-Oct.png',
        'walson-h.png',
        'Pattern.png',
        'Email-icon.png',
        'Phone.png'
    ];

    const brandAttachments = assetNames
        .map((name) => {
            const filePath = path.join(__dirname, name);
            return fs.existsSync(filePath)
                ? { filename: name, path: filePath, cid: name }
                : null;
        })
        .filter(Boolean);

    return [...brandAttachments, ...chartAttachments];
};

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

// ============================================================================
// Database Queries (Superadmin + Finance Dashboard Parity)
// ============================================================================

export const fetchSuperadminDashboardStats = async (fromDate = null, toDate = null) => {
    await poolConnect;

    const statsRequest = pool.request();
    const statsResult = await statsRequest.query(`
        SELECT
            COUNT(*) AS TotalCases,
            SUM(CASE WHEN Status = 'Pending' AND DownloadStatus IS NULL THEN 1 ELSE 0 END) AS CasePending,
            SUM(CASE WHEN Status IN ('InProgress', 'Approved') THEN 1 ELSE 0 END) AS CaseResponded,
            SUM(CASE WHEN Status = 'Rejected' THEN 1 ELSE 0 END) AS CaseRejected,
            SUM(CASE WHEN Status IN ('Approved', 'Rejected') AND DownloadStatus = 1 THEN 1 ELSE 0 END) AS RequestsPending,
            SUM(CASE WHEN Status = 'Downloaded' THEN 1 ELSE 0 END) AS RequestsResponded
        FROM WorktrailclientData;
    `);

    const row = statsResult.recordset?.[0] || {};
    const stats = {
        totalCases: Number(row.TotalCases || 0),
        casePending: Number(row.CasePending || 0),
        caseResponded: Number(row.CaseResponded || 0),
        caseRejected: Number(row.CaseRejected || 0),
        requestsPending: Number(row.RequestsPending || 0),
        requestsResponded: Number(row.RequestsResponded || 0)
    };

    const telemetryRequest = pool.request();
    telemetryRequest.input('fromDate', sql.Date, fromDate ? new Date(`${fromDate}T00:00:00.000Z`) : null);
    telemetryRequest.input('toDate', sql.Date, toDate ? new Date(`${toDate}T00:00:00.000Z`) : null);

    const telemetryResult = await telemetryRequest.query(`
        SELECT
            CAST(CreatedAt AS DATE) AS CaseDate,
            COUNT(CASE WHEN Status = 'Downloaded' THEN 1 END) AS CompletedCases,
            COUNT(CASE WHEN Status <> 'Downloaded' THEN 1 END) AS LoggedCases
        FROM WorktrailclientData
        WHERE (@fromDate IS NULL OR CreatedAt >= @fromDate)
          AND (@toDate IS NULL OR CreatedAt < DATEADD(day, 1, @toDate))
        GROUP BY CAST(CreatedAt AS DATE)
        ORDER BY CaseDate ASC;

        SELECT
            CAST(CreatedAt AS DATE) AS PaymentDate,
            COUNT(*) AS TotalTransactions,
            COALESCE(SUM(Amount), 0) AS TotalAmount
        FROM PaymentTransactions
        WHERE Status = 'Paid'
          AND (@fromDate IS NULL OR CreatedAt >= @fromDate)
          AND (@toDate IS NULL OR CreatedAt < DATEADD(day, 1, @toDate))
        GROUP BY CAST(CreatedAt AS DATE)
        ORDER BY PaymentDate ASC;
    `);

    const progressionSeries = (telemetryResult.recordsets?.[0] || []).map((item) => ({
        label: item.CaseDate ? formatDayMonth(item.CaseDate) : '—',
        date: item.CaseDate,
        logged: Number(item.LoggedCases || 0),
        completed: Number(item.CompletedCases || 0)
    }));

    const paymentSeries = (telemetryResult.recordsets?.[1] || []).map((item) => ({
        label: item.PaymentDate ? formatDayMonth(item.PaymentDate) : '—',
        date: item.PaymentDate,
        count: Number(item.TotalTransactions || 0),
        revenue: Number(item.TotalAmount || 0)
    }));

    const loggedCases = progressionSeries.reduce((sum, p) => sum + p.logged, 0);
    const completedCases = progressionSeries.reduce((sum, p) => sum + p.completed, 0);
    const totalOrders = paymentSeries.reduce((sum, p) => sum + p.count, 0);
    const periodVolume = paymentSeries.reduce((sum, p) => sum + p.revenue, 0);

    return {
        ...stats,
        progressionSeries,
        paymentSeries,
        progression: {
            loggedCases,
            completedCases
        },
        telemetry: {
            periodVolume,
            totalOrders,
            avgTicket: totalOrders > 0 ? Math.round(periodVolume / totalOrders) : 0
        }
    };
};

export const fetchFinanceDashboardStats = async (fromDate = null, toDate = null) => {
    await poolConnect;
    const request = pool.request();
    request.input('fromDate', sql.Date, fromDate ? new Date(`${fromDate}T00:00:00.000Z`) : null);
    request.input('toDate', sql.Date, toDate ? new Date(`${toDate}T00:00:00.000Z`) : null);

    const payerDirectoryJoin = `
        LEFT JOIN (
            SELECT
                LOWER(LTRIM(RTRIM(EmailID))) AS NormalizedEmail,
                MAX(NULLIF(LTRIM(RTRIM(CompanyName)), '')) AS CompanyName,
                MAX(CASE WHEN LOWER(LTRIM(RTRIM(Usertype))) = 'client' THEN 1 ELSE 0 END) AS IsClient
            FROM Worktrialusers
            WHERE activestatus = 1
              AND LOWER(LTRIM(RTRIM(Usertype))) IN ('client', 'internalclient')
              AND EmailID IS NOT NULL
            GROUP BY LOWER(LTRIM(RTRIM(EmailID)))
        ) payer ON payer.NormalizedEmail = LOWER(LTRIM(RTRIM(p.Email)))
    `;

    const result = await request.query(`
        SELECT
            COUNT(*) AS TotalTransactions,
            SUM(CASE WHEN p.Status = 'Paid' THEN 1 ELSE 0 END) AS PaidTransactions,
            SUM(CASE WHEN p.Status = 'Created' THEN 1 ELSE 0 END) AS PendingTransactions,
            SUM(CASE WHEN p.Status = 'Failed' THEN 1 ELSE 0 END) AS FailedTransactions,
            COALESCE(SUM(CASE WHEN p.Status = 'Paid' THEN p.Amount ELSE 0 END), 0) AS PaidAmount,
            COALESCE(SUM(CASE WHEN p.Status = 'Paid' AND om.GSTPercent > 0
                AND payer.IsClient = 1
                THEN ROUND(p.Amount * om.GSTPercent / (100.0 + om.GSTPercent), 2) ELSE 0 END), 0) AS GstAmount,
            COALESCE(SUM(CASE WHEN p.Status = 'Paid'
                THEN p.Amount - CASE WHEN om.GSTPercent > 0
                    AND payer.IsClient = 1
                    THEN ROUND(p.Amount * om.GSTPercent / (100.0 + om.GSTPercent), 2) ELSE 0 END
                ELSE 0 END), 0) AS ActualAmount
        FROM PaymentTransactions p
        LEFT JOIN OrganizationMaster om ON om.OrganizationID = p.OrganizationID
        ${payerDirectoryJoin}
        WHERE (@fromDate IS NULL OR p.CreatedAt >= @fromDate)
          AND (@toDate IS NULL OR p.CreatedAt < DATEADD(day, 1, @toDate));

        SELECT
            CAST(p.CreatedAt AS DATE) AS TransactionDate,
            COUNT(*) AS TransactionCount,
            SUM(CASE WHEN p.Status = 'Paid' THEN 1 ELSE 0 END) AS PaidCount,
            SUM(CASE WHEN p.Status <> 'Paid' THEN 1 ELSE 0 END) AS OtherCount,
            COALESCE(SUM(CASE WHEN p.Status = 'Paid' THEN p.Amount ELSE 0 END), 0) AS PaidAmount
        FROM PaymentTransactions p
        WHERE (@fromDate IS NULL OR p.CreatedAt >= @fromDate)
          AND (@toDate IS NULL OR p.CreatedAt < DATEADD(day, 1, @toDate))
        GROUP BY CAST(p.CreatedAt AS DATE)
        ORDER BY TransactionDate ASC;

        SELECT
            p.Status,
            COUNT(*) AS TransactionCount,
            COALESCE(SUM(p.Amount), 0) AS TransactionAmount
        FROM PaymentTransactions p
        WHERE (@fromDate IS NULL OR p.CreatedAt >= @fromDate)
          AND (@toDate IS NULL OR p.CreatedAt < DATEADD(day, 1, @toDate))
        GROUP BY p.Status
        ORDER BY TransactionCount DESC;

        SELECT TOP 8
            COALESCE(om.OrganizationName, 'Unassigned') AS Organization,
            COUNT(*) AS TransactionCount,
            SUM(CASE WHEN p.Status = 'Paid' THEN 1 ELSE 0 END) AS PaidCount,
            COALESCE(SUM(CASE WHEN p.Status = 'Paid' THEN p.Amount ELSE 0 END), 0) AS PaidAmount
        FROM PaymentTransactions p
        LEFT JOIN OrganizationMaster om ON om.OrganizationID = p.OrganizationID
        ${payerDirectoryJoin}
        WHERE (@fromDate IS NULL OR p.CreatedAt >= @fromDate)
          AND (@toDate IS NULL OR p.CreatedAt < DATEADD(day, 1, @toDate))
          AND payer.NormalizedEmail IS NOT NULL
        GROUP BY om.OrganizationID, om.OrganizationName
        ORDER BY PaidAmount DESC, TransactionCount DESC;

        SELECT TOP 8
            payer.CompanyName,
            COUNT(*) AS TransactionCount,
            SUM(CASE WHEN p.Status = 'Paid' THEN 1 ELSE 0 END) AS PaidCount,
            COALESCE(SUM(CASE WHEN p.Status = 'Paid' THEN p.Amount ELSE 0 END), 0) AS PaidAmount
        FROM PaymentTransactions p
        ${payerDirectoryJoin}
        WHERE (@fromDate IS NULL OR p.CreatedAt >= @fromDate)
          AND (@toDate IS NULL OR p.CreatedAt < DATEADD(day, 1, @toDate))
          AND payer.CompanyName IS NOT NULL
        GROUP BY payer.CompanyName
        ORDER BY PaidAmount DESC, TransactionCount DESC;
    `);

    const summaryRow = result.recordsets[0]?.[0] || {};
    const daily = result.recordsets[1] || [];
    const statusBreakdown = result.recordsets[2] || [];
    const organizations = result.recordsets[3] || [];
    const payerBreakdown = result.recordsets[4] || [];

    return {
        summary: {
            totalTransactions: Number(summaryRow.TotalTransactions || 0),
            paidTransactions: Number(summaryRow.PaidTransactions || 0),
            pendingTransactions: Number(summaryRow.PendingTransactions || 0),
            failedTransactions: Number(summaryRow.FailedTransactions || 0),
            paidAmount: Number(summaryRow.PaidAmount || 0),
            gstAmount: Number(summaryRow.GstAmount || 0),
            actualAmount: Number(summaryRow.ActualAmount || 0)
        },
        daily,
        statusBreakdown,
        organizations,
        payerBreakdown
    };
};

const normalizeSuperadminStats = (raw) => {
    const progressionSeries = Array.isArray(raw?.progressionSeries) ? raw.progressionSeries : [];
    const paymentSeries = Array.isArray(raw?.paymentSeries) ? raw.paymentSeries : [];
    const loggedSum = progressionSeries.reduce((s, p) => s + Number(p.logged || 0), 0);
    const completedSum = progressionSeries.reduce((s, p) => s + Number(p.completed || 0), 0);
    const ordersSum = paymentSeries.reduce((s, p) => s + Number(p.count || 0), 0);
    const volSum = paymentSeries.reduce((s, p) => s + Number(p.revenue || 0), 0);

    return {
        totalCases: Number(raw?.totalCases ?? raw?.TotalCases ?? 0),
        casePending: Number(raw?.casePending ?? raw?.CasePending ?? 0),
        caseResponded: Number(raw?.caseResponded ?? raw?.CaseResponded ?? 0),
        caseRejected: Number(raw?.caseRejected ?? raw?.CaseRejected ?? 0),
        requestsPending: Number(raw?.requestsPending ?? raw?.RequestsPending ?? 0),
        requestsResponded: Number(raw?.requestsResponded ?? raw?.RequestsResponded ?? 0),
        progressionSeries,
        paymentSeries,
        progression: {
            loggedCases: Number(raw?.progression?.loggedCases ?? loggedSum),
            completedCases: Number(raw?.progression?.completedCases ?? completedSum)
        },
        telemetry: {
            periodVolume: Number(raw?.telemetry?.periodVolume ?? volSum),
            totalOrders: Number(raw?.telemetry?.totalOrders ?? ordersSum),
            avgTicket: Number(raw?.telemetry?.avgTicket ?? (ordersSum > 0 ? Math.round(volSum / ordersSum) : 0))
        }
    };
};

const normalizeFinanceStats = (raw) => {
    const s = raw?.summary || raw || {};
    const summary = {
        totalTransactions: Number(s.totalTransactions ?? s.TotalTransactions ?? 0),
        paidTransactions: Number(s.paidTransactions ?? s.PaidTransactions ?? 0),
        pendingTransactions: Number(s.pendingTransactions ?? s.PendingTransactions ?? 0),
        failedTransactions: Number(s.failedTransactions ?? s.FailedTransactions ?? 0),
        paidAmount: Number(s.paidAmount ?? s.PaidAmount ?? 0),
        gstAmount: Number(s.gstAmount ?? s.GstAmount ?? 0),
        actualAmount: Number(s.actualAmount ?? s.ActualAmount ?? 0)
    };
    const daily = Array.isArray(raw?.daily) ? raw.daily : [];
    const statusBreakdown = Array.isArray(raw?.statusBreakdown) ? raw.statusBreakdown : [];
    const organizations = Array.isArray(raw?.organizations) ? raw.organizations : [];
    const payerBreakdown = Array.isArray(raw?.payerBreakdown) ? raw.payerBreakdown : [];

    const averagePaid = summary.paidTransactions > 0
        ? summary.paidAmount / summary.paidTransactions
        : 0;
    const successRate = summary.totalTransactions > 0
        ? (summary.paidTransactions / summary.totalTransactions) * 100
        : 0;
    const averageDailyRevenue = daily.length > 0
        ? daily.reduce((sum, item) => sum + Number(item.PaidAmount || 0), 0) / daily.length
        : 0;
    const peakRevenueDay = daily.reduce(
        (peak, item) => !peak || Number(item.PaidAmount || 0) > Number(peak.PaidAmount || 0) ? item : peak,
        null
    );
    const topOrganization = organizations[0] || null;
    const topPayer = payerBreakdown.find((payer) => Number(payer.PaidCount || 0) > 0) || payerBreakdown[0] || null;

    return {
        summary,
        daily,
        statusBreakdown,
        organizations,
        payerBreakdown,
        insights: {
            averagePaid,
            successRate,
            averageDailyRevenue,
            peakRevenueDay,
            topOrganization,
            topPayer
        }
    };
};

// ============================================================================
// Email UI Components (Cards + All 7 Dashboard Charts)
// ============================================================================

const renderSuperadminKpiCard = ({ title, value, sub, accentColor, valueColor }) => `
<td width="33.33%" valign="top" class="kpi-cell" style="padding: 6px;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #e2e8f0; border-top: 4px solid ${accentColor}; border-radius: 12px; overflow: hidden;">
    <tr>
      <td style="padding: 14px 14px 16px 14px;">
        <div style="font-size: 9.5px; font-weight: 800; letter-spacing: 0.9px; text-transform: uppercase; color: #475569; line-height: 14px; margin-bottom: 10px;">
          ${escapeHtml(title)}
        </div>
        <div style="font-size: 24px; font-weight: 800; color: ${valueColor}; line-height: 28px; margin-bottom: 4px;">
          ${escapeHtml(value)}
        </div>
        <div style="font-size: 11px; font-weight: 500; color: #64748b; line-height: 15px;">
          ${escapeHtml(sub)}
        </div>
      </td>
    </tr>
  </table>
</td>`;

const renderFinanceKpiCard = ({ label, value, sub, badgeBg, badgeColor, badgeSymbol }) => `
<td width="33.33%" valign="top" class="kpi-cell" style="padding: 6px;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px;">
    <tr>
      <td style="padding: 15px 14px;">
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
          <tr>
            <td valign="top">
              <div style="font-size: 11px; font-weight: 600; color: #64748b; line-height: 15px;">
                ${escapeHtml(label)}
              </div>
              <div style="font-size: 19px; font-weight: 800; color: #0f172a; line-height: 24px; margin-top: 6px; letter-spacing: -0.3px;">
                ${escapeHtml(value)}
              </div>
              ${sub ? `<div style="font-size: 10px; color: #94a3b8; line-height: 14px; margin-top: 4px;">${escapeHtml(sub)}</div>` : ''}
            </td>
            <td width="34" align="right" valign="top">
              <span style="display: inline-block; width: 32px; height: 32px; line-height: 32px; text-align: center; border-radius: 10px; background-color: ${badgeBg}; color: ${badgeColor}; font-size: 14px; font-weight: 800;">
                ${badgeSymbol}
              </span>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</td>`;

const renderInsightCard = ({ label, value, detail, bgTint, borderColor, labelColor }) => `
<td width="50%" valign="top" class="insight-cell" style="padding: 6px;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: ${bgTint}; border: 1px solid ${borderColor}; border-radius: 14px;">
    <tr>
      <td style="padding: 14px 16px;">
        <div style="font-size: 9.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.7px; color: ${labelColor}; line-height: 14px;">
          ${escapeHtml(label)}
        </div>
        <div style="font-size: 17px; font-weight: 800; color: #0f172a; line-height: 22px; margin-top: 4px;">
          ${escapeHtml(value)}
        </div>
        <div style="font-size: 11px; color: #475569; line-height: 16px; margin-top: 4px;">
          ${escapeHtml(detail)}
        </div>
      </td>
    </tr>
  </table>
</td>`;

/**
 * Superadmin Chart 1: Appeals & Verification Progression (Paired Bar Chart matching DashboardCharts.tsx)
 */
const renderProgressionBarChart = (series, periodLabel) => {
    const points = series.length > 0
        ? series.slice(-10)
        : [{ label: 'No Data', logged: 0, completed: 0 }];
    const maxVal = Math.max(...points.map((p) => Math.max(Number(p.logged || 0), Number(p.completed || 0))), 1);
    const chartH = 104;
    const yTicks = [maxVal, Math.round((maxVal * 2) / 3), Math.round(maxVal / 3), 0];

    const columnsHtml = points.map((pt) => {
        const lH = Math.max(Math.round((Number(pt.logged || 0) / maxVal) * chartH), 4);
        const cH = Math.max(Math.round((Number(pt.completed || 0) / maxVal) * chartH), 4);
        return `
        <td align="center" valign="bottom" style="padding: 0 3px;">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="center">
            <tr>
              <td valign="bottom" style="padding-right: 2px;">
                <div style="font-size: 8.5px; font-weight: 700; color: #5850EC; text-align: center; margin-bottom: 2px;">${Number(pt.logged || 0)}</div>
                <div style="width: 11px; height: ${lH}px; background-color: #5850EC; border-radius: 3px 3px 0 0; line-height: 0; font-size: 0;">&nbsp;</div>
              </td>
              <td valign="bottom" style="padding-left: 2px;">
                <div style="font-size: 8.5px; font-weight: 700; color: #10B981; text-align: center; margin-bottom: 2px;">${Number(pt.completed || 0)}</div>
                <div style="width: 11px; height: ${cH}px; background-color: #10B981; border-radius: 3px 3px 0 0; line-height: 0; font-size: 0;">&nbsp;</div>
              </td>
            </tr>
          </table>
          <div style="font-size: 9px; font-weight: 700; color: #64748b; margin-top: 6px; white-space: nowrap;">
            ${escapeHtml(pt.label || '—')}
          </div>
        </td>`;
    }).join('');

    return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px;">
      <tr>
        <td style="padding: 16px 18px;">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 10px;">
            <tr>
              <td align="left">
                <div style="font-size: 10.5px; font-weight: 800; color: #64748b; text-transform: uppercase; letter-spacing: 0.7px;">
                  APPEALS &amp; VERIFICATION PROGRESSION
                </div>
              </td>
              <td align="right">
                <span style="display: inline-block; background-color: #f1f5f9; color: #42638C; padding: 3px 9px; border-radius: 9999px; font-size: 9px; font-weight: 800; text-transform: uppercase;">
                  ${escapeHtml(periodLabel)}
                </span>
              </td>
            </tr>
          </table>

          <div style="text-align: center; margin-bottom: 12px; font-size: 10.5px; font-weight: 700; color: #64748b;">
            <span style="display: inline-block; width: 9px; height: 9px; background-color: #5850EC; border-radius: 2px; vertical-align: middle; margin-right: 4px;"></span>
            <span style="vertical-align: middle; margin-right: 12px;">Logged Cases</span>
            <span style="display: inline-block; width: 9px; height: 9px; background-color: #10B981; border-radius: 2px; vertical-align: middle; margin-right: 4px;"></span>
            <span style="vertical-align: middle;">Completed Cases</span>
          </div>

          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="border-bottom: 1px solid #e2e8f0;">
            <tr>
              <td width="30" valign="top" style="padding-right: 6px;">
                <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="height: ${chartH + 16}px;">
                  <tr><td valign="top" style="font-size: 9px; font-weight: 700; color: #94a3b8;">${yTicks[0]}</td></tr>
                  <tr><td valign="middle" style="font-size: 9px; font-weight: 700; color: #94a3b8;">${yTicks[1]}</td></tr>
                  <tr><td valign="middle" style="font-size: 9px; font-weight: 700; color: #94a3b8;">${yTicks[2]}</td></tr>
                  <tr><td valign="bottom" style="font-size: 9px; font-weight: 700; color: #94a3b8; padding-bottom: 18px;">0</td></tr>
                </table>
              </td>
              <td valign="bottom">
                <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                  <tr>${columnsHtml}</tr>
                </table>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>`;
};

/**
 * Superadmin Chart 3: Transaction & Revenue Analytics (Superadmin Only gradient bars matching DashboardCharts.tsx)
 */
const renderSuperadminTelemetryChart = (sa) => {
    const series = sa.paymentSeries.length > 0
        ? sa.paymentSeries.slice(-10)
        : [{ label: 'No Data', revenue: 0, count: 0 }];
    const maxRev = Math.max(...series.map((p) => Number(p.revenue || 0)), 1);
    const chartH = 104;

    const barsHtml = series.map((pt) => {
        const rev = Number(pt.revenue || 0);
        const h = Math.max(Math.round((rev / maxRev) * chartH), 5);
        return `
        <td align="center" valign="bottom" style="padding: 0 3px;">
          <div style="font-size: 8.5px; font-weight: 700; color: #0680A6; margin-bottom: 3px; white-space: nowrap;">
            ${escapeHtml(formatCompactRupee(rev))}
          </div>
          <div style="width: 24px; max-width: 100%; height: ${h}px; margin: 0 auto; background-color: #0d9488; background-image: linear-gradient(to top, #0680A6, #10B981); border-radius: 6px 6px 0 0; line-height: 0; font-size: 0;">&nbsp;</div>
          <div style="font-size: 9px; font-weight: 700; color: #64748b; margin-top: 6px; white-space: nowrap;">
            ${escapeHtml(pt.label || '—')}
          </div>
        </td>`;
    }).join('');

    return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; margin-top: 12px;">
      <tr>
        <td style="padding: 18px 20px;">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 14px;">
            <tr>
              <td valign="top">
                <div>
                  <span style="font-size: 11px; font-weight: 800; color: #64748b; text-transform: uppercase; letter-spacing: 0.7px;">
                    TRANSACTION &amp; REVENUE ANALYTICS
                  </span>
                  <span style="display: inline-block; margin-left: 6px; background-color: #ecfdf5; border: 1px solid #a7f3d0; color: #047857; padding: 2px 8px; border-radius: 9999px; font-size: 8.5px; font-weight: 800; text-transform: uppercase;">
                    Superadmin Only
                  </span>
                </div>
                <div style="font-size: 11px; color: #64748b; margin-top: 3px;">
                  Real-time multi-gateway inflows, settlement telemetry &amp; invoicing volume.
                </div>
              </td>
            </tr>
          </table>

          <!-- 3 Quick KPI Badges matching TransactionTelemetryChart -->
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 14px;">
            <tr>
              <td width="33.33%" style="padding-right: 6px;">
                <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 8px 10px;">
                  <div style="font-size: 9px; font-weight: 700; color: #94a3b8; text-transform: uppercase;">Period Volume</div>
                  <div style="font-size: 13.5px; font-weight: 800; color: #0f172a; margin-top: 2px;">${escapeHtml(formatCurrency(sa.telemetry.periodVolume))}</div>
                </div>
              </td>
              <td width="33.33%" style="padding: 0 3px;">
                <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 8px 10px;">
                  <div style="font-size: 9px; font-weight: 700; color: #94a3b8; text-transform: uppercase;">Total Orders</div>
                  <div style="font-size: 13.5px; font-weight: 800; color: #4f46e5; margin-top: 2px;">${sa.telemetry.totalOrders} txns</div>
                </div>
              </td>
              <td width="33.33%" style="padding-left: 6px;">
                <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 8px 10px;">
                  <div style="font-size: 9px; font-weight: 700; color: #94a3b8; text-transform: uppercase;">Avg Ticket</div>
                  <div style="font-size: 13.5px; font-weight: 800; color: #059669; margin-top: 2px;">${escapeHtml(formatCurrency(sa.telemetry.avgTicket))}</div>
                </div>
              </td>
            </tr>
          </table>

          <!-- Gradient Revenue Bars -->
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="border-bottom: 1px solid #e2e8f0; padding-top: 6px;">
            <tr>
              <td width="42" valign="top" style="padding-right: 6px;">
                <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="height: ${chartH + 18}px;">
                  <tr><td valign="top" style="font-size: 9px; font-weight: 700; color: #94a3b8;">${escapeHtml(formatCompactRupee(maxRev))}</td></tr>
                  <tr><td valign="middle" style="font-size: 9px; font-weight: 700; color: #94a3b8;">${escapeHtml(formatCompactRupee(maxRev / 2))}</td></tr>
                  <tr><td valign="bottom" style="font-size: 9px; font-weight: 700; color: #94a3b8; padding-bottom: 18px;">₹0</td></tr>
                </table>
              </td>
              <td valign="bottom">
                <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                  <tr>${barsHtml}</tr>
                </table>
              </td>
            </tr>
          </table>
          <div style="font-size: 10px; color: #64748b; margin-top: 8px; text-align: right;">
            Gateway: <strong style="color: #0f172a;">Razorpay Auto-Settlement</strong> (99.8% SLA)
          </div>
        </td>
      </tr>
    </table>`;
};

/**
 * Finance Chart 2: Stacked Transaction Activity Bar Chart matching ManagementDashboard.tsx lines 615-637
 */
const renderFinanceActivityChart = (dailyAsc, summary, successRate) => {
    const slice = dailyAsc.length > 0
        ? dailyAsc.slice(-12)
        : [{ TransactionDate: '', PaidCount: 0, OtherCount: 0 }];
    const maxTotal = Math.max(
        ...slice.map((d) => Number(d.PaidCount || 0) + Number(d.OtherCount || 0)),
        1
    );
    const chartH = 104;

    const colsHtml = slice.map((d) => {
        const paid = Number(d.PaidCount || 0);
        const other = Number(d.OtherCount || 0);
        const total = paid + other;
        const paidH = paid > 0 ? Math.max(Math.round((paid / maxTotal) * chartH), 4) : 0;
        const otherH = other > 0 ? Math.max(Math.round((other / maxTotal) * chartH), 4) : 0;
        const emptyBar = total === 0
            ? `<div style="width: 18px; height: 3px; background-color: #e2e8f0; margin: 0 auto; line-height: 0; font-size: 0;">&nbsp;</div>`
            : '';

        return `
        <td align="center" valign="bottom" style="padding: 0 2px;">
          <div style="font-size: 8.5px; font-weight: 700; color: #475569; margin-bottom: 3px;">${total}</div>
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="center">
            ${otherH > 0 ? `<tr><td><div style="width: 18px; height: ${otherH}px; background-color: #f59e0b; border-radius: 3px 3px 0 0; line-height: 0; font-size: 0;">&nbsp;</div></td></tr>` : ''}
            ${paidH > 0 ? `<tr><td><div style="width: 18px; height: ${paidH}px; background-color: #10b981; border-radius: ${otherH > 0 ? '0' : '3px 3px 0 0'}; line-height: 0; font-size: 0;">&nbsp;</div></td></tr>` : ''}
            ${emptyBar ? `<tr><td>${emptyBar}</td></tr>` : ''}
          </table>
          <div style="font-size: 8.5px; font-weight: 600; color: #64748b; margin-top: 5px; white-space: nowrap;">
            ${escapeHtml(d.TransactionDate ? formatDayMonth(d.TransactionDate) : '—')}
          </div>
        </td>`;
    }).join('');

    return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; margin-top: 12px;">
      <tr>
        <td style="padding: 18px 20px;">
          <div style="font-size: 14px; font-weight: 800; color: #0f172a;">Transaction activity</div>
          <div style="font-size: 11px; color: #64748b; margin-top: 2px; margin-bottom: 10px;">
            Paid compared with non-paid transactions by day
          </div>

          <div style="margin-bottom: 10px; font-size: 10.5px; font-weight: 700; color: #475569;">
            <span style="display: inline-block; width: 9px; height: 9px; background-color: #10b981; border-radius: 2px; vertical-align: middle; margin-right: 4px;"></span>
            <span style="vertical-align: middle; margin-right: 12px;">Paid</span>
            <span style="display: inline-block; width: 9px; height: 9px; background-color: #f59e0b; border-radius: 2px; vertical-align: middle; margin-right: 4px;"></span>
            <span style="vertical-align: middle;">Other statuses</span>
          </div>

          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="border-bottom: 1px solid #e2e8f0;">
            <tr>
              <td width="28" valign="top" style="padding-right: 6px;">
                <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="height: ${chartH + 18}px;">
                  <tr><td valign="top" style="font-size: 9px; font-weight: 700; color: #94a3b8;">${maxTotal}</td></tr>
                  <tr><td valign="middle" style="font-size: 9px; font-weight: 700; color: #94a3b8;">${Math.round(maxTotal / 2)}</td></tr>
                  <tr><td valign="bottom" style="font-size: 9px; font-weight: 700; color: #94a3b8; padding-bottom: 18px;">0</td></tr>
                </table>
              </td>
              <td valign="bottom">
                <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                  <tr>${colsHtml}</tr>
                </table>
              </td>
            </tr>
          </table>

          <div style="background-color: #f0f9ff; border-radius: 10px; padding: 9px 12px; margin-top: 12px; font-size: 11px; line-height: 16px; color: #0c4a6e;">
            <strong>Analysis:</strong> ${summary.totalTransactions} transactions match the period;
            ${successRate.toFixed(1)}% are paid, with ${summary.pendingTransactions} pending and ${summary.failedTransactions} failed.
          </div>
        </td>
      </tr>
    </table>`;
};

/**
 * Finance Chart 4: Horizontal Bar Chart for Revenue by Organization matching ManagementDashboard.tsx lines 678-705
 */
const renderFinanceOrgBarChart = (organizations, topOrganization) => {
    const list = organizations.slice(0, 8);
    const maxPaid = Math.max(...list.map((o) => Number(o.PaidAmount || 0)), 1);

    const barsHtml = list.length
        ? list.map((org) => {
            const amt = Number(org.PaidAmount || 0);
            const pct = Math.max(Math.round((amt / maxPaid) * 100), amt > 0 ? 4 : 1);
            return `
            <tr>
              <td width="30%" style="padding: 7px 8px 7px 0; font-size: 11px; font-weight: 700; color: #334155; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                ${escapeHtml(org.Organization || 'Unassigned')}
              </td>
              <td width="46%" style="padding: 7px 6px;">
                <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f1f5f9; border-radius: 0 5px 5px 0;">
                  <tr>
                    <td width="${pct}%" style="height: 14px; background-color: #6366f1; border-radius: 0 5px 5px 0; font-size: 0; line-height: 0;">&nbsp;</td>
                    <td width="${100 - pct}%" style="height: 14px; font-size: 0; line-height: 0;">&nbsp;</td>
                  </tr>
                </table>
              </td>
              <td width="24%" align="right" style="padding: 7px 0 7px 6px; font-size: 11px; font-weight: 800; color: #4338ca; white-space: nowrap;">
                ${escapeHtml(formatCurrency(amt))}
                <span style="font-size: 9.5px; color: #94a3b8; font-weight: 600;"> (${Number(org.PaidCount || 0)})</span>
              </td>
            </tr>`;
        }).join('')
        : `<tr><td colspan="3" style="padding: 16px; text-align: center; font-size: 12px; color: #94a3b8;">No organization revenue data for this period.</td></tr>`;

    return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; margin-top: 12px;">
      <tr>
        <td style="padding: 18px 20px;">
          <div style="font-size: 14px; font-weight: 800; color: #0f172a;">Revenue by organization</div>
          <div style="font-size: 11px; color: #64748b; margin-top: 2px; margin-bottom: 12px;">
            Top eight organizations ranked by paid amount for active Client and InternalClient payers
          </div>

          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
            ${barsHtml}
          </table>

          <div style="background-color: #f5f3ff; border-radius: 10px; padding: 9px 12px; margin-top: 12px; font-size: 11px; line-height: 16px; color: #4c1d95;">
            <strong>Analysis:</strong> ${
                topOrganization
                    ? `Organization ${escapeHtml(topOrganization.Organization)} leads with ${escapeHtml(formatCurrency(topOrganization.PaidAmount))} from ${topOrganization.PaidCount} paid transactions.`
                    : 'No paid revenue by organization in this selection.'
            }
          </div>
        </td>
      </tr>
    </table>`;
};

/**
 * Build combined HTML email mirroring both Superadmin (Dashboard.tsx) & Finance (ManagementDashboard.tsx) including ALL charts
 */
export const buildDashboardStatsEmailHtml = ({
    superadminStats,
    financeStats,
    periodLabel,
    generatedAt,
    cidPrefix = 'cid:'
}) => {
    const sa = normalizeSuperadminStats(superadminStats);
    const fin = normalizeFinanceStats(financeStats);
    const { summary, insights, statusBreakdown, organizations, payerBreakdown, daily } = fin;
    const currentYear = new Date().getFullYear();

    // Superadmin Compliance Distribution calculations
    const distTotal = Math.max(sa.totalCases, sa.casePending + sa.caseResponded + sa.caseRejected, 1);
    const pendingPct = Math.round((sa.casePending / distTotal) * 100);
    const respondedPct = Math.round((sa.caseResponded / distTotal) * 100);
    const rejectedPct = Math.round((sa.caseRejected / distTotal) * 100);

    // Finance Daily ascending for area/bar charts & descending for recent table
    const dailyAsc = [...daily].sort((a, b) =>
        new Date(a.TransactionDate).getTime() - new Date(b.TransactionDate).getTime()
    );
    const dailyDesc = [...dailyAsc].reverse();
    const maxDailyRev = Math.max(...dailyAsc.map((d) => Number(d.PaidAmount || 0)), 0);
    const firstDailyLabel = dailyAsc[0]?.TransactionDate ? formatDayMonth(dailyAsc[0].TransactionDate) : 'Start';
    const midDailyLabel = dailyAsc.length > 2 ? formatDayMonth(dailyAsc[Math.floor(dailyAsc.length / 2)].TransactionDate) : '';
    const lastDailyLabel = dailyAsc.length > 0 && dailyAsc[dailyAsc.length - 1]?.TransactionDate
        ? formatDayMonth(dailyAsc[dailyAsc.length - 1].TransactionDate)
        : 'End';

    const totalPaidInBreakdown = statusBreakdown.find((item) => item.Status === 'Paid')?.TransactionCount || 0;

    const statusRowsHtml = statusBreakdown.length
        ? statusBreakdown.map((item) => {
            const st = String(item.Status || '');
            const label = st === 'Created' ? 'Pending' : st;
            const share = summary.totalTransactions > 0
                ? ((Number(item.TransactionCount || 0) / summary.totalTransactions) * 100).toFixed(1)
                : '0.0';
            const dotColor = st.toLowerCase() === 'paid'
                ? '#10b981'
                : st.toLowerCase() === 'failed'
                    ? '#f43f5e'
                    : '#f59e0b';

            return `
            <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f8fafc; border-radius: 10px; margin-bottom: 7px;">
              <tr>
                <td style="padding: 8px 12px; font-size: 12px; font-weight: 700; color: #334155;">
                  <span style="display: inline-block; width: 8px; height: 8px; border-radius: 9999px; background-color: ${dotColor}; margin-right: 6px;"></span>${escapeHtml(label)}
                </td>
                <td align="right" style="padding: 8px 12px; font-size: 11.5px; font-weight: 800; color: #0f172a;">
                  ${Number(item.TransactionCount || 0)} <span style="font-size: 10px; color: #94a3b8; font-weight: 600;">(${share}%) &bull; ${escapeHtml(formatCurrency(item.TransactionAmount))}</span>
                </td>
              </tr>
            </table>`;
        }).join('')
        : `<div style="padding: 14px; text-align: center; font-size: 12px; color: #94a3b8;">No status data for these filters.</div>`;

    const payerRowsHtml = payerBreakdown.length
        ? payerBreakdown.slice(0, 8).map((payer, idx) => `
            <tr>
              <td style="padding: 8px 12px; border-bottom: 1px solid #f1f5f9; font-size: 12px; font-weight: 600; color: #0f172a;">
                <span style="color: #94a3b8; font-weight: 700; margin-right: 4px;">${idx + 1}.</span> ${escapeHtml(payer.CompanyName || '—')}
              </td>
              <td align="right" style="padding: 8px 12px; border-bottom: 1px solid #f1f5f9; font-size: 12px; color: #475569;">
                ${Number(payer.PaidCount || 0)} / ${Number(payer.TransactionCount || 0)}
              </td>
              <td align="right" style="padding: 8px 12px; border-bottom: 1px solid #f1f5f9; font-size: 12px; font-weight: 700; color: #047857;">
                ${escapeHtml(formatCurrency(payer.PaidAmount))}
              </td>
            </tr>`).join('')
        : `<tr><td colspan="3" style="padding: 14px; text-align: center; font-size: 12px; color: #94a3b8;">No payer company data available.</td></tr>`;

    const recentDailyHtml = dailyDesc.length
        ? dailyDesc.slice(0, 7).map((d) => `
            <tr>
              <td style="padding: 8px 12px; border-bottom: 1px solid #f1f5f9; font-size: 12px; font-weight: 600; color: #334155;">
                ${escapeHtml(formatDateShort(d.TransactionDate))}
              </td>
              <td align="right" style="padding: 8px 12px; border-bottom: 1px solid #f1f5f9; font-size: 12px; font-weight: 700; color: #10b981;">
                ${Number(d.PaidCount || 0)}
              </td>
              <td align="right" style="padding: 8px 12px; border-bottom: 1px solid #f1f5f9; font-size: 12px; font-weight: 600; color: #f59e0b;">
                ${Number(d.OtherCount || 0)}
              </td>
              <td align="right" style="padding: 8px 12px; border-bottom: 1px solid #f1f5f9; font-size: 12px; font-weight: 700; color: #0f172a;">
                ${escapeHtml(formatCurrency(d.PaidAmount))}
              </td>
            </tr>`).join('')
        : `<tr><td colspan="4" style="padding: 14px; text-align: center; font-size: 12px; color: #94a3b8;">No daily transactions recorded in this period.</td></tr>`;

    return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" lang="en" style="background-color: #f1f5f9;">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="x-apple-disable-message-reformatting" />
  <title>Worktrail Superadmin &amp; Finance Dashboard Stats</title>
  <!--[if gte mso 9]>
  <xml>
    <o:OfficeDocumentSettings>
      <o:AllowPNG/>
      <o:PixelsPerInch>96</o:PixelsPerInch>
    </o:OfficeDocumentSettings>
  </xml>
  <![endif]-->
  <style type="text/css">
    body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
    img { -ms-interpolation-mode: bicubic; border: 0; outline: none; text-decoration: none; }
    body { margin: 0; padding: 0; width: 100% !important; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
    @media only screen and (max-width: 640px) {
      .email-container { width: 100% !important; max-width: 100% !important; }
      .kpi-cell, .insight-cell, .split-cell { display: block !important; width: 100% !important; box-sizing: border-box !important; }
      .mobile-pad { padding-left: 14px !important; padding-right: 14px !important; }
    }
  </style>
</head>
<body style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">

  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f1f5f9; padding: 20px 0;">
    <tr>
      <td align="center" style="padding: 0 10px;">
        <!--[if (gte mso 9)|(IE)]>
        <table role="presentation" align="center" border="0" cellspacing="0" cellpadding="0" width="680"><tr><td>
        <![endif]-->

        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" class="email-container" style="max-width: 680px; margin: 0 auto; background-color: #f8fafc; border-radius: 18px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.08);">

          <!-- TOP BRAND BAR -->
          <tr>
            <td align="center" background="${cidPrefix}Banner.png" style="background-color: #031f30; background-image: url('${cidPrefix}Banner.png'); background-position: center; background-repeat: no-repeat; background-size: cover; padding: 22px 24px;">
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                <tr>
                  <td align="left" valign="middle">
                    <img src="${cidPrefix}logo_w.png" width="118" alt="Securitas" style="display: block; width: 118px; height: auto;" />
                  </td>
                  <td align="right" valign="middle">
                    <span style="display: inline-block; background-color: rgba(16, 185, 129, 0.16); border: 1px solid rgba(16, 185, 129, 0.45); color: #a7f3d0; padding: 5px 12px; border-radius: 9999px; font-size: 10px; font-weight: 800; letter-spacing: 0.9px; text-transform: uppercase;">
                      Executive Dashboard Digest
                    </span>
                  </td>
                </tr>
              </table>
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-top: 16px;">
                <tr>
                  <td align="left">
                    <div style="font-size: 20px; font-weight: 800; color: #ffffff; letter-spacing: -0.3px;">
                      Work<span style="color: #10b981;">Trail</span> Unified Dashboard Report
                    </div>
                    <div style="font-size: 12px; color: #cbd5e1; margin-top: 4px;">
                      Superadmin Verification Telemetry &amp; Finance Payment Overview &bull; Period: <strong style="color: #ffffff;">${escapeHtml(periodLabel)}</strong>
                    </div>
                    <div style="font-size: 10.5px; color: #94a3b8; margin-top: 4px;">
                      Generated on ${escapeHtml(generatedAt)}
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- ========================================================== -->
          <!-- SECTION 1: SUPERADMIN DASHBOARD (Dashboard.tsx + Charts)   -->
          <!-- ========================================================== -->
          <tr>
            <td style="padding: 22px 20px 10px 20px;" class="mobile-pad">

              <!-- Banner matching Dashboard.tsx (#031f30) -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #031f30; border-radius: 16px; margin-bottom: 14px;">
                <tr>
                  <td style="padding: 18px 22px;">
                    <span style="display: inline-block; background-color: rgba(88, 80, 236, 0.28); border: 1px solid rgba(165, 180, 252, 0.35); color: #c7d2fe; padding: 3px 10px; border-radius: 9999px; font-size: 9.5px; font-weight: 800; letter-spacing: 1px; text-transform: uppercase; margin-bottom: 6px;">
                      Superadmin Portal
                    </span>
                    <div style="font-size: 18px; font-weight: 800; color: #ffffff; letter-spacing: 0.2px;">
                      WORKTRAIL DASHBOARD
                    </div>
                    <div style="font-size: 11.5px; color: #cbd5e1; margin-top: 3px;">
                      Candidate background verification stats, compliance analytics, and gateway revenue telemetry.
                    </div>
                  </td>
                </tr>
              </table>

              <!-- 6 Superadmin KPI Cards (3x2 grid matching DashboardCards.tsx) -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin: 0 -6px;">
                <tr>
                  ${renderSuperadminKpiCard({
                      title: 'TOTAL CASES',
                      value: formatCount(sa.totalCases),
                      sub: 'Database records',
                      accentColor: '#5850EC',
                      valueColor: '#5850EC'
                  })}
                  ${renderSuperadminKpiCard({
                      title: 'CASE PENDING',
                      value: formatCount(sa.casePending),
                      sub: 'Active running checks',
                      accentColor: '#f97316',
                      valueColor: '#f97316'
                  })}
                  ${renderSuperadminKpiCard({
                      title: 'CASE RESPONDED',
                      value: formatCount(sa.caseResponded),
                      sub: 'Completed checks',
                      accentColor: '#10b981',
                      valueColor: '#10b981'
                  })}
                </tr>
                <tr>
                  ${renderSuperadminKpiCard({
                      title: 'CASE REJECTED',
                      value: formatCount(sa.caseRejected),
                      sub: 'Disputed compliance',
                      accentColor: '#ef4444',
                      valueColor: '#ef4444'
                  })}
                  ${renderSuperadminKpiCard({
                      title: 'REQUESTS PENDING',
                      value: formatCount(sa.requestsPending),
                      sub: 'Running queries',
                      accentColor: '#3b82f6',
                      valueColor: '#3b82f6'
                  })}
                  ${renderSuperadminKpiCard({
                      title: 'REQUESTS RESPONDED',
                      value: formatCount(sa.requestsResponded),
                      sub: 'Completed queries',
                      accentColor: '#ec4899',
                      valueColor: '#ec4899'
                  })}
                </tr>
              </table>

              <!-- Superadmin Chart 1: Appeals & Verification Progression -->
              <div style="margin-top: 12px;">
                ${renderProgressionBarChart(sa.progressionSeries, periodLabel)}
              </div>

              <!-- Superadmin Chart 2: Compliance Distribution (Donut PNG + Legend matching DashboardCharts.tsx) -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; margin-top: 12px;">
                <tr>
                  <td style="padding: 18px 20px;">
                    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 12px;">
                      <tr>
                        <td align="left">
                          <div style="font-size: 11px; font-weight: 800; color: #64748b; text-transform: uppercase; letter-spacing: 0.7px;">
                            COMPLIANCE DISTRIBUTION
                          </div>
                        </td>
                        <td align="right">
                          <span style="display: inline-block; background-color: #ecfdf5; color: #059669; padding: 3px 10px; border-radius: 9999px; font-size: 9px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.6px;">
                            Status Breakdown
                          </span>
                        </td>
                      </tr>
                    </table>

                    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                      <tr>
                        <td width="40%" align="center" valign="middle" class="split-cell" style="padding: 8px 12px 8px 0;">
                          <img src="${cidPrefix}chart-compliance-donut.png" width="160" height="160" alt="Compliance Distribution Donut" style="display: block; width: 160px; height: 160px; margin: 0 auto;" />
                          <div style="margin-top: 6px; font-size: 18px; font-weight: 800; color: #0f172a;">${sa.totalCases.toLocaleString('en-IN')}</div>
                          <div style="font-size: 9.5px; font-weight: 800; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.6px;">Total Cases</div>
                        </td>
                        <td width="60%" valign="middle" class="split-cell">
                          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f8fafc; border-radius: 10px; margin-bottom: 7px;">
                            <tr>
                              <td style="padding: 9px 12px; font-size: 12px; font-weight: 700; color: #475569;">
                                <span style="display: inline-block; width: 8px; height: 8px; border-radius: 9999px; background-color: #5850EC; margin-right: 6px;"></span>Total Cases
                              </td>
                              <td align="right" style="padding: 9px 12px; font-size: 12px; font-weight: 800; color: #0f172a;">
                                ${sa.totalCases.toLocaleString('en-IN')} <span style="font-size: 10px; color: #94a3b8; font-weight: 600;">(100%)</span>
                              </td>
                            </tr>
                          </table>
                          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f8fafc; border-radius: 10px; margin-bottom: 7px;">
                            <tr>
                              <td style="padding: 9px 12px; font-size: 12px; font-weight: 700; color: #475569;">
                                <span style="display: inline-block; width: 8px; height: 8px; border-radius: 9999px; background-color: #F59E0B; margin-right: 6px;"></span>Pending
                              </td>
                              <td align="right" style="padding: 9px 12px; font-size: 12px; font-weight: 800; color: #0f172a;">
                                ${sa.casePending.toLocaleString('en-IN')} <span style="font-size: 10px; color: #94a3b8; font-weight: 600;">(${pendingPct}%)</span>
                              </td>
                            </tr>
                          </table>
                          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f8fafc; border-radius: 10px; margin-bottom: 7px;">
                            <tr>
                              <td style="padding: 9px 12px; font-size: 12px; font-weight: 700; color: #475569;">
                                <span style="display: inline-block; width: 8px; height: 8px; border-radius: 9999px; background-color: #10B981; margin-right: 6px;"></span>Responded / Verified
                              </td>
                              <td align="right" style="padding: 9px 12px; font-size: 12px; font-weight: 800; color: #0f172a;">
                                ${sa.caseResponded.toLocaleString('en-IN')} <span style="font-size: 10px; color: #94a3b8; font-weight: 600;">(${respondedPct}%)</span>
                              </td>
                            </tr>
                          </table>
                          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f8fafc; border-radius: 10px;">
                            <tr>
                              <td style="padding: 9px 12px; font-size: 12px; font-weight: 700; color: #475569;">
                                <span style="display: inline-block; width: 8px; height: 8px; border-radius: 9999px; background-color: #EF4444; margin-right: 6px;"></span>Rejected
                              </td>
                              <td align="right" style="padding: 9px 12px; font-size: 12px; font-weight: 800; color: #0f172a;">
                                ${sa.caseRejected.toLocaleString('en-IN')} <span style="font-size: 10px; color: #94a3b8; font-weight: 600;">(${rejectedPct}%)</span>
                              </td>
                            </tr>
                          </table>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <!-- Superadmin Chart 3: Transaction & Revenue Analytics (Superadmin Only) -->
              ${renderSuperadminTelemetryChart(sa)}

            </td>
          </tr>

          <!-- ========================================================== -->
          <!-- SECTION 2: FINANCE DASHBOARD (ManagementDashboard.tsx)     -->
          <!-- ========================================================== -->
          <tr>
            <td style="padding: 18px 20px 24px 20px;" class="mobile-pad">

              <!-- Header matching ManagementDashboard.tsx gradient -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #07364a; background-image: linear-gradient(135deg, #031f30 0%, #07364a 55%, #0c6471 100%); border-radius: 16px; margin-bottom: 14px;">
                <tr>
                  <td style="padding: 20px 22px;">
                    <span style="display: inline-block; background-color: rgba(255, 255, 255, 0.12); border: 1px solid rgba(255, 255, 255, 0.22); color: #d1fae5; padding: 4px 11px; border-radius: 9999px; font-size: 9.5px; font-weight: 800; letter-spacing: 1.4px; text-transform: uppercase; margin-bottom: 8px;">
                      Finance Overview
                    </span>
                    <div style="font-size: 20px; font-weight: 800; color: #ffffff; letter-spacing: -0.3px;">
                      Payment Transactions &amp; Revenue Stats
                    </div>
                    <div style="font-size: 12px; color: #cbd5e1; margin-top: 4px;">
                      Payment performance, GST breakdown, analytics charts, and top payer activity (${escapeHtml(periodLabel)}).
                    </div>
                  </td>
                </tr>
              </table>

              <!-- 6 Finance KPI Cards (3x2 grid matching ManagementDashboard.tsx lines 506-541) -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin: 0 -6px;">
                <tr>
                  ${renderFinanceKpiCard({
                      label: 'Transactions',
                      value: summary.totalTransactions.toLocaleString('en-IN'),
                      sub: 'Matching transactions',
                      badgeBg: '#f0f9ff',
                      badgeColor: '#0369a1',
                      badgeSymbol: '&#9635;'
                  })}
                  ${renderFinanceKpiCard({
                      label: 'Paid transactions',
                      value: summary.paidTransactions.toLocaleString('en-IN'),
                      sub: `${insights.successRate.toFixed(1)}% success rate`,
                      badgeBg: '#ecfdf5',
                      badgeColor: '#047857',
                      badgeSymbol: '&#10003;'
                  })}
                  ${renderFinanceKpiCard({
                      label: 'Paid amount',
                      value: formatCurrency(summary.paidAmount),
                      sub: `Avg paid ${formatCurrency(insights.averagePaid)}`,
                      badgeBg: '#f0fdfa',
                      badgeColor: '#0f766e',
                      badgeSymbol: '&#8377;'
                  })}
                </tr>
                <tr>
                  ${renderFinanceKpiCard({
                      label: 'GST amount',
                      value: formatCurrency(summary.gstAmount),
                      sub: 'GST extracted from paid amounts',
                      badgeBg: '#f5f3ff',
                      badgeColor: '#6d28d9',
                      badgeSymbol: '&#8377;'
                  })}
                  ${renderFinanceKpiCard({
                      label: 'Actual amount',
                      value: formatCurrency(summary.actualAmount),
                      sub: 'Paid amount after GST deduction',
                      badgeBg: '#eef2ff',
                      badgeColor: '#4338ca',
                      badgeSymbol: '&#8377;'
                  })}
                  ${renderFinanceKpiCard({
                      label: 'Pending / failed',
                      value: `${summary.pendingTransactions} / ${summary.failedTransactions}`,
                      sub: 'Unsettled / failed count',
                      badgeBg: '#fffbeb',
                      badgeColor: '#b45309',
                      badgeSymbol: '&#9201;'
                  })}
                </tr>
              </table>

              <!-- 4 Executive Insight Cards (2x2 grid matching ManagementDashboard.tsx lines 543-582) -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin: 8px -6px 0 -6px;">
                <tr>
                  ${renderInsightCard({
                      label: 'Payment success rate',
                      value: `${insights.successRate.toFixed(1)}%`,
                      detail: `${summary.paidTransactions} successful payments from ${summary.totalTransactions} transactions.`,
                      bgTint: '#f0fdfa',
                      borderColor: '#ccfbf1',
                      labelColor: '#115e59'
                  })}
                  ${renderInsightCard({
                      label: 'Average daily revenue',
                      value: formatCurrency(insights.averageDailyRevenue),
                      detail: insights.peakRevenueDay
                          ? `Peak day: ${formatDateShort(insights.peakRevenueDay.TransactionDate)} (${formatCurrency(insights.peakRevenueDay.PaidAmount)}).`
                          : 'No paid transactions in this filtered period.',
                      bgTint: '#f0f9ff',
                      borderColor: '#e0f2fe',
                      labelColor: '#075985'
                  })}
                </tr>
                <tr>
                  ${renderInsightCard({
                      label: 'Leading organization',
                      value: insights.topOrganization ? insights.topOrganization.Organization : '—',
                      detail: insights.topOrganization
                          ? `${formatCurrency(insights.topOrganization.PaidAmount)} collected across ${insights.topOrganization.TransactionCount} transactions.`
                          : 'No organization transaction data in this period.',
                      bgTint: '#f5f3ff',
                      borderColor: '#ede9fe',
                      labelColor: '#5b21b6'
                  })}
                  ${renderInsightCard({
                      label: 'Leading payer',
                      value: insights.topPayer ? insights.topPayer.CompanyName : '—',
                      detail: insights.topPayer
                          ? `${formatCurrency(insights.topPayer.PaidAmount)} paid across ${insights.topPayer.PaidCount} transactions.`
                          : 'No mapped company payments in this period.',
                      bgTint: '#ecfdf5',
                      borderColor: '#d1fae5',
                      labelColor: '#065f46'
                  })}
                </tr>
              </table>

              <!-- Finance Chart 1: Paid Revenue Trend (Area Chart PNG matching ManagementDashboard.tsx lines 585-613) -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; margin-top: 12px;">
                <tr>
                  <td style="padding: 18px 20px;">
                    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 10px;">
                      <tr>
                        <td align="left">
                          <div style="font-size: 14px; font-weight: 800; color: #0f172a;">Paid revenue trend</div>
                          <div style="font-size: 11px; color: #64748b; margin-top: 2px;">Daily paid amounts for the selected period</div>
                        </td>
                        <td align="right" valign="top">
                          <span style="font-size: 10.5px; font-weight: 700; color: #0d9488;">Peak: ${escapeHtml(formatCurrency(maxDailyRev))}</span>
                        </td>
                      </tr>
                    </table>

                    <img src="${cidPrefix}chart-revenue-area.png" width="560" alt="Paid revenue trend area chart" style="display: block; width: 100%; max-width: 560px; height: auto; margin: 0 auto;" />

                    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-top: 4px; font-size: 9.5px; font-weight: 700; color: #94a3b8;">
                      <tr>
                        <td align="left">${escapeHtml(firstDailyLabel)}</td>
                        <td align="center">${escapeHtml(midDailyLabel)}</td>
                        <td align="right">${escapeHtml(lastDailyLabel)}</td>
                      </tr>
                    </table>

                    <div style="background-color: #f0fdfa; border-radius: 10px; padding: 9px 12px; margin-top: 12px; font-size: 11px; line-height: 16px; color: #134e4a;">
                      <strong>Analysis:</strong> ${escapeHtml(formatCurrency(insights.averageDailyRevenue))} average paid revenue per active transaction day.
                      ${
                          insights.peakRevenueDay
                              ? ` Highest revenue was ${escapeHtml(formatCurrency(insights.peakRevenueDay.PaidAmount))} on ${escapeHtml(formatDateShort(insights.peakRevenueDay.TransactionDate))}.`
                              : ' No paid revenue was recorded for this selection.'
                      }
                    </div>
                  </td>
                </tr>
              </table>

              <!-- Finance Chart 2: Transaction Activity (Stacked Bar Chart) -->
              ${renderFinanceActivityChart(dailyAsc, summary, insights.successRate)}

              <!-- Finance Chart 3: Payment Status Mix (Donut Chart PNG + Legend matching ManagementDashboard.tsx lines 641-676) -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; margin-top: 12px;">
                <tr>
                  <td style="padding: 18px 20px;">
                    <div style="font-size: 14px; font-weight: 800; color: #0f172a;">Payment status mix</div>
                    <div style="font-size: 11px; color: #64748b; margin-top: 2px; margin-bottom: 12px;">Transaction count by payment outcome</div>

                    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                      <tr>
                        <td width="40%" align="center" valign="middle" class="split-cell" style="padding: 6px 12px 6px 0;">
                          <img src="${cidPrefix}chart-status-donut.png" width="160" height="160" alt="Payment status mix donut chart" style="display: block; width: 160px; height: 160px; margin: 0 auto;" />
                          <div style="margin-top: 6px; font-size: 17px; font-weight: 800; color: #0f172a;">${summary.totalTransactions.toLocaleString('en-IN')}</div>
                          <div style="font-size: 9.5px; font-weight: 800; color: #94a3b8; text-transform: uppercase;">Total Orders</div>
                        </td>
                        <td width="60%" valign="middle" class="split-cell">
                          ${statusRowsHtml}
                        </td>
                      </tr>
                    </table>

                    <div style="background-color: #fffbeb; border-radius: 10px; padding: 9px 12px; margin-top: 12px; font-size: 11px; line-height: 16px; color: #78350f;">
                      <strong>Analysis:</strong> ${insights.successRate.toFixed(1)}% of filtered payments succeeded;
                      ${totalPaidInBreakdown} payments succeeded, while ${summary.failedTransactions} failed transactions represent the current failure workload.
                    </div>
                  </td>
                </tr>
              </table>

              <!-- Finance Chart 4: Revenue by Organization (Horizontal Bar Chart matching ManagementDashboard.tsx lines 678-705) -->
              ${renderFinanceOrgBarChart(organizations, insights.topOrganization)}

              <!-- Top Payers & Recent Daily Ledger Summary Tables -->
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; margin-top: 12px; overflow: hidden;">
                <tr>
                  <td style="padding: 16px 18px 8px 18px; border-bottom: 1px solid #f1f5f9;">
                    <div style="font-size: 13px; font-weight: 800; color: #0f172a;">Top Payer Companies (Top 8)</div>
                    <div style="font-size: 11px; color: #64748b; margin-top: 2px;">Leading client companies by settled payment volume</div>
                  </td>
                </tr>
                <tr>
                  <td style="padding: 0;">
                    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                      <tr style="background-color: #f8fafc;">
                        <th align="left" style="padding: 8px 12px; font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.6px; color: #64748b;">Company</th>
                        <th align="right" style="padding: 8px 12px; font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.6px; color: #64748b;">Paid / Total</th>
                        <th align="right" style="padding: 8px 12px; font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.6px; color: #64748b;">Paid Revenue</th>
                      </tr>
                      ${payerRowsHtml}
                    </table>
                  </td>
                </tr>
              </table>

              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; margin-top: 12px; overflow: hidden;">
                <tr>
                  <td style="padding: 16px 18px 8px 18px; border-bottom: 1px solid #f1f5f9;">
                    <div style="font-size: 13px; font-weight: 800; color: #0f172a;">Recent Daily Revenue Ledger</div>
                    <div style="font-size: 11px; color: #64748b; margin-top: 2px;">Latest 7 active transaction days in the selected window</div>
                  </td>
                </tr>
                <tr>
                  <td style="padding: 0;">
                    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                      <tr style="background-color: #f8fafc;">
                        <th align="left" style="padding: 8px 12px; font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.6px; color: #64748b;">Date</th>
                        <th align="right" style="padding: 8px 12px; font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.6px; color: #64748b;">Paid</th>
                        <th align="right" style="padding: 8px 12px; font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.6px; color: #64748b;">Other</th>
                        <th align="right" style="padding: 8px 12px; font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.6px; color: #64748b;">Paid Amount</th>
                      </tr>
                      ${recentDailyHtml}
                    </table>
                  </td>
                </tr>
              </table>

            </td>
          </tr>

          <!-- WALSONS SUB-BRANDING & FOOTER -->
          <tr>
            <td align="center" style="padding: 12px 20px 6px 20px; text-align: center;">
              <p style="margin: 0 0 4px 0; color: #64748b; font-size: 10px; font-weight: 700; letter-spacing: 0.8px; text-transform: uppercase;">
                WALSONS WORKTRAIL VERIFICATION NETWORK
              </p>
              <p style="margin: 0; color: #94a3b8; font-size: 10px; line-height: 15px;">
                Automated Executive Statistics Report &bull; &copy; ${currentYear} Worktrail Technologies &bull; Powered by Walsons Group.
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
              <img src="${cidPrefix}Pattern.png" width="680" alt="Pattern" style="display: block; width: 100%; max-width: 680px; max-height: 36px; object-fit: cover;" />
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
              <p style="margin: 0; color: #94a3b8; font-size: 8px; line-height: 12px; font-style: italic; max-width: 540px; margin-left: auto; margin-right: auto;">
                Confidentiality Notice: This executive dashboard digest contains confidential operational and financial statistics intended solely for authorized Worktrail recipients.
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

const buildDashboardStatsPlainText = ({ superadminStats, financeStats, periodLabel, generatedAt }) => {
    const sa = normalizeSuperadminStats(superadminStats);
    const fin = normalizeFinanceStats(financeStats);
    const { summary, insights, organizations, payerBreakdown } = fin;

    const orgLines = organizations.slice(0, 8)
        .map((o, i) => `  ${i + 1}. ${o.Organization}: ${formatCurrency(o.PaidAmount)} (${o.PaidCount}/${o.TransactionCount} paid)`)
        .join('\n') || '  No organization data';

    const payerLines = payerBreakdown.slice(0, 8)
        .map((p, i) => `  ${i + 1}. ${p.CompanyName}: ${formatCurrency(p.PaidAmount)} (${p.PaidCount}/${p.TransactionCount} paid)`)
        .join('\n') || '  No payer data';

    return `WORKTRAIL UNIFIED DASHBOARD STATS REPORT
Period: ${periodLabel}
Generated: ${generatedAt}

==================================================
1. SUPERADMIN DASHBOARD STATS
==================================================
Total Cases        : ${sa.totalCases}
Case Pending       : ${sa.casePending}
Case Responded     : ${sa.caseResponded}
Case Rejected      : ${sa.caseRejected}
Requests Pending   : ${sa.requestsPending}
Requests Responded : ${sa.requestsResponded}
Logged / Completed : ${sa.progression.loggedCases} / ${sa.progression.completedCases}
Period Volume      : ${formatCurrency(sa.telemetry.periodVolume)} (${sa.telemetry.totalOrders} orders, avg ${formatCurrency(sa.telemetry.avgTicket)})

==================================================
2. FINANCE DASHBOARD STATS
==================================================
Total Transactions : ${summary.totalTransactions}
Paid Transactions  : ${summary.paidTransactions} (${insights.successRate.toFixed(1)}% success rate)
Pending / Failed   : ${summary.pendingTransactions} / ${summary.failedTransactions}
Paid Amount        : ${formatCurrency(summary.paidAmount)} (Avg paid ${formatCurrency(insights.averagePaid)})
GST Amount         : ${formatCurrency(summary.gstAmount)}
Actual Amount      : ${formatCurrency(summary.actualAmount)}
Avg Daily Revenue  : ${formatCurrency(insights.averageDailyRevenue)}
Leading Org        : ${insights.topOrganization ? `${insights.topOrganization.Organization} (${formatCurrency(insights.topOrganization.PaidAmount)})` : '—'}
Leading Payer      : ${insights.topPayer ? `${insights.topPayer.CompanyName} (${formatCurrency(insights.topPayer.PaidAmount)})` : '—'}

Top Organizations:
${orgLines}

Top Payers:
${payerLines}
`;
};

/**
 * Send both Superadmin Dashboard and Finance Dashboard stats + charts in a single email.
 */
export const sendDashboardStatsEmail = async (emailOrOptions, maybeOptions = {}) => {
    const options = typeof emailOrOptions === 'object' && emailOrOptions !== null && !Array.isArray(emailOrOptions)
        ? emailOrOptions
        : { ...maybeOptions, email: emailOrOptions };

    const rawEmail = options.email ?? options.to ?? options.Email;
    const recipients = normalizeRecipients(rawEmail);
    if (recipients.length === 0) {
        throw new Error('A valid recipient email address is required.');
    }

    const { SMTP_SERVER, SMTP_PORT, SMTP_USER_NAME, SMTP_PASSWORD } = process.env;
    if (!SMTP_SERVER || !SMTP_USER_NAME || !SMTP_PASSWORD) {
        throw new Error('SMTP email configuration is incomplete.');
    }

    let fromDate = options.fromDate;
    let toDate = options.toDate;
    if (fromDate === undefined && toDate === undefined) {
        const end = new Date();
        const start = new Date();
        start.setDate(start.getDate() - 29);
        fromDate = toLocalDateString(start);
        toDate = toLocalDateString(end);
    }

    if ((fromDate !== null && fromDate !== undefined && !isValidDate(fromDate)) ||
        (toDate !== null && toDate !== undefined && !isValidDate(toDate))) {
        throw new Error('Dates must use the YYYY-MM-DD format.');
    }
    if (fromDate && toDate && fromDate > toDate) {
        throw new Error('fromDate must be on or before toDate.');
    }

    const [superadminStats, financeStats] = await Promise.all([
        options.superadminStats
            ? Promise.resolve(options.superadminStats)
            : fetchSuperadminDashboardStats(fromDate ?? null, toDate ?? null),
        options.financeStats
            ? Promise.resolve(options.financeStats)
            : fetchFinanceDashboardStats(fromDate ?? null, toDate ?? null)
    ]);

    const periodLabel = fromDate || toDate
        ? `${fromDate ? formatDateShort(fromDate) : 'Start'} – ${toDate ? formatDateShort(toDate) : 'Today'}`
        : 'All Time';

    const generatedAt = new Date().toLocaleString('en-IN', {
        dateStyle: 'medium',
        timeStyle: 'short'
    });

    const chartAttachments = buildDashboardChartAttachments(superadminStats, financeStats);

    const html = buildDashboardStatsEmailHtml({
        superadminStats,
        financeStats,
        periodLabel,
        generatedAt,
        cidPrefix: 'cid:'
    });

    const text = buildDashboardStatsPlainText({
        superadminStats,
        financeStats,
        periodLabel,
        generatedAt
    });

    const port = Number(SMTP_PORT) || 587;
    const mailTransport = nodemailer.createTransport({
        host: SMTP_SERVER,
        port,
        secure: port === 465,
        auth: { user: SMTP_USER_NAME, pass: SMTP_PASSWORD }
    });

    const info = await mailTransport.sendMail({
        from: `"Worktrail Executive Reports" <${SMTP_USER_NAME}>`,
        to: recipients,
        subject: options.subject || `Worktrail Superadmin & Finance Dashboard Stats (${periodLabel})`,
        text,
        html,
        attachments: getEmailAttachments(chartAttachments)
    });

    return {
        sent: true,
        recipients,
        messageId: info.messageId,
        periodLabel,
        superadminStats: normalizeSuperadminStats(superadminStats),
        financeSummary: normalizeFinanceStats(financeStats).summary
    };
};

export default sendDashboardStatsEmail;
