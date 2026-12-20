import { sql, pool, poolConnect } from '../DatabaseConfig/DB.js'

export const ContributorAdminFormDynamic = async (req, res) => {
    if (req.method !== 'POST') {
        return res.status(405).json({ message: 'Method Not Allowed' });
    }

    const { Contributor, Contributors } = req.body || {};
    const contributorList = Array.isArray(Contributors)
        ? [...new Set(Contributors.map(c => String(c || '').trim()).filter(Boolean))]
        : [];

    if (!Contributor && contributorList.length === 0) {
        return res.status(400).json({
            message: "Missing required field: Contributor or Contributors must be provided in the request body."
        });
    }

    try {
        await poolConnect;
        const request = pool.request();

        let selectQuery = '';
        if (contributorList.length > 0) {
            const placeholders = contributorList.map((name, idx) => {
                const paramName = `Contributor${idx}`;
                request.input(paramName, sql.NVarChar(150), name);
                return `@${paramName}`;
            });
            selectQuery = `
                SELECT MIN(Id) AS SortOrder, DBFieldName, MAX(DisplayFieldName) AS DisplayFieldName
                FROM WorktrailColumnsmap
                WHERE LTRIM(RTRIM(Contributor)) IN (${placeholders.join(', ')})
                GROUP BY DBFieldName
                ORDER BY MIN(Id) ASC
            `;
        } else {
            request.input('Contributor', sql.NVarChar(150), Contributor);
            selectQuery = `
                SELECT DBFieldName, DisplayFieldName
                FROM WorktrailColumnsmap
                WHERE LTRIM(RTRIM(Contributor)) = LTRIM(RTRIM(@Contributor))
                ORDER BY Id ASC
            `;
        }

        const result = await request.query(selectQuery);

        return res.status(200).json({
            data: (result.recordset || []).map(({ DBFieldName, DisplayFieldName }) => ({
                DBFieldName,
                DisplayFieldName
            })),
            message: 'Fields fetched successfully'
        });
    } catch (error) {
        console.error('Error fetching fields from WorktrailColumnsmap:', error);
        return res.status(500).json({
            message: 'Internal server error',
            error: error.message || error
        });
    }
}
