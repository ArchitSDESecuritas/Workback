import { sql, pool, poolConnect } from '../DatabaseConfig/DB.js';

/**
 * Resolves all organizations mapped to a ContributorSuperAdmin via OrganizationMaster.organizationsuperid.
 * Looks up the user's OrgMasterID (or CompanyName fallback) -> gets its organizationsuperid ->
 * returns all active organizations sharing that organizationsuperid ordered by OrganizationID DESC.
 */
export async function resolveContributorSuperAdminOrgs({ orgMasterId = null, companyName = '', userId = null, emailId = '' } = {}) {
    await poolConnect;

    let resolvedOrgMasterId = Number(orgMasterId);
    if (!Number.isInteger(resolvedOrgMasterId) || resolvedOrgMasterId <= 0) {
        resolvedOrgMasterId = null;
    }
    let resolvedCompanyName = String(companyName || '').trim();

    // Fallback: look up OrgMasterID & CompanyName from Worktrialusers if missing
    if (!resolvedOrgMasterId && (userId || emailId)) {
        const userReq = pool.request();
        const parsedUid = Number(userId);
        userReq.input('id', sql.Int, Number.isInteger(parsedUid) && parsedUid > 0 ? parsedUid : null);
        userReq.input('EmailID', sql.VarChar(255), emailId ? String(emailId).trim() : null);
        const userRes = await userReq.query(`
            SELECT TOP 1 OrgMasterID, CompanyName
            FROM Worktrialusers
            WHERE (@id IS NOT NULL AND id = @id)
               OR (@EmailID IS NOT NULL AND LOWER(LTRIM(RTRIM(EmailID))) = LOWER(@EmailID))
        `);
        if (userRes.recordset?.length) {
            const u = userRes.recordset[0];
            const uidOrg = Number(u.OrgMasterID);
            if (Number.isInteger(uidOrg) && uidOrg > 0) {
                resolvedOrgMasterId = uidOrg;
            }
            if (!resolvedCompanyName && u.CompanyName) {
                resolvedCompanyName = String(u.CompanyName).trim();
            }
        }
    }

    let orgSuperId = '';
    let baseOrgRow = null;

    if (resolvedOrgMasterId) {
        const baseReq = pool.request();
        baseReq.input('OrganizationID', sql.Int, resolvedOrgMasterId);
        const baseRes = await baseReq.query(`
            SELECT TOP 1 OrganizationID, OrganizationName, organizationsuperid, Amount
            FROM OrganizationMaster
            WHERE OrganizationID = @OrganizationID
              AND ISNULL(IsDeleted, 0) = 0
        `);
        if (baseRes.recordset?.length) {
            baseOrgRow = baseRes.recordset[0];
            orgSuperId = String(baseOrgRow.organizationsuperid ?? '').trim();
        }
    }

    if (!baseOrgRow && resolvedCompanyName) {
        const nameReq = pool.request();
        nameReq.input('OrganizationName', sql.NVarChar(255), resolvedCompanyName);
        const nameRes = await nameReq.query(`
            SELECT TOP 1 OrganizationID, OrganizationName, organizationsuperid, Amount
            FROM OrganizationMaster
            WHERE LOWER(LTRIM(RTRIM(OrganizationName))) = LOWER(@OrganizationName)
              AND ISNULL(IsDeleted, 0) = 0
            ORDER BY OrganizationID DESC
        `);
        if (nameRes.recordset?.length) {
            baseOrgRow = nameRes.recordset[0];
            orgSuperId = String(baseOrgRow.organizationsuperid ?? '').trim();
        }
    }

    if (orgSuperId) {
        const listReq = pool.request();
        listReq.input('organizationsuperid', sql.VarChar(100), orgSuperId);
        const listRes = await listReq.query(`
            SELECT OrganizationID, OrganizationName, organizationsuperid, Amount
            FROM OrganizationMaster
            WHERE LTRIM(RTRIM(CAST(organizationsuperid AS VARCHAR(100)))) = @organizationsuperid
              AND ISNULL(IsDeleted, 0) = 0
            ORDER BY OrganizationID DESC
        `);
        return {
            organizationsuperid: orgSuperId,
            organizations: listRes.recordset || []
        };
    }

    return {
        organizationsuperid: null,
        organizations: baseOrgRow ? [baseOrgRow] : []
    };
}

export const ContributorSuperAdminOrgs = async (req, res) => {
    try {
        const orgMasterId = req.query?.orgMasterId ?? req.query?.OrgMasterID ?? req.body?.OrgMasterID ?? req.body?.orgMasterId ?? req.user?.OrgMasterID;
        const companyName = req.query?.companyName ?? req.body?.CompanyName ?? req.user?.CompanyName ?? '';
        const userId = req.user?.id ?? req.user?.userId ?? null;
        const emailId = req.user?.EmailID ?? req.user?.email ?? '';

        const { organizationsuperid, organizations } = await resolveContributorSuperAdminOrgs({
            orgMasterId,
            companyName,
            userId,
            emailId
        });

        return res.status(200).json({
            message: 'Contributor Super Admin organizations retrieved successfully.',
            organizationsuperid,
            data: organizations
        });
    } catch (error) {
        console.error('Error retrieving ContributorSuperAdmin organizations:', error);
        return res.status(500).json({
            message: 'Internal server error',
            error: error.message || error
        });
    }
};
