import { sql, pool, poolConnect } from '../DatabaseConfig/DB.js'
import { resolveContributorSuperAdminOrgs } from './ContributorSuperAdminOrgs.js'

export const ContributorDash = async (req, res) => {
    if (req.method !== 'POST') {
        return res.status(405).json({ message: 'Method Not Allowed' });
    }

    const { Contributor, Contributors } = req.body || {};

    let contributorList = [];
    if (Array.isArray(Contributors)) {
        contributorList = [...new Set(Contributors.map(c => String(c || '').trim()).filter(Boolean))];
    } else if (typeof Contributor === 'string' && Contributor.trim() && Contributor.trim().toUpperCase() !== 'ALL') {
        contributorList = [Contributor.trim()];
    }

    try {
        await poolConnect;

        // If 'ALL' or ContributorSuperAdmin requesting aggregate dashboard, resolve mapped orgs
        const userRole = String(req.user?.Usertype || '').toLowerCase().trim().replace(/[\s_-]+/g, '');
        if (contributorList.length === 0 && (String(Contributor || '').trim().toUpperCase() === 'ALL' || userRole === 'contributorsuperadmin')) {
            const { organizations } = await resolveContributorSuperAdminOrgs({
                orgMasterId: req.user?.OrgMasterID,
                companyName: req.user?.CompanyName,
                userId: req.user?.id ?? req.user?.userId,
                emailId: req.user?.EmailID ?? req.user?.email
            });
            contributorList = [...new Set(
                (organizations || []).map(o => String(o.OrganizationName || '').trim()).filter(Boolean)
            )];
            if (contributorList.length === 0 && req.user?.CompanyName) {
                contributorList = [String(req.user.CompanyName).trim()];
            }
        }

        if (contributorList.length === 0) {
            return res.status(400).json({ message: 'Missing required field: Contributor' });
        }

        const request = pool.request();
        const placeholders = contributorList.map((name, idx) => {
            const paramName = `Contributor${idx}`;
            request.input(paramName, sql.NVarChar(255), name);
            return `@${paramName}`;
        });
        const inClause = `LTRIM(RTRIM(Contributor)) IN (${placeholders.join(', ')})`;

        const query = `
            SELECT 'ContributorCount' AS ColumnName,
                   CAST((SELECT COUNT(*) FROM WorktrailcontributorData WHERE ${inClause}) AS VARCHAR(20)) AS Value
            UNION ALL
            SELECT 'TotalRequest',
                   CAST(COUNT(*) AS VARCHAR(20))
            FROM WorktrailclientData
            WHERE ${inClause}
            UNION ALL
            SELECT 'CompletedRequest',
                   CAST(COUNT(*) AS VARCHAR(20))
            FROM WorktrailclientData
            WHERE ${inClause}
              AND Status = 'Downloaded'
              AND ISNULL(DownloadStatus,0) = 0
            UNION ALL
            SELECT 'PendingRequest',
                   CAST(COUNT(*) AS VARCHAR(20))
            FROM WorktrailclientData
            WHERE ${inClause}
              AND Status = 'Pending'
              AND DownloadStatus IS NULL
            UNION ALL
            SELECT 'InProgressRequest',
                   CAST(COUNT(*) AS VARCHAR(20))
            FROM WorktrailclientData
            WHERE ${inClause}
              AND (
                    (Status = 'InProgress' AND DownloadStatus IS NULL)
                    OR (Status = 'Rejected' AND DownloadStatus = 1)
                    OR (Status = 'Approved' AND DownloadStatus = 1)
                  );
        `;

        const result = await request.query(query);

        return res.status(200).json({
            data: result.recordset || [],
            message: 'Dashboard data fetched successfully'
        });

    } catch (error) {
        console.error('Error fetching dashboard data:', error);
        return res.status(500).json({
            message: 'Internal server error',
            error: error.message || error
        });
    }
}
