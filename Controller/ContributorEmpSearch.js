import { sql, pool, poolConnect } from '../DatabaseConfig/DB.js'

export const ContributorEmpSearch = async (req, res) => {
    if (req.method !== 'POST') {
        return res.status(405).json({ message: 'Method Not Allowed' });
    }

    // Accept EmployeeCode, Contributor, Contributors (array), and Name from request body
    const { EmployeeCode, Contributor, Contributors, Name } = req.body || {};

    const contributorList = Array.isArray(Contributors)
        ? [...new Set(Contributors.map(c => String(c || '').trim()).filter(Boolean))]
        : [];

    if (!EmployeeCode && !Contributor && contributorList.length === 0 && !Name) {
        return res.status(400).json({ message: 'At least one of EmployeeCode, Contributor, Contributors, or Name is required.' });
    }

    try {
        await poolConnect;
        const request = pool.request();

        let query = `
            SELECT 
                FirstName,
                MiddleName,
                LastName,
                Email,
                MobileNo,
                Department,
                FORMAT(DateOfJoining, 'yyyy-MM-dd') AS DateOfJoining,
                LastPositionHeld,
                FORMAT(DateOfLeaving, 'yyyy-MM-dd') AS DateOfLeaving,
                LastSalaryAnnual,
                EmployeeCode,
                ExitFormalities,
                EmploymentType,
                AnyBehaviourIssue,
                EligibilityToRehire,
                HRComments,
                Contributor 
            FROM WorktrailcontributorData
        `;

        let whereClauses = [];
        if (EmployeeCode) {
            request.input('EmployeeCode', sql.VarChar(50), EmployeeCode);
            whereClauses.push('EmployeeCode = @EmployeeCode');
        }
        if (contributorList.length > 0) {
            const placeholders = contributorList.map((name, idx) => {
                const paramName = `ContributorItem${idx}`;
                request.input(paramName, sql.VarChar(500), name);
                return `@${paramName}`;
            });
            whereClauses.push(`LTRIM(RTRIM(Contributor)) IN (${placeholders.join(', ')})`);
        } else if (Contributor) {
            request.input('Contributor', sql.VarChar(500), Contributor);
            whereClauses.push('LTRIM(RTRIM(Contributor)) = LTRIM(RTRIM(@Contributor))');
        }
        // Search Name in any of FirstName, MiddleName, LastName fields (partial, case-insensitive)
        if (Name) {
            request.input('Name', sql.VarChar(100), `%${Name}%`);
            whereClauses.push('(FirstName LIKE @Name OR MiddleName LIKE @Name OR LastName LIKE @Name)');
        }

        if (whereClauses.length > 0) {
            query += ` WHERE ${whereClauses.join(' AND ')}`;
        }

        query += ' ORDER BY Sno DESC';

        const result = await request.query(query);

        // Remove keys with null values from each record before sending
        const cleanedData = (result.recordset || []).map(record => {
            // Remove keys where value is null
            return Object.fromEntries(
                Object.entries(record).filter(([_, v]) => v !== null && v !== undefined)
            );
        });

        return res.status(200).json({
            message: 'Contributor data fetched successfully.',
            data: cleanedData
        });
    } catch (error) {
        console.error('Error fetching contributor data:', error);
        return res.status(500).json({
            message: 'Internal server error.',
            error: error.message || error
        });
    }
}
