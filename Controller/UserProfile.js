import { sql, pool, poolConnect } from '../DatabaseConfig/DB.js';

const PROFILE_COLUMNS = `
    id,
    username,
    password,
    EmailID,
    FirstName,
    LastName,
    CompanyName,
    CompanyCode,
    GSTNumber,
    Address,
    City,
    State,
    Country,
    ZIPcode,
    Usertype,
    activestatus,
    created_at
`;

const resolveAuthenticatedUser = async (reqUser) => {
    const rawId = Number(reqUser?.id ?? reqUser?.userId);
    const userId = Number.isInteger(rawId) && rawId > 0 ? rawId : null;
    const rawEmail = String(reqUser?.EmailID || reqUser?.email || '').trim();
    const email = rawEmail || null;

    if (!userId && !email) {
        return null;
    }

    await poolConnect;
    const request = pool.request();
    request.input('id', sql.Int, userId);
    request.input('EmailID', sql.VarChar(255), email);

    const result = await request.query(`
        SELECT TOP 1 ${PROFILE_COLUMNS}
        FROM Worktrialusers
        WHERE (@id IS NOT NULL AND @EmailID IS NOT NULL AND id = @id AND LOWER(LTRIM(RTRIM(EmailID))) = LOWER(@EmailID))
           OR (@EmailID IS NOT NULL AND LOWER(LTRIM(RTRIM(EmailID))) = LOWER(@EmailID))
           OR (@id IS NOT NULL AND @EmailID IS NULL AND id = @id)
        ORDER BY
            CASE
                WHEN @id IS NOT NULL AND @EmailID IS NOT NULL AND id = @id AND LOWER(LTRIM(RTRIM(EmailID))) = LOWER(@EmailID) THEN 0
                WHEN @EmailID IS NOT NULL AND LOWER(LTRIM(RTRIM(EmailID))) = LOWER(@EmailID) THEN 1
                ELSE 2
            END
    `);

    return result.recordset?.[0] || null;
};

const toNullableTrimmed = (value, maxLen = 255) => {
    if (value === undefined || value === null) return null;
    const trimmed = String(value).trim();
    if (!trimmed) return null;
    return trimmed.slice(0, maxLen);
};

/**
 * GET /api/users/profile
 * Fetches profile data for the currently authenticated user (any Usertype).
 */
export const getUserProfile = async (req, res) => {
    if (req.method !== 'GET') {
        return res.status(405).json({ message: 'Method Not Allowed' });
    }

    try {
        const user = await resolveAuthenticatedUser(req.user);
        if (!user) {
            return res.status(404).json({ message: 'User profile not found.' });
        }

        return res.status(200).json({
            message: 'Profile fetched successfully.',
            data: user,
            user
        });
    } catch (error) {
        console.error('Error fetching user profile:', error);
        return res.status(500).json({
            message: 'Unable to fetch user profile.',
            error: error.message || error
        });
    }
};


export const updateUserProfile = async (req, res) => {
    if (!['PUT', 'POST', 'PATCH'].includes(req.method)) {
        return res.status(405).json({ message: 'Method Not Allowed' });
    }

    try {
        const existingUser = await resolveAuthenticatedUser(req.user);
        if (!existingUser) {
            return res.status(404).json({ message: 'User profile not found.' });
        }

        const body = req.body && typeof req.body === 'object' ? req.body : {};

        const firstName = toNullableTrimmed(body.FirstName, 100);
        const lastName = toNullableTrimmed(body.LastName, 100);
        const companyCode = toNullableTrimmed(body.CompanyCode, 100);
        const gstNumber = toNullableTrimmed(body.GSTNumber, 50);
        const address = toNullableTrimmed(body.Address, 500);
        const city = toNullableTrimmed(body.City, 100);
        const state = toNullableTrimmed(body.State, 100);
        const country = toNullableTrimmed(body.Country, 100);
        const zipCode = toNullableTrimmed(body.ZIPcode, 30);

        // Password can be updated only when provided and non-empty
        const hasPasswordField = typeof body.password === 'string' && body.password.trim().length > 0;
        const newPassword = hasPasswordField ? body.password.trim() : null;

        if (hasPasswordField && (newPassword.length < 6 || newPassword.length > 50)) {
            return res.status(400).json({
                message: 'Password must be between 6 and 50 characters.'
            });
        }

        const updateRequest = pool.request();
        updateRequest.input('id', sql.Int, existingUser.id);
        updateRequest.input('FirstName', sql.VarChar(100), firstName);
        updateRequest.input('LastName', sql.VarChar(100), lastName);
        updateRequest.input('CompanyCode', sql.VarChar(100), companyCode);
        updateRequest.input('GSTNumber', sql.VarChar(50), gstNumber);
        updateRequest.input('Address', sql.VarChar(500), address);
        updateRequest.input('City', sql.VarChar(100), city);
        updateRequest.input('State', sql.VarChar(100), state);
        updateRequest.input('Country', sql.VarChar(100), country);
        updateRequest.input('ZIPcode', sql.VarChar(30), zipCode);

        if (hasPasswordField) {
            updateRequest.input('password', sql.VarChar(255), newPassword);
        }

        // EmailID and CompanyName are intentionally excluded from SET
        const updateQuery = `
            UPDATE Worktrialusers
            SET
                FirstName = @FirstName,
                LastName = @LastName,
                CompanyCode = @CompanyCode,
                GSTNumber = @GSTNumber,
                Address = @Address,
                City = @City,
                State = @State,
                Country = @Country,
                ZIPcode = @ZIPcode
                ${hasPasswordField ? ', password = @password' : ''}
            OUTPUT
                inserted.id,
                inserted.username,
                inserted.password,
                inserted.EmailID,
                inserted.FirstName,
                inserted.LastName,
                inserted.CompanyName,
                inserted.CompanyCode,
                inserted.GSTNumber,
                inserted.Address,
                inserted.City,
                inserted.State,
                inserted.Country,
                inserted.ZIPcode,
                inserted.Usertype,
                inserted.activestatus,
                inserted.created_at
            WHERE id = @id
        `;

        const result = await updateRequest.query(updateQuery);
        const updatedUser = result.recordset?.[0];

        if (!updatedUser) {
            return res.status(404).json({ message: 'User profile not found.' });
        }

        if (req.session && req.session.user) {
            req.session.user = {
                ...req.session.user,
                CompanyCode: updatedUser.CompanyCode || ''
            };
        }

        return res.status(200).json({
            message: 'Profile updated successfully.',
            data: updatedUser,
            user: updatedUser
        });
    } catch (error) {
        console.error('Error updating user profile:', error);
        return res.status(500).json({
            message: 'Failed to update profile.',
            error: error.message || error
        });
    }
};

export const getManagementClientProfiles = async (req, res) => {
    try {
        await poolConnect;
        const result = await pool.request().query(`
            SELECT
                id,
                username,
                EmailID,
                FirstName,
                LastName,
                CompanyName,
                CompanyCode,
                GSTNumber,
                Address,
                City,
                State,
                Country,
                ZIPcode,
                Usertype,
                activestatus,
                created_at
            FROM Worktrialusers
            WHERE GSTNumber IS NOT NULL
              AND LTRIM(RTRIM(GSTNumber)) <> ''
              AND LOWER(LTRIM(RTRIM(Usertype))) IN ('client', 'internalclient', 'internetclient')
            ORDER BY created_at DESC, id DESC
        `);

        return res.status(200).json({
            profiles: result.recordset || []
        });
    } catch (error) {
        console.error('getManagementClientProfiles error:', error);
        return res.status(500).json({
            message: 'Failed to load client profiles.',
            error: error.message || error
        });
    }
};

export default { getUserProfile, updateUserProfile, getManagementClientProfiles };
