import { sql, pool, poolConnect } from '../DatabaseConfig/DB.js'
import { resolveContributorSuperAdminOrgs } from './ContributorSuperAdminOrgs.js'

const parseCompanyList = (rawValue) => {
    if (!rawValue) return [];
    if (Array.isArray(rawValue)) {
        return [...new Set(rawValue.map(v => String(v || '').trim()).filter(Boolean))];
    }
    const str = String(rawValue).trim();
    if (!str) return [];
    if (str.startsWith('[')) {
        try {
            const parsed = JSON.parse(str);
            if (Array.isArray(parsed)) {
                return [...new Set(parsed.map(v => {
                    if (v && typeof v === 'object') {
                        return String(v.OrganizationName ?? v.organizationName ?? v.CompanyName ?? '').trim();
                    }
                    return String(v || '').trim();
                }).filter(Boolean))];
            }
        } catch {
            // fallback to comma split
        }
    }
    return [...new Set(str.split(',').map(v => v.trim()).filter(Boolean))];
};

export const ContributorAdminData = async (req, res) => {
    if (req.method !== 'GET') {
        return res.status(405).json({ message: 'Method Not Allowed' });
    }

    try {
        await poolConnect;
        const request = pool.request();

        const { companyName, companyNames, orgs, includeAdmin, scope } = req.query || {};
        const userRole = String(req.user?.Usertype || '').toLowerCase().trim().replace(/[\s_-]+/g, '');
        const isContributorSuperAdmin = userRole === 'contributorsuperadmin';

        let companies = [
            ...parseCompanyList(companyNames),
            ...parseCompanyList(orgs)
        ];
        if (companyName && typeof companyName === 'string' && companyName.trim() !== '' && companyName.trim().toUpperCase() !== 'ALL') {
            companies.push(companyName.trim());
        }
        companies = [...new Set(companies)];

        // If ContributorSuperAdmin asks for ALL (or no specific company) and isn't global Superadmin
        if (isContributorSuperAdmin && (String(companyName || '').trim().toUpperCase() === 'ALL' || scope === 'superadmin_orgs' || companies.length === 0)) {
            const { organizations } = await resolveContributorSuperAdminOrgs({
                orgMasterId: req.user?.OrgMasterID,
                companyName: req.user?.CompanyName,
                userId: req.user?.id ?? req.user?.userId,
                emailId: req.user?.EmailID ?? req.user?.email
            });
            companies = [...new Set(
                (organizations || []).map(o => String(o.OrganizationName || '').trim()).filter(Boolean)
            )];
            if (companies.length === 0 && req.user?.CompanyName) {
                companies = [String(req.user.CompanyName).trim()];
            }
        }

        let query = `
            SELECT id,
                username, 
                password, 
                activestatus,
                Usertype,
                EmailID,
                UserMasterID,
                CompanyName,
                OrgMasterID,
                FirstName,
                LastName
            FROM Worktrialusers
            WHERE activestatus IN ('0', '1', 0, 1)
        `;

        if (companies.length > 0) {
            const placeholders = companies.map((name, idx) => {
                const param = `Company${idx}`;
                request.input(param, sql.VarChar(255), name);
                return `@${param}`;
            });
            query += ` AND LTRIM(RTRIM(CompanyName)) IN (${placeholders.join(', ')})`;

            const allowBothRoles = isContributorSuperAdmin || String(includeAdmin || '').toLowerCase() === 'true';
            if (allowBothRoles) {
                query += ` AND (UserMasterID IN (2, 3) OR LOWER(LTRIM(RTRIM(Usertype))) IN ('contributoradmin', 'contributoruser'))`;
            } else {
                // Preserve original ContributorAdmin behavior: active ContributorUser only
                query = query.replace("WHERE activestatus IN ('0', '1', 0, 1)", "WHERE activestatus = 1");
                query += " AND UserMasterID = 3";
            }
        } else {
            // Global Superadmin view (Usermaster.tsx)
            query = query.replace("WHERE activestatus IN ('0', '1', 0, 1)", "WHERE activestatus = 1");
            query += " AND (UserMasterID IN (2, 3) OR LOWER(LTRIM(RTRIM(Usertype))) IN ('contributoradmin', 'contributoruser', 'contributorsuperadmin'))";
        }

        query += " ORDER BY id DESC";

        const result = await request.query(query);

        return res.status(200).json({
            message: 'Admin users fetched successfully.',
            data: result.recordset
        });
    } catch (error) {
        console.error('Error fetching admin users:', error);
        return res.status(500).json({
            message: 'Internal server error',
            error: error.message || error
        });
    }
}
