import { sql, pool, poolConnect } from '../DatabaseConfig/DB.js';

const normalizeRole = (role) =>
    String(role || '').toLowerCase().trim().replace(/[\s_-]+/g, '');

const parseStringList = (rawValue) => {
    if (rawValue === undefined || rawValue === null) return [];
    const items = Array.isArray(rawValue)
        ? rawValue
        : String(rawValue).split(',');

    return [...new Set(
        items
            .map((item) => String(item ?? '').trim())
            .filter(Boolean)
    )];
};

const parseIntList = (rawValue) => {
    return [...new Set(
        parseStringList(rawValue)
            .map((item) => Number(item))
            .filter((num) => Number.isInteger(num) && num > 0)
    )];
};

const parseOrgArrayInput = (rawOrgs) => {
    let parsed = rawOrgs;
    if (typeof rawOrgs === 'string') {
        const trimmed = rawOrgs.trim();
        if (!trimmed.startsWith('[')) return { orgIds: [], orgNames: [] };
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            return { orgIds: [], orgNames: [] };
        }
    }

    if (!Array.isArray(parsed)) return { orgIds: [], orgNames: [] };

    const orgIds = [];
    const orgNames = [];
    for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const idNum = Number(item.OrgMasterId ?? item.orgMasterId ?? item.OrganizationID ?? item.organizationId);
        if (Number.isInteger(idNum) && idNum > 0) {
            orgIds.push(idNum);
        }
        const name = String(item.OrganizationName ?? item.organizationName ?? item.Contributor ?? '').trim();
        if (name) {
            orgNames.push(name);
        }
    }

    return {
        orgIds: [...new Set(orgIds)],
        orgNames: [...new Set(orgNames)]
    };
};

export const AdminClientData = async (req, res) => {
    // Accept only GET
    if (req.method !== 'GET') {
        return res.status(405).json({ message: 'Method Not Allowed' });
    }

    try {
        await poolConnect;
        const query = req.query || {};
        const params = req.params || {};

        // Support array payload [{ OrgMasterId, OrganizationName }, ...] via ?orgs=... or body
        const arrayInput = parseOrgArrayInput(query.orgs ?? query.organizations ?? req.body);

        // Support contributor / organizationname / OrganizationName / organizationName (single, comma-separated, or repeated)
        const contributorInputs = parseStringList(query.contributor ?? params.contributor);
        const orgNameInputs = parseStringList(
            query.organizationname ?? query.OrganizationName ?? query.organizationName ?? params.organizationName
        );
        const orgIdInputs = parseIntList(
            query.orgmasterid ?? query.OrgMasterId ?? query.orgMasterId ?? query.orgMasterIds ?? params.orgMasterId
        );

        let orgNames = [...new Set([...contributorInputs, ...orgNameInputs, ...arrayInput.orgNames])];
        let orgIds = [...new Set([...orgIdInputs, ...arrayInput.orgIds])];
        let hasExplicitFilter = orgNames.length > 0 || orgIds.length > 0;

        // If the authenticated user is a Facilitator (or facilitatorId is provided),
        // load all mapped OrgMasterId and OrganizationName records from FacilitatorOrgMap.
        const userRole = normalizeRole(req.user?.Usertype);
        const isFacilitator = userRole === 'fascilator' || userRole === 'facilitator';
        const facilitatorId = Number(
            query.facilitatorId ??
            (isFacilitator ? (req.user?.id ?? req.user?.userId ?? req.user?.UserMasterID) : null)
        );

        if ((isFacilitator || query.facilitatorId) && Number.isInteger(facilitatorId) && facilitatorId > 0) {
            const mapResult = await pool.request()
                .input('FacilitatorId', sql.Int, facilitatorId)
                .query(`
                    SELECT DISTINCT
                        TRY_CAST(fom.OrgMasterId AS INT) AS OrgMasterId,
                        COALESCE(
                            NULLIF(LTRIM(RTRIM(fom.OrganizationName)), ''),
                            LTRIM(RTRIM(om.OrganizationName))
                        ) AS OrganizationName
                    FROM FacilitatorOrgMap fom
                    LEFT JOIN OrganizationMaster om
                        ON om.OrganizationID = TRY_CAST(fom.OrgMasterId AS INT)
                    WHERE fom.FacilitatorId = @FacilitatorId
                `);

            const mappedRows = mapResult.recordset || [];
            const mappedIds = mappedRows
                .map((row) => Number(row.OrgMasterId))
                .filter((id) => Number.isInteger(id) && id > 0);
            const mappedNames = mappedRows
                .map((row) => String(row.OrganizationName || '').trim())
                .filter(Boolean);

            if (mappedIds.length > 0 || mappedNames.length > 0) {
                orgIds = [...new Set([...orgIds, ...mappedIds])];
                orgNames = [...new Set([...orgNames, ...mappedNames])];
                hasExplicitFilter = true;
            } else if (isFacilitator && !hasExplicitFilter) {
                return res.status(200).json({ data: [] });
            }
        }

        // Resolve any OrgMasterIds to their OrganizationName from OrganizationMaster & FacilitatorOrgMap
        if (orgIds.length > 0) {
            const idRequest = pool.request();
            const idPlaceholders = orgIds.map((id, idx) => {
                const param = `OrgId${idx}`;
                idRequest.input(param, sql.Int, id);
                return `@${param}`;
            });
            const idList = idPlaceholders.join(', ');

            const resolvedResult = await idRequest.query(`
                SELECT DISTINCT LTRIM(RTRIM(OrganizationName)) AS OrganizationName
                FROM OrganizationMaster
                WHERE OrganizationID IN (${idList})
                  AND OrganizationName IS NOT NULL
                  AND LTRIM(RTRIM(OrganizationName)) <> ''
                UNION
                SELECT DISTINCT LTRIM(RTRIM(OrganizationName)) AS OrganizationName
                FROM FacilitatorOrgMap
                WHERE TRY_CAST(OrgMasterId AS INT) IN (${idList})
                  AND OrganizationName IS NOT NULL
                  AND LTRIM(RTRIM(OrganizationName)) <> ''
            `);

            const resolvedNames = (resolvedResult.recordset || [])
                .map((row) => String(row.OrganizationName || '').trim())
                .filter(Boolean);

            orgNames = [...new Set([...orgNames, ...resolvedNames])];
        }

        // If filter criteria were supplied (or user is a facilitator) but nothing matched, return empty set
        if (hasExplicitFilter && orgNames.length === 0) {
            return res.status(200).json({ data: [] });
        }

        const request = pool.request();
        let queryText = 'SELECT * FROM WorktrailclientData';
        if (orgNames.length > 0) {
            const paramPlaceholders = orgNames.map((name, index) => {
                const paramName = `Contributor${index}`;
                request.input(paramName, sql.VarChar(255), name);
                return `@${paramName}`;
            });
            queryText += ` WHERE LTRIM(RTRIM(Contributor)) IN (${paramPlaceholders.join(', ')})`;
        }
        queryText += ' ORDER BY Sno DESC';

        const result = await request.query(queryText);

        return res.status(200).json({ data: result.recordset });
    } catch (error) {
        console.error('Error fetching client data:', error);
        return res.status(500).json({ message: 'Database query failed.' });
    }
};
