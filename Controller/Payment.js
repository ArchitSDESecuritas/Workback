import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import Razorpay from 'razorpay';
import { sql, pool, poolConnect } from '../DatabaseConfig/DB.js';
import { sendPaymentStatusEmail } from '../Services/PaymentEmailService.js';
import { createPaymentInvoicePdf } from '../Services/PaymentInvoiceService.js';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const paymentInvoicesDir = path.join(backendRoot, 'PaymentInvoices');
const safePaymentIdPattern = /^[A-Za-z0-9_-]{4,80}$/;
const safePaymentInvoiceFilePattern = /^[A-Za-z0-9_-]{4,80}\.pdf$/i;

const resolvePaymentInvoicePath = async (razorpayPaymentId) => {
    const cleanPaymentId = String(razorpayPaymentId || '').trim();
    if (!safePaymentIdPattern.test(cleanPaymentId)) {
        throw new Error('Invalid Razorpay Payment ID format.');
    }
    const fileName = `${cleanPaymentId}.pdf`;
    if (!safePaymentInvoiceFilePattern.test(fileName)) {
        throw new Error('Invalid payment invoice filename.');
    }
    await fs.mkdir(paymentInvoicesDir, { recursive: true });
    const actualFolderPath = await fs.realpath(paymentInvoicesDir);
    const targetPath = path.join(actualFolderPath, fileName);
    if (path.dirname(targetPath) !== actualFolderPath) {
        throw new Error('Invalid payment invoice file path.');
    }
    return { actualFolderPath, targetPath, fileName, cleanPaymentId };
};

const getRequiredText = (value) => typeof value === 'string' && value.trim().length > 0;
const isValidEmail = (value) => typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

const safeLogValue = (value, maxLength = 500) => String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .slice(0, maxLength);

const logErrorDetails = (label, error) => {
    const status = Number(error?.statusCode || error?.response?.status);
    console.error(label, {
        message: safeLogValue(error?.message),
        code: safeLogValue(error?.code, 100),
        status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined
    });
};

export const createPaymentOrder = async (req, res) => {
    // Ensure req.body is always an object before destructuring
    const {
        candidateName,
        email,
        phone,
        organizationId,
        amount,
        candidateCount
    } = typeof req.body === 'object' && req.body !== null ? req.body : {};

    const numericOrganizationId = Number(organizationId);
    const numericCandidateCount = Number(candidateCount) || 1;
    const numericAmount = Number(amount);

    if (!getRequiredText(candidateName) || !isValidEmail(email) || !Number.isInteger(numericOrganizationId) || numericOrganizationId <= 0 || !Number.isInteger(numericCandidateCount) || numericCandidateCount <= 0) {
        return res.status(400).json({ message: 'Candidate name, valid email, organization, and candidate count are required.' });
    }

    if (!process.env.RAZORPAY_API_KEY || !process.env.RAZORPAY_SECRET_KEY) {
        return res.status(500).json({ message: 'Payment gateway is not configured on the server.' });
    }

    const amountInPaise = Math.round(numericAmount * 100);
    if (amountInPaise < 100) {
        return res.status(400).json({ message: 'The minimum payment amount is INR 1.' });
    }

    try {
        const razorpay = new Razorpay({
            key_id: process.env.RAZORPAY_API_KEY,
            key_secret: process.env.RAZORPAY_SECRET_KEY
        });
        const razorpayOrderPayload = {
            amount: amountInPaise,
            currency: 'INR',
            receipt: `candidate_${Date.now()}`,
            notes: { candidateName: candidateName.trim() }
        };
        await poolConnect;
        const organizationRequest = pool.request();
        organizationRequest.input('OrganizationID', sql.Int, numericOrganizationId);
        const organizationResult = await organizationRequest.query(`
            SELECT TOP 1 Amount
            FROM OrganizationMaster
            WHERE OrganizationID = @OrganizationID AND IsDeleted = '0'
        `);
        if (!organizationResult.recordset.length || !Number.isFinite(Number(organizationResult.recordset[0].Amount))) {
            return res.status(400).json({ message: 'Selected organization pricing was not found.' });
        }
        const masterAmount = Number(organizationResult.recordset[0].Amount);
        const userRole = String(req.user?.Usertype || '').toLowerCase().trim().replace(/[\s_-]+/g, '');
        const unitBaseAmount = Number(masterAmount.toFixed(2));
        const unitGstAmount = userRole === 'client'
            ? Number((unitBaseAmount * 0.18).toFixed(2))
            : 0;
        const expectedAmount = Number(((unitBaseAmount + unitGstAmount) * numericCandidateCount).toFixed(2));
        if (!Number.isFinite(numericAmount) || Math.abs(numericAmount - expectedAmount) > 0.01) {
            return res.status(400).json({ message: 'Payment amount does not match the selected organization pricing.' });
        }

        const order = await razorpay.orders.create(razorpayOrderPayload);

        const request = pool.request();
        request.input('CandidateName', sql.NVarChar(200), candidateName.trim());
        request.input('Email', sql.VarChar(255), email.trim());
        request.input('Phone', sql.VarChar(30), getRequiredText(phone) ? phone.trim() : null);
        request.input('OrganizationID', sql.Int, numericOrganizationId);
        request.input('Amount', sql.Decimal(18, 2), expectedAmount.toFixed(2));
        request.input('Currency', sql.Char(3), 'INR');
        request.input('RazorpayOrderID', sql.VarChar(80), order.id);

        await request.query(`
            INSERT INTO PaymentTransactions
                (CandidateName, Email, Phone, OrganizationID, Amount, Currency, RazorpayOrderID, Status, InvoiceStatus)
            VALUES
                (@CandidateName, @Email, @Phone, @OrganizationID, @Amount, @Currency, @RazorpayOrderID, 'Created', 'Pending')
        `);

        const responsePayload = {
            key: process.env.RAZORPAY_API_KEY,
            orderId: order.id,
            amount: order.amount,
            currency: order.currency,
            candidateName: candidateName.trim()
        };
        return res.status(201).json(responsePayload);
    } catch (error) {
        logErrorDetails('[Payment/CreateOrder] Error:', error);
        return res.status(500).json({ message: 'Unable to create payment order.' });
    }
};

export const verifyPayment = async (req, res) => {
    const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body;

    console.log('[Payment/Verify] Request received:', {
        hasOrderId: Boolean(orderId),
        hasPaymentId: Boolean(paymentId),
        hasSignature: Boolean(signature)
    });

    if (!orderId || !paymentId || !signature) {
        return res.status(400).json({ message: 'Payment verification details are required.' });
    }
    if (!process.env.RAZORPAY_SECRET_KEY) {
        return res.status(500).json({ message: 'Payment gateway is not configured on the server.' });
    }

    const expectedSignature = crypto
        .createHmac('sha256', process.env.RAZORPAY_SECRET_KEY)
        .update(`${orderId}|${paymentId}`)
        .digest('hex');
    const expectedSignatureBuffer = Buffer.from(expectedSignature);
    const receivedSignatureBuffer = Buffer.from(signature);
    const isValid = expectedSignatureBuffer.length === receivedSignatureBuffer.length &&
        crypto.timingSafeEqual(expectedSignatureBuffer, receivedSignatureBuffer);
    console.log('[Payment/Verify] Signature validation completed:', { isValid });

    if (!isValid) {
        return res.status(400).json({ message: 'Payment verification failed.' });
    }

    try {
        await poolConnect;
        const request = pool.request();
        request.input('RazorpayOrderID', sql.VarChar(80), orderId);
        request.input('RazorpayPaymentID', sql.VarChar(80), paymentId);
        request.input('RazorpaySignature', sql.VarChar(255), signature);

        const result = await request.query(`
            UPDATE PaymentTransactions
            SET RazorpayPaymentID = @RazorpayPaymentID,
                RazorpaySignature = @RazorpaySignature,
                Status = 'Paid',
                InvoiceStatus = CASE WHEN InvoiceStatus = 'Downloaded' THEN 'Downloaded' ELSE 'Generated' END,
                FailureReason = NULL,
                PaidAt = SYSUTCDATETIME(),
                UpdatedAt = SYSUTCDATETIME()
            OUTPUT INSERTED.TransactionID, INSERTED.OrganizationID, INSERTED.RazorpayOrderID,
                   INSERTED.Status, INSERTED.CandidateName, INSERTED.Email, INSERTED.Amount,
                   INSERTED.Currency, INSERTED.RazorpayPaymentID, INSERTED.InvoiceStatus,
                   INSERTED.CreatedAt, INSERTED.PaidAt, DELETED.Status AS PreviousStatus
            WHERE RazorpayOrderID = @RazorpayOrderID
        `);

        if (result.recordset.length === 0) {
            const responsePayload = { message: 'Payment order was not found.' };
            return res.status(404).json(responsePayload);
        }
        const transaction = result.recordset[0];
        let emailSent = false;
        if (transaction.PreviousStatus !== 'Paid') {
            try {
                await enrichTransactionForSlip(transaction, req.user?.Usertype);
                await sendPaymentStatusEmail(transaction, 'Paid');
                emailSent = true;
            } catch (emailError) {
                logErrorDetails('[Payment/Verify] Confirmation email error:', emailError);
            }
        }
        const { PreviousStatus, ...publicTransaction } = transaction;
        const responsePayload = {
            message: 'Payment verified successfully.',
            transaction: publicTransaction,
            emailSent
        };
        console.log('[Payment/Verify] Payment verification completed:', { emailSent });
        return res.status(200).json(responsePayload);
    } catch (error) {
        logErrorDetails('[Payment/Verify] Error:', error);
        return res.status(500).json({ message: 'Unable to verify payment.' });
    }
};

export const reportPaymentFailure = async (req, res) => {
    const { razorpay_order_id: orderId, razorpay_payment_id: paymentId } = req.body || {};
    if (!getRequiredText(orderId) || !getRequiredText(paymentId)) {
        return res.status(400).json({ message: 'Payment order and payment IDs are required.' });
    }
    if (!process.env.RAZORPAY_API_KEY || !process.env.RAZORPAY_SECRET_KEY) {
        return res.status(500).json({ message: 'Payment gateway is not configured on the server.' });
    }

    try {
        const razorpay = new Razorpay({
            key_id: process.env.RAZORPAY_API_KEY,
            key_secret: process.env.RAZORPAY_SECRET_KEY
        });
        const payment = await razorpay.payments.fetch(paymentId);
        if (payment.order_id !== orderId || payment.status !== 'failed') {
            return res.status(400).json({ message: 'The payment gateway has not confirmed a failed payment for this order.' });
        }

        await poolConnect;
        const request = pool.request();
        request.input('RazorpayOrderID', sql.VarChar(80), orderId);
        request.input('RazorpayPaymentID', sql.VarChar(80), paymentId);
        request.input(
            'FailureReason',
            sql.NVarChar(500),
            (payment.error_description || payment.error_reason || 'Payment was declined.').slice(0, 500)
        );
        const result = await request.query(`
            UPDATE PaymentTransactions
            SET RazorpayPaymentID = @RazorpayPaymentID,
                Status = 'Failed',
                FailureReason = @FailureReason,
                UpdatedAt = SYSUTCDATETIME()
            OUTPUT INSERTED.TransactionID, INSERTED.RazorpayOrderID, INSERTED.Status,
                   INSERTED.CandidateName, INSERTED.Email, INSERTED.Amount, INSERTED.Currency,
                   INSERTED.RazorpayPaymentID, INSERTED.FailureReason, DELETED.Status AS PreviousStatus
            WHERE RazorpayOrderID = @RazorpayOrderID AND Status <> 'Paid'
        `);

        if (result.recordset.length === 0) {
            const lookup = pool.request();
            lookup.input('RazorpayOrderID', sql.VarChar(80), orderId);
            const existing = await lookup.query(`
                SELECT TOP 1 Status FROM PaymentTransactions WHERE RazorpayOrderID = @RazorpayOrderID
            `);
            if (!existing.recordset.length) {
                return res.status(404).json({ message: 'Payment order was not found.' });
            }
            if (existing.recordset[0].Status === 'Paid') {
                return res.status(409).json({ message: 'A successful payment cannot be marked as failed.' });
            }
            return res.status(200).json({ message: 'Payment failure was already recorded.', emailSent: false });
        }

        const transaction = result.recordset[0];
        let emailSent = false;
        if (transaction.PreviousStatus !== 'Failed') {
            try {
                await sendPaymentStatusEmail(transaction, 'Failed', transaction.FailureReason);
                emailSent = true;
            } catch (emailError) {
                logErrorDetails('[Payment/Failure] Failure email error:', emailError);
            }
        }

        return res.status(200).json({
            message: 'Payment failure recorded.',
            emailSent
        });
    } catch (error) {
        logErrorDetails('[Payment/Failure] Error:', error);
        return res.status(500).json({ message: 'Unable to record the payment failure.' });
    }
};

export const getPaymentTransaction = async (req, res) => {
    try {
        await poolConnect;
        const request = pool.request();
        request.input('RazorpayOrderID', sql.VarChar(80), req.params.orderId);
        const result = await request.query(`
            SELECT TransactionID, CandidateName, Email, Phone, OrganizationID, Amount,
                   Currency, RazorpayOrderID, RazorpayPaymentID, Status, FailureReason,
                   CreatedAt, PaidAt, UpdatedAt
            FROM PaymentTransactions
            WHERE RazorpayOrderID = @RazorpayOrderID
        `);
        if (result.recordset.length === 0) {
            const responsePayload = { message: 'Payment transaction was not found.' };
            return res.status(404).json(responsePayload);
        }
        const responsePayload = { data: result.recordset[0] };
        return res.status(200).json(responsePayload);
    } catch (error) {
        logErrorDetails('[Payment/Transaction] Error:', error);
        return res.status(500).json({ message: 'Unable to retrieve payment transaction.' });
    }
};

const computeTransactionFareBreakdown = (transaction, userRole) => {
    const totalAmount = Number(transaction.Amount) || 0;
    const rawGstPercent = Number(transaction.GSTPercent);
    const masterUnitAmount = Number(transaction.MasterUnitAmount);
    const quantity = Math.max(1, Number(transaction.Quantity) || 1);
    const normalizedRole = String(userRole || '').toLowerCase().trim().replace(/[\s_-]+/g, '');
    const isStandardClient = normalizedRole === 'client';
    const effectiveGstPercent = Number.isFinite(rawGstPercent) && rawGstPercent > 0 ? rawGstPercent : 18;

    let hasGst = false;
    if (Number.isFinite(masterUnitAmount) && masterUnitAmount > 0) {
        const expectedBaseTotal = Number((masterUnitAmount * quantity).toFixed(2));
        const expectedWithGstTotal = Number((expectedBaseTotal * (1 + effectiveGstPercent / 100)).toFixed(2));
        hasGst = Math.abs(totalAmount - expectedWithGstTotal) < Math.abs(totalAmount - expectedBaseTotal);
    } else if (isStandardClient) {
        hasGst = true;
    }

    const gstPercent = hasGst ? effectiveGstPercent : 0;
    const gstAmount = hasGst
        ? Number(((totalAmount * gstPercent) / (100 + gstPercent)).toFixed(2))
        : 0;
    const subtotalAmount = Number(Math.max(0, totalAmount - gstAmount).toFixed(2));

    return {
        GSTPercent: gstPercent,
        GstAmount: gstAmount,
        SubtotalAmount: subtotalAmount
    };
};

const enrichTransactionForSlip = async (transaction, userRole) => {
    const orgId = Number(transaction?.OrganizationID);
    if (Number.isInteger(orgId) && orgId > 0) {
        const orgRequest = pool.request();
        orgRequest.input('OrganizationID', sql.Int, orgId);
        const orgResult = await orgRequest.query(`
            SELECT TOP 1 GSTPercent, Amount AS MasterUnitAmount
            FROM OrganizationMaster
            WHERE OrganizationID = @OrganizationID
        `);
        if (orgResult.recordset?.length) {
            transaction.GSTPercent = orgResult.recordset[0].GSTPercent;
            transaction.MasterUnitAmount = orgResult.recordset[0].MasterUnitAmount;
        }
    }

    let resolvedRole = userRole;
    if (!resolvedRole && transaction?.Email) {
        const userReq = pool.request();
        userReq.input('Email', sql.VarChar(255), String(transaction.Email).trim());
        const userRes = await userReq.query(`
            SELECT TOP 1 Usertype
            FROM Worktrialusers
            WHERE LOWER(LTRIM(RTRIM(EmailID))) = LOWER(@Email)
            ORDER BY activestatus DESC, id DESC
        `);
        resolvedRole = userRes.recordset?.[0]?.Usertype || '';
    }

    if (transaction?.RazorpayOrderID) {
        const employeeReq = pool.request();
        employeeReq.input('OrderID', sql.VarChar(500), transaction.RazorpayOrderID);
        const employeeRes = await employeeReq.query(`
            SELECT FirstName, MiddleName, LastName, EmployeeCode
            FROM WorktrailclientData
            WHERE OrderID = @OrderID
            ORDER BY Sno
        `);
        if (employeeRes.recordset?.length) {
            transaction.Employees = employeeRes.recordset;
            transaction.Quantity = employeeRes.recordset.length;
        }
    }

    if (!transaction.Quantity) {
        const totalAmount = Number(transaction.Amount) || 0;
        const masterUnitAmount = Number(transaction.MasterUnitAmount);
        const rawGstPercent = Number(transaction.GSTPercent);
        const effectiveGstPercent = Number.isFinite(rawGstPercent) && rawGstPercent > 0 ? rawGstPercent : 18;
        const normalizedRole = String(resolvedRole || '').toLowerCase().trim().replace(/[\s_-]+/g, '');
        const isStandardClient = normalizedRole === 'client';
        if (Number.isFinite(masterUnitAmount) && masterUnitAmount > 0 && totalAmount > 0) {
            const unitGst = isStandardClient
                ? Number(((masterUnitAmount * effectiveGstPercent) / 100).toFixed(2))
                : 0;
            const expectedUnitTotal = Number((masterUnitAmount + unitGst).toFixed(2));
            if (expectedUnitTotal > 0) {
                const approxQty = Math.round(totalAmount / expectedUnitTotal);
                if (approxQty >= 1 && Math.abs(approxQty * expectedUnitTotal - totalAmount) <= Math.max(0.05, approxQty * 0.02)) {
                    transaction.Quantity = approxQty;
                }
            }
        }
        if (!transaction.Quantity) {
            transaction.Quantity = 1;
        }
    }

    Object.assign(transaction, computeTransactionFareBreakdown(transaction, resolvedRole));
    return transaction;
};

export const getClientPaymentInvoices = async (req, res) => {
    const email = String(req.user?.EmailID || req.user?.email || '').trim();
    if (!isValidEmail(email)) {
        return res.status(401).json({ message: 'A valid client email is required.' });
    }

    try {
        await poolConnect;
        const request = pool.request();
        request.input('Email', sql.VarChar(255), email);
        const result = await request.query(`
            SELECT p.TransactionID, p.CandidateName, p.Email, p.Amount, p.Currency,
                   p.RazorpayOrderID, p.RazorpayPaymentID, p.InvoiceStatus, p.PaymentInvoice, p.PaidAt, p.CreatedAt,
                   om.GSTPercent,
                   om.Amount AS MasterUnitAmount,
                   (SELECT COUNT(*) FROM WorktrailclientData w WHERE w.OrderID = p.RazorpayOrderID) AS Quantity
            FROM PaymentTransactions p
            LEFT JOIN OrganizationMaster om ON om.OrganizationID = p.OrganizationID
            WHERE LOWER(LTRIM(RTRIM(p.Email))) = LOWER(@Email)
              AND p.Status = 'Paid'
              AND p.InvoiceStatus IN ('Generated', 'Downloaded')
              AND EXISTS (
                  SELECT 1
                  FROM WorktrailclientData w
                  WHERE w.OrderID = p.RazorpayOrderID
              )
            ORDER BY COALESCE(p.PaidAt, p.CreatedAt) DESC
        `);
        const rows = (result.recordset || []).map((row) => ({
            ...row,
            ...computeTransactionFareBreakdown(row, req.user?.Usertype)
        }));
        return res.status(200).json({ data: rows });
    } catch (error) {
        logErrorDetails('[Payment/Invoices] Error:', error);
        return res.status(500).json({ message: 'Unable to retrieve payment invoices.' });
    }
};

export const downloadClientPaymentInvoice = async (req, res) => {
    const email = String(req.user?.EmailID || req.user?.email || '').trim();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : '';
    const razorpayOrderId = typeof body.razorpayOrderId === 'string' ? body.razorpayOrderId.trim() : '';

    if (!isValidEmail(email)) {
        return res.status(401).json({ message: 'A valid client email is required.' });
    }
    if (!getRequiredText(orderId) || !getRequiredText(razorpayOrderId)) {
        return res.status(400).json({ message: 'Order ID and Razorpay order ID are required.' });
    }
    try {
        await poolConnect;
        const lookup = pool.request();
        lookup.input('Email', sql.VarChar(255), email);
        lookup.input('OrderID', sql.VarChar(500), orderId);
        lookup.input('RazorpayOrderID', sql.VarChar(80), razorpayOrderId);
        const invoiceResult = await lookup.query(`
            SELECT TOP 1 p.TransactionID, p.CandidateName, p.Email, p.Amount, p.Currency,
                   p.RazorpayOrderID, p.RazorpayPaymentID, p.PaidAt, p.CreatedAt,
                   om.GSTPercent, om.Amount AS MasterUnitAmount
            FROM PaymentTransactions p
            LEFT JOIN OrganizationMaster om ON om.OrganizationID = p.OrganizationID
            WHERE LOWER(LTRIM(RTRIM(p.Email))) = LOWER(@Email)
              AND p.Status = 'Paid'
              AND p.InvoiceStatus = 'Generated'
              AND p.RazorpayOrderID = @RazorpayOrderID
              AND p.RazorpayOrderID = @OrderID
              AND EXISTS (
                  SELECT 1
                  FROM WorktrailclientData
                  WHERE OrderID = @OrderID
              )
        `);
        if (!invoiceResult.recordset.length) {
            return res.status(404).json({ message: 'A downloadable acknowledgement slip was not found for this order.' });
        }

        const invoice = invoiceResult.recordset[0];
        const employeeRequest = pool.request();
        employeeRequest.input('OrderID', sql.VarChar(500), orderId);
        const employeeResult = await employeeRequest.query(`
            SELECT FirstName, MiddleName, LastName, EmployeeCode
            FROM WorktrailclientData
            WHERE OrderID = @OrderID
            ORDER BY Sno
        `);
        if (!employeeResult.recordset.length) {
            return res.status(404).json({ message: 'No employee records were found for this order.' });
        }
        invoice.Quantity = employeeResult.recordset.length;
        invoice.Employees = employeeResult.recordset;
        Object.assign(invoice, computeTransactionFareBreakdown(invoice, req.user?.Usertype));
        const pdf = createPaymentInvoicePdf(invoice);
        const update = pool.request();
        update.input('Email', sql.VarChar(255), email);
        update.input('OrderID', sql.VarChar(500), orderId);
        update.input('RazorpayOrderID', sql.VarChar(80), razorpayOrderId);
        const updated = await update.query(`
            UPDATE PaymentTransactions
            SET InvoiceStatus = 'Downloaded',
                UpdatedAt = SYSUTCDATETIME()
            OUTPUT INSERTED.TransactionID
            WHERE LOWER(LTRIM(RTRIM(Email))) = LOWER(@Email)
              AND Status = 'Paid'
              AND InvoiceStatus = 'Generated'
              AND RazorpayOrderID = @RazorpayOrderID
              AND RazorpayOrderID = @OrderID
              AND EXISTS (
                  SELECT 1
                  FROM WorktrailclientData
                  WHERE OrderID = @OrderID
              )
        `);
        if (!updated.recordset.length) {
            return res.status(409).json({ message: 'This acknowledgement slip has already been downloaded.' });
        }

        const fileOrderId = razorpayOrderId.replace(/[^A-Za-z0-9_-]/g, '_');
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="Worktrail-Acknowledgement-Slip-${fileOrderId}.pdf"`);
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).send(pdf);
    } catch (error) {
        logErrorDetails('[Payment/InvoiceDownload] Error:', error);
        return res.status(500).json({ message: 'Unable to download the acknowledgement slip.' });
    }
};

export const getManagementAllTransactions = async (_req, res) => {
    try {
        await poolConnect;
        const result = await pool.request().query(`
            SELECT
                p.TransactionID,
                p.CandidateName,
                p.Email,
                p.Phone,
                p.OrganizationID,
                COALESCE(om.OrganizationName, 'Unassigned') AS OrganizationName,
                payer.CompanyName,
                COALESCE(payer.GSTNumber, gstUser.GSTNumber) AS GSTNumber,
                p.Amount,
                p.Currency,
                p.RazorpayOrderID,
                p.RazorpayPaymentID,
                p.Status,
                p.InvoiceStatus,
                p.PaymentInvoice,
                p.FailureReason,
                p.CreatedAt,
                p.PaidAt,
                p.UpdatedAt
            FROM PaymentTransactions p
            LEFT JOIN OrganizationMaster om ON om.OrganizationID = p.OrganizationID
            LEFT JOIN (
                SELECT
                    LOWER(LTRIM(RTRIM(EmailID))) AS NormalizedEmail,
                    MAX(NULLIF(LTRIM(RTRIM(CompanyName)), '')) AS CompanyName,
                    MAX(NULLIF(LTRIM(RTRIM(GSTNumber)), '')) AS GSTNumber
                FROM Worktrialusers
                WHERE activestatus = 1
                  AND LOWER(LTRIM(RTRIM(Usertype))) IN ('client', 'internalclient')
                  AND EmailID IS NOT NULL
                GROUP BY LOWER(LTRIM(RTRIM(EmailID)))
            ) payer ON payer.NormalizedEmail = LOWER(LTRIM(RTRIM(p.Email)))
            LEFT JOIN (
                SELECT
                    LOWER(LTRIM(RTRIM(EmailID))) AS NormalizedEmail,
                    MAX(NULLIF(LTRIM(RTRIM(GSTNumber)), '')) AS GSTNumber
                FROM Worktrialusers
                WHERE EmailID IS NOT NULL
                GROUP BY LOWER(LTRIM(RTRIM(EmailID)))
            ) gstUser ON gstUser.NormalizedEmail = LOWER(LTRIM(RTRIM(p.Email)))
            WHERE p.Status = 'Paid'
            ORDER BY COALESCE(p.PaidAt, p.CreatedAt) DESC, p.TransactionID DESC
        `);

        return res.status(200).json({
            message: 'All transactions retrieved successfully.',
            data: result.recordset || []
        });
    } catch (error) {
        logErrorDetails('[Management/Transactions] Error:', error);
        return res.status(500).json({ message: 'Unable to retrieve payment transactions.' });
    }
};

export const uploadManagementPaymentInvoice = async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const transactionId = body.transactionId !== undefined && body.transactionId !== null && body.transactionId !== ''
        ? Number(body.transactionId)
        : null;
    const razorpayPaymentId = typeof body.razorpayPaymentId === 'string' ? body.razorpayPaymentId.trim() : '';
    const pdfBase64Raw = typeof body.pdfBase64 === 'string' ? body.pdfBase64.trim() : '';

    if (!safePaymentIdPattern.test(razorpayPaymentId)) {
        return res.status(400).json({ message: 'A valid Razorpay Payment ID is required to upload a payment invoice.' });
    }
    if (transactionId !== null && (!Number.isInteger(transactionId) || transactionId <= 0)) {
        return res.status(400).json({ message: 'Transaction ID must be a positive integer.' });
    }
    if (!pdfBase64Raw) {
        return res.status(400).json({ message: 'PDF base64 content is required.' });
    }

    const dataUriMatch = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(pdfBase64Raw);
    if (dataUriMatch && dataUriMatch[1].toLowerCase() !== 'application/pdf') {
        return res.status(400).json({ message: 'Only PDF files are allowed for payment invoices.' });
    }
    const encodedPdf = (dataUriMatch ? dataUriMatch[2] : pdfBase64Raw).replace(/\s/g, '');
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encodedPdf)) {
        return res.status(400).json({ message: 'Uploaded file does not contain valid base64 PDF data.' });
    }

    const pdfBuffer = Buffer.from(encodedPdf, 'base64');
    if (pdfBuffer.toString('base64') !== encodedPdf) {
        return res.status(400).json({ message: 'Uploaded file does not contain valid base64 PDF data.' });
    }
    if (!pdfBuffer.length || pdfBuffer.length > 10 * 1024 * 1024) {
        return res.status(400).json({ message: 'Payment invoice PDF must be between 1 byte and 10 MB.' });
    }
    if (pdfBuffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
        return res.status(400).json({ message: 'Uploaded file must be a valid PDF document.' });
    }

    try {
        await poolConnect;
        const lookup = pool.request();
        lookup.input('RazorpayPaymentID', sql.VarChar(80), razorpayPaymentId);
        lookup.input('TransactionID', sql.Int, transactionId);

        const existingResult = await lookup.query(`
            SELECT TOP 1 TransactionID, RazorpayOrderID, RazorpayPaymentID, PaymentInvoice
            FROM PaymentTransactions
            WHERE RazorpayPaymentID = @RazorpayPaymentID
              AND (@TransactionID IS NULL OR TransactionID = @TransactionID)
        `);
        if (!existingResult.recordset?.length) {
            return res.status(404).json({ message: 'Matching payment transaction was not found.' });
        }

        const matchedTxn = existingResult.recordset[0];
        const existingInvoiceState = String(matchedTxn.PaymentInvoice || '').trim().toLowerCase();
        if (existingInvoiceState === 'generated' || existingInvoiceState === 'downloaded') {
            return res.status(409).json({
                message: 'A payment invoice has already been uploaded for this transaction and cannot be re-uploaded.'
            });
        }

        const { targetPath, fileName } = await resolvePaymentInvoicePath(matchedTxn.RazorpayPaymentID);
        await fs.writeFile(targetPath, pdfBuffer);

        const updateReq = pool.request();
        updateReq.input('TransactionID', sql.Int, matchedTxn.TransactionID);
        updateReq.input('RazorpayPaymentID', sql.VarChar(80), matchedTxn.RazorpayPaymentID);
        const updateResult = await updateReq.query(`
            UPDATE PaymentTransactions
            SET PaymentInvoice = 'Generated',
                UpdatedAt = SYSUTCDATETIME()
            OUTPUT INSERTED.TransactionID
            WHERE TransactionID = @TransactionID
              AND RazorpayPaymentID = @RazorpayPaymentID
              AND (PaymentInvoice IS NULL OR LOWER(LTRIM(RTRIM(PaymentInvoice))) NOT IN ('generated', 'downloaded'))
        `);
        if (!updateResult.recordset?.length) {
            return res.status(409).json({
                message: 'A payment invoice has already been uploaded for this transaction and cannot be re-uploaded.'
            });
        }

        return res.status(200).json({
            message: 'Payment invoice PDF uploaded and generated successfully.',
            data: {
                TransactionID: matchedTxn.TransactionID,
                RazorpayOrderID: matchedTxn.RazorpayOrderID,
                RazorpayPaymentID: matchedTxn.RazorpayPaymentID,
                PaymentInvoice: 'Generated',
                fileName
            }
        });
    } catch (error) {
        logErrorDetails('[Management/PaymentInvoiceUpload] Error:', error);
        return res.status(500).json({ message: 'Unable to upload payment invoice.' });
    }
};

export const getUploadedPaymentInvoiceBase64 = async (req, res) => {
    const email = String(req.user?.EmailID || req.user?.email || '').trim();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const razorpayPaymentId = typeof body.razorpayPaymentId === 'string' ? body.razorpayPaymentId.trim() : '';

    if (!isValidEmail(email)) {
        return res.status(401).json({ message: 'A valid client email is required.' });
    }
    if (!safePaymentIdPattern.test(razorpayPaymentId)) {
        return res.status(400).json({ message: 'A valid Razorpay Payment ID is required.' });
    }

    try {
        await poolConnect;
        const request = pool.request();
        request.input('Email', sql.VarChar(255), email);
        request.input('RazorpayPaymentID', sql.VarChar(80), razorpayPaymentId);

        const result = await request.query(`
            SELECT TOP 1 TransactionID, RazorpayOrderID, RazorpayPaymentID, PaymentInvoice
            FROM PaymentTransactions
            WHERE LOWER(LTRIM(RTRIM(Email))) = LOWER(@Email)
              AND Status = 'Paid'
              AND RazorpayPaymentID = @RazorpayPaymentID
        `);

        if (!result.recordset?.length) {
            return res.status(404).json({ message: 'Payment transaction was not found.' });
        }

        const record = result.recordset[0];
        const currentPaymentInvoiceState = String(record.PaymentInvoice || '').trim().toLowerCase();
        if (currentPaymentInvoiceState === 'downloaded') {
            return res.status(409).json({ message: 'This payment invoice has already been downloaded.' });
        }
        if (currentPaymentInvoiceState !== 'generated') {
            return res.status(404).json({ message: 'Payment invoice has not been generated yet.' });
        }

        const { actualFolderPath, fileName } = await resolvePaymentInvoicePath(record.RazorpayPaymentID);
        const entries = await fs.readdir(actualFolderPath, { withFileTypes: true });
        const fileEntry = entries.find((entry) => entry.isFile() && entry.name.toLowerCase() === fileName.toLowerCase());
        if (!fileEntry) {
            return res.status(404).json({ message: 'Uploaded payment invoice PDF file was not found.' });
        }

        const actualFilePath = await fs.realpath(path.join(actualFolderPath, fileEntry.name));
        const relativePath = path.relative(actualFolderPath, actualFilePath);
        if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
            return res.status(400).json({ message: 'Invalid payment invoice file path.' });
        }

        const buffer = await fs.readFile(actualFilePath);

        const markDownloadedReq = pool.request();
        markDownloadedReq.input('TransactionID', sql.Int, record.TransactionID);
        markDownloadedReq.input('Email', sql.VarChar(255), email);
        markDownloadedReq.input('RazorpayPaymentID', sql.VarChar(80), record.RazorpayPaymentID);
        const markResult = await markDownloadedReq.query(`
            UPDATE PaymentTransactions
            SET PaymentInvoice = 'Downloaded',
                UpdatedAt = SYSUTCDATETIME()
            OUTPUT INSERTED.TransactionID
            WHERE TransactionID = @TransactionID
              AND LOWER(LTRIM(RTRIM(Email))) = LOWER(@Email)
              AND Status = 'Paid'
              AND RazorpayPaymentID = @RazorpayPaymentID
              AND LOWER(LTRIM(RTRIM(PaymentInvoice))) = 'generated'
        `);
        if (!markResult.recordset?.length) {
            return res.status(409).json({ message: 'This payment invoice has already been downloaded.' });
        }

        return res.status(200).json({
            message: 'Payment invoice retrieved successfully.',
            data: {
                fileName: fileEntry.name,
                mimeType: 'application/pdf',
                base64: buffer.toString('base64'),
                PaymentInvoice: 'Downloaded'
            }
        });
    } catch (error) {
        logErrorDetails('[Payment/UploadedInvoiceBase64] Error:', error);
        return res.status(500).json({ message: 'Unable to retrieve payment invoice PDF.' });
    }
};