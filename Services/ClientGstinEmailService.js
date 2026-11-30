import fs from 'fs';
import { fileURLToPath } from 'url';
import nodemailer from 'nodemailer';
import { sql, pool, poolConnect } from '../DatabaseConfig/DB.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SUPPORT_EMAIL =
    process.env.GSTIN_SUPPORT_EMAIL ||
    process.env.REGISTRATION_NOTIFICATION_EMAIL ||
    'worktrail.support@securitas-india.com';
const CC_EMAIL = 'worktrail.support@securitas-india.com';
const BCC_EMAIL = 'bharat.sinha@securitas-india.com';
const SUPPORT_PHONE = '+91 8527 256 769';
const PORTAL_LOGIN_URL = process.env.PORTAL_LOGIN_URL || 'https://worktrail.ai/Login';

const escapeHtml = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (character) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[character]);

const getEmailAttachments = () => {
    const assetNames = [
        'Banner.png',
        'logo_w.png',
        'Shield-12th-Oct.png',
        'walson-h.png',
        'Pattern.png',
        'Email-icon.png',
        'Phone.png'
    ];

    return assetNames
        .map((name) => {
            const filePath = fileURLToPath(new URL(name, import.meta.url));
            return fs.existsSync(filePath)
                ? { filename: name, path: filePath, cid: name }
                : null;
        })
        .filter(Boolean);
};

const getCompanyDisplayName = (client) => {
    const company = String(client?.CompanyName ?? '').trim();
    return company || `Client Account #${client?.id ?? 'N/A'}`;
};

const getRecipientGreeting = (client, companyDisplayName) => {
    const fullName = [client?.FirstName, client?.LastName]
        .map((part) => String(part ?? '').trim())
        .filter(Boolean)
        .join(' ');
    if (fullName) {
        return `${fullName} (${companyDisplayName})`;
    }
    return `${companyDisplayName} Team`;
};

export const buildClientGstinSubject = (client) => {
    const companyDisplayName = getCompanyDisplayName(client);
    return `Action Required: Kindly Provide GSTIN Number – ${companyDisplayName}`;
};

export const buildClientGstinEmailHtml = (client, { cidPrefix = 'cid:' } = {}) => {
    const currentYear = new Date().getFullYear();
    const companyName = getCompanyDisplayName(client);
    const greetingTarget = getRecipientGreeting(client, companyName);
    const emailId = String(client?.EmailID ?? '').trim();
    const userType = String(client?.Usertype ?? 'Client').trim() || 'Client';
    const userId = client?.id ?? '—';
    const requestDate = new Date().toLocaleDateString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric'
    });
    const replyMailtoSubject = encodeURIComponent(`GSTIN Submission - ${companyName}`);
    const replyMailtoBody = encodeURIComponent(
        `Hello Worktrail Support Team,\n\nPlease find our GSTIN details below:\nCompany Name: ${companyName}\nRegistered Email: ${emailId}\n15-Digit GSTIN: \n\nRegards,\n${companyName}`
    );

    return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" lang="en" style="background-color: #f1f5f9;">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="x-apple-disable-message-reformatting" />
  <title>${escapeHtml(buildClientGstinSubject(client))}</title>
  <!--[if gte mso 9]>
  <xml>
    <o:OfficeDocumentSettings>
      <o:AllowPNG/>
      <o:PixelsPerInch>96</o:PixelsPerInch>
    </o:OfficeDocumentSettings>
  </xml>
  <![endif]-->
  <style type="text/css">
    body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
    img { -ms-interpolation-mode: bicubic; border: 0; outline: none; text-decoration: none; }
    body { margin: 0; padding: 0; width: 100% !important; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; }
    @media only screen and (max-width: 620px) {
      .email-container { width: 100% !important; max-width: 100% !important; }
      .mobile-padding { padding-left: 18px !important; padding-right: 18px !important; }
      .stack-col { display: block !important; width: 100% !important; margin-bottom: 10px !important; }
      .stack-spacer { display: none !important; }
    }
  </style>
</head>
<body style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">

  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f1f5f9; margin: 0; padding: 24px 0;">
    <tr>
      <td align="center" style="padding: 0 12px;">
        <!--[if (gte mso 9)|(IE)]>
        <table role="presentation" align="center" border="0" cellspacing="0" cellpadding="0" width="620">
        <tr><td align="center" valign="top" width="620">
        <![endif]-->

        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" class="email-container" style="max-width: 620px; background-color: #f8fafc; margin: 0 auto; border-radius: 16px; overflow: hidden; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.08); border: 1px solid #e2e8f0;">

          <!-- TOP BANNER + ELEVATED CARD -->
          <tr>
            <td align="center" background="${cidPrefix}Banner.png" style="background-color: #0b1728; background-image: url('${cidPrefix}Banner.png'); background-position: top center; background-repeat: no-repeat; background-size: 100% 65%; padding: 26px 20px 0 20px;">
              <!--[if gte mso 9]>
              <v:rect xmlns:v="urn:schemas-microsoft-com:vml" fill="true" stroke="false" style="width: 620px;">
                <v:fill type="frame" src="${cidPrefix}Banner.png" color="#0b1728" />
                <v:textbox style="mso-fit-shape-to-text: true;" inset="0,0,0,0">
              <![endif]-->
              <div>
                <!-- Brand Logo -->
                <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="center" style="margin: 0 auto 18px auto;">
                  <tr>
                    <td align="center">
                      <img src="${cidPrefix}logo_w.png" width="128" alt="Securitas" style="display: block; width: 128px; height: auto; border: 0;" />
                    </td>
                  </tr>
                </table>

                <!-- Main White Card -->
                <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border-radius: 14px; box-shadow: 0 4px 18px rgba(0, 0, 0, 0.06); border: 1px solid #e2e8f0; overflow: hidden;">

                  <!-- Card Header Bar -->
                  <tr>
                    <td style="padding: 16px 24px; border-bottom: 1px solid #f1f5f9;" class="mobile-padding">
                      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                        <tr>
                          <td align="left" valign="middle">
                            <div style="line-height: 20px;">
                              <span style="color: #0f172a; font-weight: 800; font-size: 18px; letter-spacing: -0.3px;">Work</span><span style="color: #10b981; font-weight: 800; font-size: 18px; letter-spacing: -0.3px;">Trail</span>
                              <span style="color: #cbd5e1; font-size: 14px; margin: 0 6px;">|</span>
                              <span style="color: #64748b; font-weight: 600; font-size: 13px;">Tax &amp; Billing Compliance</span>
                            </div>
                          </td>
                          <td align="right" valign="middle">
                            <span style="display: inline-block; background-color: #fef3c7; color: #92400e; border: 1px solid #fcd34d; padding: 4px 10px; border-radius: 9999px; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px;">
                              GSTIN Required
                            </span>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>

                  <!-- Card Body -->
                  <tr>
                    <td style="padding: 26px 28px 24px 28px;" class="mobile-padding">

                      <!-- Greeting & Title -->
                      <p style="margin: 0 0 6px 0; color: #059669; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.8px;">
                        Compliance Profile Update &bull; ${escapeHtml(requestDate)}
                      </p>
                      <h1 style="margin: 0 0 10px 0; font-size: 22px; font-weight: 800; color: #0f172a; line-height: 29px;">
                        Kindly Provide Your GSTIN Number
                      </h1>
                      <p style="margin: 0 0 18px 0; color: #475569; font-size: 14px; line-height: 22px;">
                        Dear <strong style="color: #0f172a;">${escapeHtml(greetingTarget)}</strong>,<br />
                        During a billing compliance review of active Worktrail client accounts, we noticed that the <strong style="color: #0f172a;">GST Identification Number (GSTIN)</strong> for your organization is currently missing in our records.
                      </p>

                      <!-- Urgency / Benefit Highlight Strip -->
                      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #fffbeb; border: 1px solid #fde68a; border-left: 4px solid #f59e0b; border-radius: 8px; margin-bottom: 20px;">
                        <tr>
                          <td style="padding: 13px 16px; color: #78350f; font-size: 12.5px; line-height: 19px;">
                            <strong style="color: #92400e;">Why this matters:</strong> Updating your valid GSTIN ensures uninterrupted GST-compliant tax invoicing, accurate credit notes, and full <strong>Input Tax Credit (ITC)</strong> eligibility on your verification transactions.
                          </td>
                        </tr>
                      </table>

                      <!-- Organization Account Summary Card -->
                      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; margin-bottom: 20px;">
                        <tr>
                          <td style="padding: 16px 20px;">
                            <div style="font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.6px; color: #0284c7; margin-bottom: 10px;">
                              Registered Client Account Details
                            </div>
                            <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="font-size: 13px;">
                              <tr>
                                <td style="padding: 6px 0; color: #64748b; width: 38%; font-weight: 500; border-bottom: 1px solid #eef2f7;">Company Name</td>
                                <td style="padding: 6px 0; color: #0f172a; font-weight: 700; border-bottom: 1px solid #eef2f7;">${escapeHtml(companyName)}</td>
                              </tr>
                              <tr>
                                <td style="padding: 6px 0; color: #64748b; font-weight: 500; border-bottom: 1px solid #eef2f7;">Account ID / Type</td>
                                <td style="padding: 6px 0; color: #0f172a; font-weight: 600; border-bottom: 1px solid #eef2f7;">#${escapeHtml(userId)} &bull; ${escapeHtml(userType)}</td>
                              </tr>
                              <tr>
                                <td style="padding: 6px 0; color: #64748b; font-weight: 500; border-bottom: 1px solid #eef2f7;">Registered Email</td>
                                <td style="padding: 6px 0; color: #0f172a; font-weight: 600; border-bottom: 1px solid #eef2f7;">${escapeHtml(emailId)}</td>
                              </tr>
                              <tr>
                                <td style="padding: 8px 0 2px 0; color: #64748b; font-weight: 500;">Current GSTIN Status</td>
                                <td style="padding: 8px 0 2px 0;">
                                  <span style="display: inline-block; background-color: #fee2e2; color: #991b1b; border: 1px solid #fecaca; padding: 2px 9px; border-radius: 6px; font-size: 11px; font-weight: 700;">
                                    Not Provided (Action Needed)
                                  </span>
                                </td>
                              </tr>
                            </table>
                          </td>
                        </tr>
                      </table>

                      <!-- Visual GSTIN Format Reference Box -->
                      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #0f172a; border-radius: 12px; margin-bottom: 22px;">
                        <tr>
                          <td style="padding: 16px 20px;">
                            <div style="font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.7px; color: #34d399; margin-bottom: 6px;">
                              15-Character GSTIN Format Guide
                            </div>
                            <p style="margin: 0 0 12px 0; color: #cbd5e1; font-size: 12px; line-height: 18px;">
                              Please ensure you submit your active 15-digit alphanumeric GSTIN registered for this billing entity:
                            </p>
                            <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #1e293b; border: 1px solid #334155; border-radius: 8px;">
                              <tr>
                                <td align="center" style="padding: 10px 8px; border-right: 1px solid #334155; width: 24%;">
                                  <div style="font-family: 'Courier New', monospace; font-size: 15px; font-weight: 800; color: #38bdf8; letter-spacing: 1px;">27</div>
                                  <div style="font-size: 9.5px; color: #94a3b8; margin-top: 2px;">State Code</div>
                                </td>
                                <td align="center" style="padding: 10px 8px; border-right: 1px solid #334155; width: 46%;">
                                  <div style="font-family: 'Courier New', monospace; font-size: 15px; font-weight: 800; color: #34d399; letter-spacing: 1.5px;">AABCU9603R</div>
                                  <div style="font-size: 9.5px; color: #94a3b8; margin-top: 2px;">10-Digit PAN</div>
                                </td>
                                <td align="center" style="padding: 10px 8px; width: 30%;">
                                  <div style="font-family: 'Courier New', monospace; font-size: 15px; font-weight: 800; color: #fbbf24; letter-spacing: 1.5px;">1ZM</div>
                                  <div style="font-size: 9.5px; color: #94a3b8; margin-top: 2px;">Entity / Z / Check</div>
                                </td>
                              </tr>
                            </table>
                          </td>
                        </tr>
                      </table>

                      <!-- Two Easy Submission Methods -->
                      <div style="font-size: 12.5px; font-weight: 800; color: #0f172a; margin-bottom: 10px;">
                        Two Quick Ways to Submit Your GSTIN
                      </div>
                      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 22px;">
                        <tr>
                          <td valign="top" width="48%" class="stack-col" style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 10px; padding: 14px;">
                            <div style="color: #15803d; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">Option 1 &bull; Self-Service</div>
                            <div style="color: #0f172a; font-size: 13px; font-weight: 700; margin-bottom: 5px;">Update via Worktrail Portal</div>
                            <div style="color: #475569; font-size: 11.5px; line-height: 17px;">
                              Sign in, open <strong>My Profile</strong> from the sidebar, enter your 15-digit <strong>GST Number</strong>, and click Save.
                            </div>
                          </td>
                          <td width="4%" class="stack-spacer" style="font-size: 0; line-height: 0;">&nbsp;</td>
                          <td valign="top" width="48%" class="stack-col" style="background-color: #eff6ff; border: 1px solid #bfdbfe; border-radius: 10px; padding: 14px;">
                            <div style="color: #1d4ed8; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">Option 2 &bull; Email Reply</div>
                            <div style="color: #0f172a; font-size: 13px; font-weight: 700; margin-bottom: 5px;">Reply With GST Details</div>
                            <div style="color: #475569; font-size: 11.5px; line-height: 17px;">
                              Reply to this email with your <strong>GSTIN</strong> and <strong>GST Certificate</strong> (if available), and we will update it for you.
                            </div>
                          </td>
                        </tr>
                      </table>

                      <!-- Primary & Secondary CTA Buttons -->
                      <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin: 0 0 22px 0;">
                        <tr>
                          <td align="center" style="border-radius: 10px; background-color: #042133;">
                            <a href="${escapeHtml(PORTAL_LOGIN_URL)}" target="_blank" style="display: inline-block; padding: 12px 22px; font-size: 13px; font-weight: 700; color: #ffffff; text-decoration: none; border-radius: 10px;">
                              Update GSTIN in Portal &rarr;
                            </a>
                          </td>
                          <td width="12" style="font-size: 0; line-height: 0;">&nbsp;</td>
                          <td align="center" style="border-radius: 10px; background-color: #10b981;">
                            <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}?subject=${replyMailtoSubject}&amp;body=${replyMailtoBody}" style="display: inline-block; padding: 12px 20px; font-size: 13px; font-weight: 700; color: #ffffff; text-decoration: none; border-radius: 10px;">
                              Reply With GSTIN
                            </a>
                          </td>
                        </tr>
                      </table>

                      <!-- Compliance & Privacy Assurance -->
                      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f0fdfa; border: 1px solid #99f6e4; border-radius: 10px; margin-bottom: 18px;">
                        <tr>
                          <td style="padding: 12px 14px;" valign="middle">
                            <table role="presentation" border="0" cellpadding="0" cellspacing="0">
                              <tr>
                                <td valign="top" width="22" style="padding-right: 10px; padding-top: 1px;">
                                  <img src="${cidPrefix}Shield-12th-Oct.png" width="16" height="18" alt="Verified Security" style="display: block; width: 16px; height: 18px; border: 0;" />
                                </td>
                                <td valign="middle" style="color: #115e59; font-size: 11.5px; line-height: 17px;">
                                  <strong>Tax &amp; Data Privacy:</strong> Your GSTIN is used strictly for statutory tax invoicing and regulatory compliance in accordance with Indian GST norms.
                                </td>
                              </tr>
                            </table>
                          </td>
                        </tr>
                      </table>

                      <!-- Sign-off -->
                      <p style="margin: 0; color: #475569; font-size: 13.5px; line-height: 20px;">
                        Thank you for your prompt cooperation.<br />
                        Warm regards,<br />
                        <strong style="color: #0f172a;">Worktrail Finance &amp; Client Compliance Team</strong>
                      </p>
                    </td>
                  </tr>

                  <!-- Support Strip -->
                  <tr>
                    <td align="center" style="padding: 13px 24px; background-color: #f8fafc; border-top: 1px solid #f1f5f9;" class="mobile-padding">
                      <p style="margin: 0; color: #64748b; font-size: 12px; line-height: 18px; text-align: center;">
                        Need assistance updating your billing profile? Contact us at
                        <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color: #0284c7; text-decoration: underline; font-weight: 600;">${escapeHtml(SUPPORT_EMAIL)}</a>
                      </p>
                    </td>
                  </tr>

                </table>
              </div>
              <!--[if gte mso 9]>
              </v:textbox>
              </v:rect>
              <![endif]-->
            </td>
          </tr>

          <!-- WALSONS SUB-BRANDING -->
          <tr>
            <td align="center" style="padding: 18px 20px 8px 20px; text-align: center;">
              <p style="margin: 0 0 4px 0; color: #64748b; font-size: 10px; font-weight: 700; letter-spacing: 0.8px; text-transform: uppercase;">
                WALSONS WORKTRAIL VERIFICATION NETWORK
              </p>
              <p style="margin: 0; color: #94a3b8; font-size: 10px; line-height: 15px;">
                Automated Billing Compliance Notice &bull; &copy; ${currentYear} Worktrail Technologies &bull; Powered by Walsons Group.
              </p>
            </td>
          </tr>

          <tr>
            <td align="center" style="padding: 6px 20px 10px 20px;">
              <img src="${cidPrefix}walson-h.png" width="135" alt="Walsons Building Faith" style="display: block; width: 135px; height: auto; margin: 0 auto;" />
            </td>
          </tr>

          <tr>
            <td align="center" style="line-height: 0; font-size: 0; padding: 0;">
              <img src="${cidPrefix}Pattern.png" width="620" alt="Pattern" style="display: block; width: 100%; max-width: 620px; max-height: 36px; object-fit: cover;" />
            </td>
          </tr>

          <!-- DARK FOOTER -->
          <tr>
            <td style="background-color: #011627; padding: 18px 24px 20px 24px; text-align: center;">
              <p style="margin: 0 0 8px 0; color: #ef4444; font-size: 13px; font-weight: 800; letter-spacing: 0.3px;">
                Making Workplaces Safer!
              </p>
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="center" style="margin: 0 auto 10px auto;">
                <tr>
                  <td align="center" style="padding: 0 10px;">
                    <img src="${cidPrefix}Email-icon.png" width="13" height="13" alt="Email" style="display: inline-block; vertical-align: middle; margin-right: 5px;" />
                    <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color: #ffffff; font-size: 11px; text-decoration: none; vertical-align: middle;">${escapeHtml(SUPPORT_EMAIL)}</a>
                  </td>
                  <td align="center" style="padding: 0 10px;">
                    <img src="${cidPrefix}Phone.png" width="13" height="13" alt="Phone" style="display: inline-block; vertical-align: middle; margin-right: 5px;" />
                    <a href="tel:+918527256769" style="color: #ffffff; font-size: 11px; text-decoration: none; vertical-align: middle;">${escapeHtml(SUPPORT_PHONE)}</a>
                  </td>
                </tr>
              </table>
              <p style="margin: 0; color: #94a3b8; font-size: 8.5px; line-height: 13px; font-style: italic; max-width: 520px; margin-left: auto; margin-right: auto;">
                Disclaimer: This communication is sent strictly to registered active Worktrail clients whose GSTIN details are missing in our billing records.
              </p>
            </td>
          </tr>

        </table>

        <!--[if (gte mso 9)|(IE)]>
        </td></tr></table>
        <![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;
};

export const buildClientGstinEmailText = (client) => {
    const companyName = getCompanyDisplayName(client);
    const greetingTarget = getRecipientGreeting(client, companyName);
    const emailId = String(client?.EmailID ?? '').trim();
    const userType = String(client?.Usertype ?? 'Client').trim() || 'Client';

    return `Dear ${greetingTarget},

During a billing compliance review of active Worktrail client accounts, we noticed that the GST Identification Number (GSTIN) for ${companyName} is currently missing from our records.

Account Details:
- Account ID     : #${client?.id ?? '—'}
- Company Name   : ${companyName}
- Account Type   : ${userType}
- Registered Email: ${emailId}
- GSTIN Status   : Missing / Pending Update

Why this matters:
Updating your valid 15-character GSTIN (e.g., 27AABCU9603R1ZM) ensures compliant GST tax invoicing and enables smooth Input Tax Credit (ITC) claims for your verification transactions.

How to provide your GSTIN:
1. Log in to the Worktrail portal (${PORTAL_LOGIN_URL}), open "My Profile", enter your 15-digit GST Number, and save; OR
2. Reply directly to this email (${SUPPORT_EMAIL}) with your 15-digit GSTIN (and GST Certificate if available), and our team will update your profile.

Thank you for your prompt cooperation.

Warm regards,
Worktrail Finance & Client Compliance Team
${SUPPORT_EMAIL} | ${SUPPORT_PHONE}`;
};

export const fetchClientsMissingGstin = async ({ userId = null } = {}) => {
    await poolConnect;
    const request = pool.request();

    let whereUserIdClause = '';
    if (userId !== null && userId !== undefined && userId !== '') {
        const parsedId = Number(userId);
        if (!Number.isInteger(parsedId) || parsedId <= 0) {
            throw new Error('userId must be a positive integer.');
        }
        request.input('userId', sql.Int, parsedId);
        whereUserIdClause = ' AND id = @userId';
    }

    const result = await request.query(`
        SELECT id, Usertype, EmailID, CompanyName, GSTNumber, FirstName, LastName, username
        FROM Worktrialusers
        WHERE (Usertype = 'Client' OR Usertype = 'InternalClient')
          AND activestatus = 1
          AND (GSTNumber IS NULL OR LTRIM(RTRIM(GSTNumber)) = '')${whereUserIdClause}
        ORDER BY id ASC
    `);

    return result.recordset || [];
};

/**
 * Fetches active Client / InternalClient users whose GSTNumber is NULL/empty
 * and sends an individual GSTIN request email to each user one by one with CompanyName in Subject.
 */
export const sendClientGstinRequestEmails = async ({ dryRun = false, userId = null } = {}) => {
    const clients = await fetchClientsMissingGstin({ userId });

    if (clients.length === 0) {
        return {
            dryRun: Boolean(dryRun),
            totalMatched: 0,
            sentCount: 0,
            skippedCount: 0,
            failedCount: 0,
            results: []
        };
    }

    if (dryRun) {
        const previewResults = clients.map((client) => {
            const recipientEmail = String(client.EmailID || '').trim();
            const isValidEmail = EMAIL_REGEX.test(recipientEmail);
            return {
                id: client.id,
                Usertype: client.Usertype,
                EmailID: recipientEmail,
                CompanyName: client.CompanyName || null,
                GSTNumber: client.GSTNumber ?? null,
                subject: buildClientGstinSubject(client),
                status: isValidEmail ? 'ready' : 'skipped',
                ...(isValidEmail ? {} : { reason: 'Invalid or missing EmailID' })
            };
        });

        return {
            dryRun: true,
            totalMatched: clients.length,
            sentCount: 0,
            skippedCount: previewResults.filter((item) => item.status === 'skipped').length,
            failedCount: 0,
            results: previewResults
        };
    }

    const { SMTP_SERVER, SMTP_PORT, SMTP_USER_NAME, SMTP_PASSWORD } = process.env;
    if (!SMTP_SERVER || !SMTP_USER_NAME || !SMTP_PASSWORD) {
        throw new Error('SMTP email configuration is incomplete.');
    }

    const port = Number(SMTP_PORT) || 587;
    const mailTransport = nodemailer.createTransport({
        host: SMTP_SERVER,
        port,
        secure: port === 465,
        auth: { user: SMTP_USER_NAME, pass: SMTP_PASSWORD }
    });

    const attachments = getEmailAttachments();
    const results = [];
    let sentCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    try {
        for (const client of clients) {
            const recipientEmail = String(client.EmailID || '').trim();
            const subject = buildClientGstinSubject(client);

            if (!EMAIL_REGEX.test(recipientEmail)) {
                skippedCount += 1;
                results.push({
                    id: client.id,
                    Usertype: client.Usertype,
                    EmailID: recipientEmail || null,
                    CompanyName: client.CompanyName || null,
                    subject,
                    status: 'skipped',
                    reason: 'Invalid or missing EmailID'
                });
                continue;
            }

            try {
                const info = await mailTransport.sendMail({
                    from: `"Worktrail Compliance" <${SMTP_USER_NAME}>`,
                    to: recipientEmail,
                    cc: CC_EMAIL,
                    bcc: BCC_EMAIL,
                    replyTo: SUPPORT_EMAIL,
                    subject,
                    text: buildClientGstinEmailText(client),
                    html: buildClientGstinEmailHtml(client, { cidPrefix: 'cid:' }),
                    attachments
                });

                sentCount += 1;
                results.push({
                    id: client.id,
                    Usertype: client.Usertype,
                    EmailID: recipientEmail,
                    CompanyName: client.CompanyName || null,
                    subject,
                    status: 'sent',
                    messageId: info.messageId
                });
            } catch (sendError) {
                failedCount += 1;
                console.error(
                    `[ClientGstinEmailService] Failed sending GSTIN request to user id=${client.id} (${recipientEmail}):`,
                    sendError
                );
                results.push({
                    id: client.id,
                    Usertype: client.Usertype,
                    EmailID: recipientEmail,
                    CompanyName: client.CompanyName || null,
                    subject,
                    status: 'failed',
                    reason: sendError?.message || 'Unable to send email.'
                });
            }
        }
    } finally {
        mailTransport.close();
    }

    return {
        dryRun: false,
        totalMatched: clients.length,
        sentCount,
        skippedCount,
        failedCount,
        results
    };
};

export default sendClientGstinRequestEmails;
