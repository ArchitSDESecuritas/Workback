import { sendClientGstinRequestEmails } from '../Services/ClientGstinEmailService.js';

/**
 * POST /api/ClientGstinMail
 * Triggers individual GSTIN request emails one by one for active Client and InternalClient users
 * whose GSTNumber is NULL/empty, using CompanyName in the email Subject.
 */
export const ClientGstinMail = async (req, res) => {
    if (req.method !== 'POST') {
        return res.status(405).json({ message: 'Method Not Allowed' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const dryRun = body.dryRun === true || req.query?.dryRun === 'true';
    const userId = body.userId ?? body.id ?? req.query?.userId ?? null;

    try {
        const summary = await sendClientGstinRequestEmails({ dryRun, userId });

        const message = summary.totalMatched === 0
            ? 'No active Client or InternalClient accounts with missing GSTNumber were found.'
            : dryRun
                ? `Dry run complete: ${summary.totalMatched} client(s) matched.`
                : `GSTIN request emails processed: ${summary.sentCount} sent, ${summary.skippedCount} skipped, ${summary.failedCount} failed.`;

        return res.status(200).json({
            message,
            ...summary
        });
    } catch (error) {
        const msg = error?.message || 'Unable to process GSTIN request emails.';
        if (msg.includes('positive integer')) {
            return res.status(400).json({ message: msg });
        }

        console.error('Error in ClientGstinMail:', error);
        return res.status(500).json({ message: msg });
    }
};

export default ClientGstinMail;
