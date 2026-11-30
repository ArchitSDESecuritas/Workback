import { sql, pool, poolConnect } from '../DatabaseConfig/DB.js';
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const folders = {
    LOA: path.join(backendRoot, 'LOA'),
    SupportingDocs: path.join(backendRoot, 'SupportingDocs')
};
const allowedFolders = new Set(Object.keys(folders));
const generatedFileNamePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[a-z0-9]{2,8}$/i;
const blockedExtensions = new Set([
    'doc', 'docx', 'docm', 'dot', 'dotx', 'rtf',
    'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'txt',
    'zip', 'rar', '7z', 'exe', 'bat', 'cmd', 'msi', 'dll', 'js', 'html', 'htm'
]);
const mimeExtensionMap = {
    jpeg: 'jpg',
    jpg: 'jpg',
    jpe: 'jpg',
    jfif: 'jpg',
    pjpeg: 'jpg',
    pjp: 'jpg',
    png: 'png',
    'x-png': 'png',
    apng: 'apng',
    gif: 'gif',
    bmp: 'bmp',
    'x-ms-bmp': 'bmp',
    webp: 'webp',
    tif: 'tif',
    tiff: 'tiff',
    svg: 'svg',
    ico: 'ico',
    'x-icon': 'ico',
    'vnd.microsoft.icon': 'ico',
    heic: 'heic',
    heif: 'heif',
    avif: 'avif'
};

class DocumentValidationError extends Error {
    constructor(message) {
        super(message);
        this.statusCode = 400;
    }
}

const rejectDocument = (message) => {
    throw new DocumentValidationError(message);
};

const extensionFromFileName = (fileName, label) => {
    const baseName = path.basename(String(fileName || '').trim());
    const parts = baseName.split('.');
    if (!baseName || parts.length !== 2 || !parts[0] || !parts[1]) {
        rejectDocument(`${label} must use a single extension. Names like document.pdf.pdf are not allowed.`);
    }
    const extension = parts[1].toLowerCase();
    if (!/^[a-z0-9]{2,8}$/.test(extension) || blockedExtensions.has(extension)) {
        rejectDocument(`${label} cannot be a .${extension} file. Upload a PDF or an image.`);
    }
    return extension;
};

const extensionsMatch = (fileExtension, mimeExtension) => {
    if (fileExtension === mimeExtension) return true;
    const jpegExtensions = new Set(['jpg', 'jpeg', 'jpe', 'jfif', 'pjpeg', 'pjp']);
    if (jpegExtensions.has(fileExtension) && mimeExtension === 'jpg') return true;
    return (fileExtension === 'tif' && mimeExtension === 'tiff') || (fileExtension === 'tiff' && mimeExtension === 'tif');
};

const extensionFromMime = (mime, label) => {
    const normalizedMime = String(mime || '').toLowerCase();
    if (
        normalizedMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
        normalizedMime === 'application/msword' ||
        normalizedMime === 'application/vnd.ms-word'
    ) {
        rejectDocument(`${label} cannot be a DOCX or Word file. Upload a PDF or an image.`);
    }
    if (normalizedMime === 'application/pdf') return 'pdf';
    if (!normalizedMime.startsWith('image/')) {
        rejectDocument(`${label} must be a PDF or an image file.`);
    }
    const subtype = normalizedMime.slice('image/'.length).split('+')[0];
    const extension = mimeExtensionMap[subtype] || subtype;
    if (!/^[a-z0-9]{2,8}$/.test(extension) || blockedExtensions.has(extension)) {
        rejectDocument(`${label} image type is not supported.`);
    }
    return extension;
};

const resolveGeneratedDocumentPath = (folder, fileName) => {
    if (!allowedFolders.has(folder) || !generatedFileNamePattern.test(fileName)) {
        throw new Error('Invalid generated document path.');
    }

    const folderPath = folders[folder];
    return `${folderPath}${path.sep}${fileName}`;
};

const saveDocument = async (value, folder, originalFileName) => {
    if (!value) return null;
    if (!allowedFolders.has(folder)) throw new Error('Invalid document folder.');
    const fileExtension = extensionFromFileName(originalFileName, folder);
    const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(value);
    if (!match) rejectDocument(`${folder} must be a PDF or image file.`);
    const mimeExtension = extensionFromMime(match[1], folder);
    if (!extensionsMatch(fileExtension, mimeExtension)) {
        rejectDocument(`${folder} file extension does not match the file type.`);
    }
    const encodedDocument = match[2].replace(/\s/g, '');
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encodedDocument)) {
        throw new Error(`${folder} must contain valid base64 data.`);
    }
    const buffer = Buffer.from(encodedDocument, 'base64');
    if (buffer.toString('base64') !== encodedDocument) {
        throw new Error(`${folder} must contain valid base64 data.`);
    }
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) rejectDocument(`${folder} must be 5 MB or smaller.`);
    if (mimeExtension === 'pdf' && buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
        rejectDocument(`${folder} must be a valid PDF file.`);
    }
    const isOfficeDocument = (
        (buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) ||
        (buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0)
    );
    if (mimeExtension !== 'pdf' && isOfficeDocument) {
        rejectDocument(`${folder} cannot be a DOCX or Word file. Upload a PDF or an image.`);
    }
    await fs.mkdir(folders[folder], { recursive: true });
    const fileName = `${crypto.randomUUID()}.${mimeExtension}`;
    const absolutePath = resolveGeneratedDocumentPath(folder, fileName);
    await fs.writeFile(absolutePath, buffer, { flag: 'wx' });
    return {
        databasePath: `${folder}/${fileName}`,
        absolutePath
    };
};

const cleanupSavedDocuments = async (savedDocuments) => {
    await Promise.all(savedDocuments.map(async ({ absolutePath }) => {
        try {
            await fs.unlink(absolutePath);
        } catch (error) {
            if (error.code !== 'ENOENT') {
                console.error('Unable to remove an unreferenced client document:', error.message);
            }
        }
    }));
};

export const updateClientDocuments = async (req, res) => {
    const { EmployeeCode, orderId, Contributor, LOA, SupportingDocs, LOAFileName, SupportingDocsFileName } = req.body || {};
    if (!EmployeeCode || !orderId || !Contributor || !LOA) {
        return res.status(400).json({ message: 'EmployeeCode, orderId, Contributor, and LOA are required.' });
    }
    const savedDocuments = [];
    try {
        const loaDocument = await saveDocument(LOA, 'LOA', LOAFileName);
        if (loaDocument) savedDocuments.push(loaDocument);
        const supportingDocument = await saveDocument(SupportingDocs, 'SupportingDocs', SupportingDocsFileName);
        if (supportingDocument) savedDocuments.push(supportingDocument);
        await poolConnect;
        const request = pool.request();
        request.input('EmployeeCode', sql.VarChar(50), EmployeeCode);
        request.input('OrderID', sql.VarChar(500), orderId);
        request.input('Contributor', sql.VarChar(500), Contributor);
        request.input('LOA', sql.VarChar(sql.MAX), loaDocument?.databasePath ?? null);
        request.input('SupportingDocs', sql.VarChar(sql.MAX), supportingDocument?.databasePath ?? null);
        const result = await request.query(`
            UPDATE WorktrailclientData
            SET LOA = @LOA,
                SupportingDocs = COALESCE(@SupportingDocs, SupportingDocs),
                Status = 'InProgress',
                UpdatedDate = GETDATE()
            WHERE EmployeeCode = @EmployeeCode
              AND OrderID = @OrderID
              AND Contributor = @Contributor
        `);
        if (!result.rowsAffected[0]) {
            await cleanupSavedDocuments(savedDocuments);
            return res.status(404).json({ message: 'Candidate record was not found.' });
        }
        return res.status(200).json({ message: 'Documents uploaded successfully.', EmployeeCode, orderId });
    } catch (error) {
        await cleanupSavedDocuments(savedDocuments);
        if (error instanceof DocumentValidationError) {
            return res.status(400).json({ message: error.message });
        }
        console.error('Error updating client documents:', error);
        return res.status(500).json({ message: 'Unable to upload documents.' });
    }
};