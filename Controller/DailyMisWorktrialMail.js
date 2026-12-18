import {
    fetchDailyMisWorktrialStats,
    sendDailyMisWorktrialEmail,
    DEFAULT_DAILY_MIS_RECIPIENTS,
    DEFAULT_DAILY_MIS_CC,
    DEFAULT_DAILY_MIS_BCC
} from '../Services/DailyMisWorktrialEmailService.js';

/**
 * POST /api/DailyMisWorktrialMail
 * Triggers the Daily MIS Worktrial report email (Daily, MTD, YTD stats by OrganizationMaster).
 * Request body: { email?: string | string[], cc?: string | string[], bcc?: string | string[], referenceDate?: string, subject?: string, dryRun?: boolean }
 */
export const DailyMisWorktrialMail = async (req, res) => {
    if (req.method !== 'POST') {
        return res.status(405).json({ message: 'Method Not Allowed' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const email = body.email ?? body.Email ?? body.to ?? DEFAULT_DAILY_MIS_RECIPIENTS;
    const cc = body.cc ?? body.CC ?? DEFAULT_DAILY_MIS_CC;
    const bcc = body.bcc ?? body.BCC ?? DEFAULT_DAILY_MIS_BCC;
    const referenceDate = body.referenceDate ?? null;
    const dryRun = body.dryRun === true || req.query?.dryRun === 'true';

    try {
        if (dryRun) {
            const stats = await fetchDailyMisWorktrialStats(referenceDate);
            return res.status(200).json({
                message: 'Daily MIS Worktrial stats computed (dry run).',
                dryRun: true,
                recipients: Array.isArray(email) ? email : [email],
                cc: Array.isArray(cc) ? cc : [cc],
                bcc: Array.isArray(bcc) ? bcc : [bcc],
                ...stats
            });
        }

        const result = await sendDailyMisWorktrialEmail({
            email,
            cc,
            bcc,
            referenceDate,
            subject: body.subject
        });

        return res.status(200).json({
            message: 'Daily MIS Worktrial email sent successfully.',
            ...result
        });
    } catch (error) {
        const msg = error?.message || 'Unable to send Daily MIS Worktrial email.';
        if (msg.includes('required') || msg.includes('YYYY-MM-DD')) {
            return res.status(400).json({ message: msg });
        }

        console.error('Error sending Daily MIS Worktrial email:', error);
        return res.status(500).json({ message: msg });
    }
};

export default DailyMisWorktrialMail;
