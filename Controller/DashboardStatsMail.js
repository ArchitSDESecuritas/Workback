import { sendDashboardStatsEmail } from '../Services/DashboardStatsEmailService.js';

/**
 * POST API Controller to send combined Superadmin & Finance Dashboard stats in a single email.
 * Request body: { email: string | string[], fromDate?: string | null, toDate?: string | null, superadminStats?, financeStats?, subject? }
 */
export const DashboardStatsMail = async (req, res) => {
    if (req.method !== 'POST') {
        return res.status(405).json({ message: 'Method Not Allowed' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const email = body.email ?? body.Email ?? body.to;

    if (!email || (typeof email === 'string' && !email.trim()) || (Array.isArray(email) && email.length === 0)) {
        return res.status(400).json({ message: 'Recipient email address is required.' });
    }

    try {
        const result = await sendDashboardStatsEmail({
            email,
            fromDate: body.fromDate,
            toDate: body.toDate,
            superadminStats: body.superadminStats,
            financeStats: body.financeStats,
            subject: body.subject
        });

        return res.status(200).json({
            message: 'Dashboard stats email sent successfully.',
            ...result
        });
    } catch (error) {
        const msg = error?.message || 'Unable to send dashboard stats email.';
        if (
            msg.includes('required') ||
            msg.includes('YYYY-MM-DD') ||
            msg.includes('fromDate must be')
        ) {
            return res.status(400).json({ message: msg });
        }

        console.error('Error sending dashboard stats email:', error);
        return res.status(500).json({ message: msg });
    }
};

export default DashboardStatsMail;
