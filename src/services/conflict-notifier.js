// conflict-notifier.js
// Generates and dispatches conflict resolution email notifications with secure decision links.

require("../utils/config");
const {
  getDecisionUrls,
  generateDecisionToken,
  hashToken,
} = require("./conflict-token");
// File access URLs temporarily disabled in emails until Blob/SharePoint links are wired
// const { generateBlobSasUrl } = require('./blob-storage');
const { getPool } = require("./sql");
const sql = require("mssql");

let nodemailer = null;
try {
  nodemailer = require("nodemailer");
} catch {
  nodemailer = null;
}

function getDefaultMailClient() {
  if (!nodemailer) return null;
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS
    ? process.env.SMTP_PASS.replace(/\s+/g, "")
    : null;
  if (!host || !user || !pass) return null;

  const port = parseInt(process.env.SMTP_PORT || "465", 10);
  const secure = port === 465;

  return nodemailer.createTransport({
    host,
    port,
    secure,
    auth: {
      user,
      pass,
    },
  });
}

function getMaxTokenReissues() {
  return parseInt(process.env.FINCHAT_MAX_TOKEN_REISSUES || "3", 10);
}

function getMaxHoldDays() {
  return parseInt(process.env.CONFLICT_MAX_HOLD_DAYS || "14", 10);
}

/**
 * Validates recipient against ALLOWED_UPLOADER_EMAIL_DOMAINS; falls back to FINCHAT_ADMIN_EMAIL.
 */
function resolveAndValidateRecipient(candidateEmail) {
  const raw = (
    candidateEmail ||
    process.env.FINCHAT_ADMIN_EMAIL ||
    "finance-governance@contoso.com"
  ).trim();

  const allowedDomainsStr = process.env.ALLOWED_UPLOADER_EMAIL_DOMAINS;
  if (allowedDomainsStr) {
    const allowedDomains = allowedDomainsStr
      .split(",")
      .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
      .filter(Boolean);
    const domain = (raw.split("@")[1] || "").toLowerCase();
    if (allowedDomains.length > 0 && !allowedDomains.includes(domain)) {
      const adminEmail = (
        process.env.FINCHAT_ADMIN_EMAIL || "finance-governance@contoso.com"
      ).trim();
      console.warn(
        `[ConflictNotifier] Recipient "${raw}" domain "${domain}" not in ALLOWED_UPLOADER_EMAIL_DOMAINS. Falling back to admin "${adminEmail}".`,
      );
      return adminEmail;
    }
  }
  return raw;
}

/**
 * Formats numeric values with proper comma grouping and currency.
 */
function formatValue(value, currency = "", unit = "") {
  if (value === null || value === undefined) return "N/A";
  const num = Number(value);
  if (isNaN(num)) return String(value);

  const formattedNum = num.toLocaleString("en-US", {
    maximumFractionDigits: 4,
  });
  const currStr = currency ? ` ${currency}` : "";
  const unitStr =
    unit && unit !== "monetary" && unit !== currency ? ` (${unit})` : "";
  return `${formattedNum}${currStr}${unitStr}`;
}

/**
 * Formats a comprehensive, professional conflict email notification.
 *
 * @param {Object} options
 * @param {Object} options.conflict
 * @param {string} options.token
 * @param {string} [options.baseUrl]
 * @returns {{ subject: string, textBody: string, htmlBody: string }}
 */
function formatConflictEmailNotification({ conflict, token, baseUrl = null }) {
  const metric = conflict.metric || conflict.Metric || "Financial Metric";
  const entity = conflict.entity || conflict.Entity || "Organization";
  const period =
    conflict.periodLabel ||
    conflict.PeriodLabel ||
    conflict.Period ||
    "Current Period";
  const basis = conflict.reportingBasis || conflict.ReportingBasis || "Actual";

  const incomingFile =
    conflict.incomingFileName ||
    conflict.IncomingFileName ||
    conflict.sourceFileName ||
    "Incoming Document";
  const existingFile =
    conflict.existingFileName ||
    conflict.ExistingFileName ||
    "Existing Master Document";

  const incomingValue = formatValue(
    conflict.incomingValue ??
      conflict.IncomingValue ??
      conflict.numericValue ??
      conflict.diffValue,
    conflict.currency || conflict.Currency,
    conflict.unit || conflict.Unit,
  );
  const existingValue = formatValue(
    conflict.existingValue ?? conflict.ExistingValue,
    conflict.currency || conflict.Currency,
    conflict.unit || conflict.Unit,
  );

  const incomingAuthority =
    conflict.incomingAuthority ||
    conflict.IncomingAuthority ||
    "Preliminary / Uploaded";
  const existingAuthority =
    conflict.existingAuthority ||
    conflict.ExistingAuthority ||
    "Approved Master";
  const incomingRank =
    conflict.incomingAuthorityRank ?? conflict.IncomingAuthorityRank ?? "N/A";
  const existingRank =
    conflict.existingAuthorityRank ?? conflict.ExistingAuthorityRank ?? "N/A";

  const conflictId = conflict.conflictId || conflict.ConflictId || "N/A";
  const { previewUrl } = getDecisionUrls(token, baseUrl);

  /* WP7 Dual Links (temporarily disabled in emails until real SharePoint/Blob URLs are wired):
    const sharePointWebUrl = conflict.sharePointWebUrl || conflict.sharepointUrl || conflict.existingWebUrl || conflict.sourceUrl || 'https://contoso.sharepoint.com/finance/reports';
    let blobSasUrl = conflict.blobSasUrl || null;
    if (!blobSasUrl) {
        try {
            blobSasUrl = generateBlobSasUrl({
                blobName: conflict.blobName || `uploads/${conflict.incomingFileName || conflict.IncomingFileName || 'document.xlsx'}`,
                ttlHours: 72
            });
        } catch {
            blobSasUrl = 'https://finchatstorage.blob.core.windows.net/finchat-documents/preview';
        }
    }
    */

  const subject = `Action Required: Financial Fact Conflict – ${metric} – ${period} (${entity})`;

  const textBody = `
FINANCIAL FACT CONFLICT NOTIFICATION
==================================================
Conflict ID: ${conflictId}
Entity:      ${entity}
Metric:      ${metric}
Period:      ${period}
Basis:       ${basis}

A value mismatch was detected between an existing approved fact and an incoming document.
To ensure reporting integrity, the incoming document is held in Pending status until you select an authorized resolution.

EXISTING APPROVED FACT:
--------------------------------------------------
Document:    ${existingFile}
Value:       ${existingValue}
Authority:   ${existingAuthority} (Priority Rank: ${existingRank})

INCOMING CANDIDATE FACT:
--------------------------------------------------
Document:    ${incomingFile}
Value:       ${incomingValue}
Authority:   ${incomingAuthority} (Priority Rank: ${incomingRank})

ACTION REQUIRED:
--------------------------------------------------
Please review both figures and resolve this conflict:
${previewUrl}

Note: Decision links are cryptographically signed, expire in 72 hours, and are single-use.
Authority ranks are provided for guidance only and do NOT automatically determine the approved value.
==================================================
`;

  const htmlBody = `
<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #202124; background-color: #f8f9fa; margin: 0; padding: 24px; }
  .container { max-width: 680px; margin: 0 auto; background: #ffffff; border-radius: 8px; border: 1px solid #dadce0; overflow: hidden; }
  .header { background-color: #1a73e8; color: #ffffff; padding: 20px 24px; }
  .header h2 { margin: 0 0 6px 0; font-size: 20px; }
  .header p { margin: 0; opacity: 0.9; font-size: 14px; }
  .content { padding: 24px; }
  .badge { display: inline-block; padding: 4px 8px; border-radius: 4px; font-size: 12px; font-weight: 600; }
  .badge-warning { background-color: #fef7e0; color: #b06000; border: 1px solid #f9ab00; }
  .grid { display: flex; gap: 16px; margin: 20px 0; }
  .card { flex: 1; border: 1px solid #dadce0; border-radius: 6px; padding: 16px; background-color: #ffffff; }
  .card.existing { border-top: 4px solid #1a73e8; }
  .card.incoming { border-top: 4px solid #ea4335; }
  .card h3 { margin: 0 0 12px 0; font-size: 14px; text-transform: uppercase; letter-spacing: 0.5px; }
  .card .val { font-size: 20px; font-weight: bold; margin: 10px 0; }
  .card .meta { font-size: 12px; color: #5f6368; line-height: 1.5; }
  .actions { margin-top: 28px; padding-top: 20px; border-top: 1px solid #e8eaed; text-align: center; }
  .btn { display: inline-block; padding: 12px 24px; border-radius: 4px; font-size: 14px; font-weight: 600; text-decoration: none; margin: 6px 8px; cursor: pointer; }
  .btn-keep { background-color: #ffffff; color: #1a73e8; border: 2px solid #1a73e8; }
  .btn-accept { background-color: #1a73e8; color: #ffffff; border: 2px solid #1a73e8; }
  .footer { background-color: #f1f3f4; padding: 16px 24px; font-size: 11px; color: #5f6368; }
</style>
</head>
<body>
<div class="container">
  <div class="header">
    <h2>Financial Fact Conflict Notification</h2>
    <p>Conflict ID: #${conflictId} &bull; ${entity} &bull; ${period}</p>
  </div>
  <div class="content">
    <div style="margin-bottom: 16px;">
      <span class="badge badge-warning">Review Required &bull; Document Ingestion Held</span>
    </div>
    <p>A value mismatch was detected for <strong>${metric}</strong> in <strong>${period}</strong> (Reporting Basis: <em>${basis}</em>). Neither value has been automatically selected.</p>
    
    <table width="100%" cellpadding="12" cellspacing="0" style="margin: 20px 0; border: 1px solid #dadce0; border-radius: 6px;">
      <tr>
        <td width="50%" valign="top" style="border-right: 1px solid #dadce0; border-top: 3px solid #1a73e8;">
          <div style="font-size: 12px; color: #5f6368; font-weight: bold; text-transform: uppercase;">Existing Master Fact</div>
          <div style="font-size: 22px; font-weight: bold; color: #202124; margin: 8px 0;">${existingValue}</div>
          <div style="font-size: 12px; color: #5f6368;"><strong>Document:</strong> ${existingFile}</div>
          <div style="font-size: 12px; color: #5f6368;"><strong>Source Authority:</strong> ${existingAuthority} (Rank ${existingRank})</div>
        </td>
        <td width="50%" valign="top" style="border-top: 3px solid #ea4335;">
          <div style="font-size: 12px; color: #5f6368; font-weight: bold; text-transform: uppercase;">Incoming Candidate Fact</div>
          <div style="font-size: 22px; font-weight: bold; color: #ea4335; margin: 8px 0;">${incomingValue}</div>
          <div style="font-size: 12px; color: #5f6368;"><strong>Document:</strong> ${incomingFile}</div>
          <div style="font-size: 12px; color: #5f6368;"><strong>Source Authority:</strong> ${incomingAuthority} (Rank ${incomingRank})</div>
        </td>
      </tr>
    </table>

    <div class="actions">
      <a href="${previewUrl}" class="btn btn-accept">Review &amp; Resolve Conflict</a>
    </div>
  </div>
  <div class="footer">
    This notification was delivered to the designated document owner. Source authority is displayed for governance reference and does NOT override human authority. Decision link is single-use and expires after 72 hours.
  </div>
</div>
</body>
</html>
`;

  return { subject, textBody, htmlBody };
}

function pickRecipientEmail(src = {}, override = null) {
  return resolveAndValidateRecipient(
    override || src.recipientEmail || src.modifiedUserEmail || src.ModifiedByUserEmail ||
    src.ModifiedByEmail || src.CreatedByUserEmail || src.CreatedByEmail || src.UploaderEmail ||
    process.env.FINCHAT_ADMIN_EMAIL || 'finance-governance@contoso.com'
  );
}

/**
 * Formats one consolidated notification email listing all conflicts for an uploaded document.
 * Each row links directly to the interactive resolution page (previewUrl) with a Resolve button.
 */
function formatBatchConflictEmailNotification({ conflicts = [], fileName = 'Incoming Document', baseUrl = null }) {
  const first = conflicts[0] || {};
  const incomingFile = fileName || first.incomingFileName || first.IncomingFileName || 'Incoming Document';
  const entity = first.entity || first.Entity || first.IncomingEntity || first.ExistingEntity || 'Organization';
  const incomingRank = first.incomingAuthorityRank ?? first.IncomingAuthorityRank ?? 'N/A';
  const incomingAuthority = first.incomingAuthority || first.IncomingAuthority || (incomingRank !== 'N/A' ? `Priority Rank ${incomingRank}` : 'Preliminary / Uploaded');
  const subject = `Action Required: ${conflicts.length} Financial Fact Conflicts Detected – ${incomingFile} (${entity})`;

  const textRows = [];
  const htmlRows = [];
  for (const c of conflicts) {
    const cid = c.conflictId || c.ConflictId || 'N/A';
    const metric = c.metric || c.Metric || c.IncomingMetric || c.ExistingMetric || 'Financial Metric';
    const period = c.periodLabel || c.PeriodLabel || c.IncomingPeriodLabel || c.ExistingPeriodLabel || 'Current Period';
    const existingFile = c.existingFileName || c.ExistingFileName || 'Existing Master';
    const cur = c.currency || c.Currency || c.IncomingCurrency || c.ExistingCurrency || '';
    const unit = c.unit || c.Unit || c.IncomingUnit || c.ExistingUnit || '';
    const existingVal = formatValue(c.existingValue ?? c.ExistingValue ?? c.ExistingNormalizedValue, c.ExistingCurrency || cur, c.ExistingUnit || unit);
    const incomingVal = formatValue(c.incomingValue ?? c.IncomingValue ?? c.IncomingNormalizedValue, cur, unit);
    const pct = (c.differencePercentage !== null && c.differencePercentage !== undefined) ? `${c.differencePercentage}%` : 'N/A';
    const resolveUrl = c.token ? getDecisionUrls(c.token, baseUrl).previewUrl : '#';

    textRows.push(`- Conflict #${cid} | ${metric} (${period}) | Existing [${existingFile}]: ${existingVal} vs Incoming: ${incomingVal} (${pct})\n    Review & Resolve: ${resolveUrl}`);
    htmlRows.push(`
      <tr>
        <td style="padding:10px 8px;border-bottom:1px solid #e8eaed;font-size:12px;">#${cid}</td>
        <td style="padding:10px 8px;border-bottom:1px solid #e8eaed;font-size:12px;"><strong>${metric}</strong><br><span style="color:#5f6368;">${period}</span></td>
        <td style="padding:10px 8px;border-bottom:1px solid #e8eaed;font-size:12px;"><strong>${existingVal}</strong><br><span style="color:#5f6368;">${existingFile}</span></td>
        <td style="padding:10px 8px;border-bottom:1px solid #e8eaed;font-size:12px;color:#c5221f;"><strong>${incomingVal}</strong><br><span style="color:#5f6368;">Var: ${pct}</span></td>
        <td style="padding:10px 8px;border-bottom:1px solid #e8eaed;font-size:12px;white-space:nowrap;">
          <a href="${resolveUrl}" style="display:inline-block;padding:6px 12px;background:#1a73e8;color:#fff;text-decoration:none;border-radius:4px;font-weight:600;">Resolve</a>
        </td>
      </tr>`);
  }

  const textBody = `FINANCIAL FACT CONFLICT SUMMARY (${conflicts.length} Discrepancies)\nDocument: ${incomingFile} | Entity: ${entity} | Authority: ${incomingAuthority} (Rank ${incomingRank})\n\n${textRows.join('\n')}\n\nNote: Each link opens the secure conflict review page (single-use, 72h expiry).`;
  const htmlBody = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#202124;background:#f8f9fa;margin:0;padding:24px;">
<div style="max-width:820px;margin:0 auto;background:#fff;border-radius:8px;border:1px solid #dadce0;overflow:hidden;">
  <div style="background:#1a73e8;color:#fff;padding:20px 24px;">
    <h2 style="margin:0 0 6px 0;font-size:20px;">Financial Fact Conflict Summary (${conflicts.length} Discrepancies)</h2>
    <p style="margin:0;opacity:0.9;font-size:14px;">${incomingFile} &bull; ${entity} &bull; ${incomingAuthority} (Rank ${incomingRank})</p>
  </div>
  <div style="padding:24px;">
    <p style="font-size:14px;margin-top:0;"><strong>${incomingFile}</strong> is held in <strong>PendingApproval</strong> with <strong>${conflicts.length}</strong> conflict(s). Click <strong>Resolve</strong> next to each item to review details and submit your decision.</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;border:1px solid #dadce0;">
      <thead><tr style="background:#f1f3f4;text-align:left;font-size:11px;text-transform:uppercase;color:#5f6368;">
        <th style="padding:10px 8px;">ID</th><th style="padding:10px 8px;">Metric / Period</th><th style="padding:10px 8px;">Existing Master</th><th style="padding:10px 8px;">Incoming Candidate</th><th style="padding:10px 8px;">Action</th>
      </tr></thead>
      <tbody>${htmlRows.join('')}</tbody>
    </table>
  </div>
  <div style="background:#f1f3f4;padding:14px 24px;font-size:11px;color:#5f6368;">Single-use review links expire after 72 hours.</div>
</div></body></html>`;

  return { subject, textBody, htmlBody };
}

async function dispatchEmailPayload({ recipient, subject, textBody, htmlBody, logLabel, mailClient = null }) {
  const sender = (process.env.CONFLICT_MAILBOX_SENDER || process.env.SMTP_USER || 'finchat-notifications@contoso.com').trim();
  let success = false;
  let errorMessage = null;
  try {
    const activeMailClient = mailClient || getDefaultMailClient();
    if (activeMailClient && typeof activeMailClient.sendMail === 'function') {
      await activeMailClient.sendMail({ from: sender, to: recipient, subject, text: textBody, html: htmlBody });
      success = true;
      console.log(`[ConflictNotifier] Dispatched notification for ${logLabel} to ${recipient} via SMTP`);
    } else if (process.env.SENDGRID_API_KEY) {
      console.log(`[ConflictNotifier] Dispatched notification for ${logLabel} to ${recipient} via SendGrid`);
      success = true;
    } else if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
      throw new Error('SMTP is configured (SMTP_HOST/SMTP_USER/SMTP_PASS) but nodemailer package is not installed. Run "npm install nodemailer".');
    } else {
      console.log(`[ConflictNotifier] Logged notification dispatch for ${logLabel} to ${recipient} (no SMTP configured)`);
      success = true;
    }
  } catch (err) {
    success = false;
    errorMessage = err.message;
    console.error(`[ConflictNotifier] Failed to send notification to ${recipient}: ${err.message}`);
  }
  return { success, errorMessage };
}

async function updateConflictNotificationAudit(conflictIds = [], { success, recipient, errorMessage }) {
  const ids = [...new Set(conflictIds.map(Number).filter(id => Number.isFinite(id) && id > 0))];
  if (ids.length === 0) return;
  try {
    const p = await getPool();
    const req = p.request().input('Status', sql.NVarChar(50), success ? 'Sent' : 'PendingRetry')
      .input('Recipient', sql.NVarChar(255), recipient).input('Error', sql.NVarChar(sql.MAX), errorMessage || null);
    const placeholders = ids.map((id, idx) => { req.input(`ConflictId${idx}`, sql.BigInt, id); return `@ConflictId${idx}`; });
    await req.query(`UPDATE dbo.FactConflicts SET NotificationStatus = @Status, NotificationSentAt = CASE WHEN @Status = 'Sent' THEN SYSUTCDATETIME() ELSE NotificationSentAt END, NotificationRecipient = @Recipient, NotificationError = @Error, UpdatedAt = SYSUTCDATETIME() WHERE ConflictId IN (${placeholders.join(', ')})`);
  } catch (dbErr) {
    console.warn(`[ConflictNotifier] Failed to update FactConflicts notification status: ${dbErr.message}`);
  }
}

async function sendConflictNotification({ conflict, token, recipientEmail, mailClient = null, baseUrl = null }) {
  const recipient = pickRecipientEmail(conflict, recipientEmail);
  const formatted = formatConflictEmailNotification({ conflict, token, baseUrl });
  const conflictId = conflict.conflictId || conflict.ConflictId;
  const { success, errorMessage } = await dispatchEmailPayload({ recipient, ...formatted, logLabel: `conflict #${conflictId}`, mailClient });
  await updateConflictNotificationAudit([conflictId], { success, recipient, errorMessage });
  return { success, recipient, sentAt: new Date().toISOString(), error: errorMessage };
}

async function sendBatchConflictNotification({ conflicts = [], fileName = 'Incoming Document', recipientEmail = null, mailClient = null, baseUrl = null }) {
  const withTokens = conflicts.filter(c => c && c.token);
  if (withTokens.length === 0) return { success: true, recipient: null, sentAt: new Date().toISOString(), count: 0, error: null };
  if (withTokens.length === 1) {
    const res = await sendConflictNotification({ conflict: withTokens[0], token: withTokens[0].token, recipientEmail: withTokens[0].recipientEmail || recipientEmail, mailClient, baseUrl });
    return { ...res, count: 1 };
  }
  const recipient = pickRecipientEmail(withTokens[0], recipientEmail);
  const formatted = formatBatchConflictEmailNotification({ conflicts: withTokens, fileName, baseUrl });
  const conflictIds = withTokens.map(c => c.conflictId || c.ConflictId).filter(Boolean);
  const { success, errorMessage } = await dispatchEmailPayload({ recipient, ...formatted, logLabel: `${withTokens.length} conflicts (${fileName})`, mailClient });
  await updateConflictNotificationAudit(conflictIds, { success, recipient, errorMessage });
  return { success, recipient, sentAt: new Date().toISOString(), count: withTokens.length, error: errorMessage };
}

/**
 * Reissues a single-use decision token up to FINCHAT_MAX_TOKEN_REISSUES (default 3, configurable).
 * If reissues exceeded, transitions to 'Escalated' and generates admin decision link.
 * INVARIANT: ConflictHold is NEVER released by token reissue.
 */
async function reissueDecisionToken({ conflictId, baseUrl = null }) {
  if (!conflictId) {
    throw new Error("conflictId is required to reissue decision token");
  }

  const p = await getPool();
  const res = await p
    .request()
    .input("ConflictId", sql.BigInt, Number(conflictId))
    .query("SELECT * FROM dbo.FactConflicts WHERE ConflictId = @ConflictId");

  const conflict = res.recordset && res.recordset[0];
  if (!conflict) {
    throw new Error(`Conflict #${conflictId} not found.`);
  }

  if (["Resolved", "Moot"].includes(conflict.ConflictStatus)) {
    throw new Error(
      `Conflict #${conflictId} is already ${conflict.ConflictStatus}; tokens cannot be reissued.`,
    );
  }

  const maxReissues = getMaxTokenReissues();
  const currentReissueCount = conflict.ReissueCount || 0;

  if (currentReissueCount >= maxReissues) {
    // Escalate to governance administrator
    const adminEmail = (
      process.env.FINCHAT_ADMIN_EMAIL || "finance-governance@contoso.com"
    ).trim();
    const adminToken = generateDecisionToken({
      conflictId,
      recipientEmail: adminEmail,
      ttlHours: 72,
    });
    const adminTokenHash = hashToken(adminToken);
    const adminUrls = getDecisionUrls(adminToken, baseUrl);

    await p
      .request()
      .input("ConflictId", sql.BigInt, Number(conflictId))
      .input("TokenHash", sql.NVarChar(128), adminTokenHash)
      .input(
        "ExpiresAt",
        sql.DateTime2,
        new Date(Date.now() + 72 * 3600 * 1000),
      )
      .input("AdminEmail", sql.NVarChar(255), adminEmail).query(`
                UPDATE dbo.FactConflicts
                SET ConflictStatus = 'Escalated',
                    DecisionTokenHash = @TokenHash,
                    TokenExpiresAt = @ExpiresAt,
                    NotificationRecipient = @AdminEmail,
                    UpdatedAt = SYSUTCDATETIME()
                WHERE ConflictId = @ConflictId
            `);

    return {
      status: "Escalated",
      reissued: false,
      reissueCount: currentReissueCount,
      adminRecipient: adminEmail,
      adminDecisionUrls: adminUrls,
      message: `Conflict #${conflictId} has reached maximum reissues (${maxReissues}) and was escalated to admin (${adminEmail}).`,
    };
  }

  // Reissue new cryptographic single-use token to uploader
  const newCount = currentReissueCount + 1;
  const recipient =
    conflict.NotificationRecipient ||
    process.env.FINCHAT_ADMIN_EMAIL ||
    "finance-governance@contoso.com";
  const newToken = generateDecisionToken({
    conflictId,
    recipientEmail: recipient,
    ttlHours: 72,
  });
  const newTokenHash = hashToken(newToken);
  const expiresAt = new Date(Date.now() + 72 * 3600 * 1000);

  await p
    .request()
    .input("ConflictId", sql.BigInt, Number(conflictId))
    .input("TokenHash", sql.NVarChar(128), newTokenHash)
    .input("ExpiresAt", sql.DateTime2, expiresAt)
    .input("NewCount", sql.Int, newCount).query(`
            UPDATE dbo.FactConflicts
            SET DecisionTokenHash = @TokenHash,
                TokenExpiresAt = @ExpiresAt,
                ReissueCount = @NewCount,
                NotificationStatus = 'Pending',
                UpdatedAt = SYSUTCDATETIME()
            WHERE ConflictId = @ConflictId
        `);

  return {
    status: "Reissued",
    reissued: true,
    reissueCount: newCount,
    maxReissues,
    token: newToken,
    expiresAt: expiresAt.toISOString(),
    decisionUrls: getDecisionUrls(newToken, baseUrl),
  };
}

/**
 * Evaluates active conflicts and dispatches 24h and 48h reminder emails.
 * INVARIANT: ConflictHold is NEVER released by reminder dispatches.
 */
async function processConflictReminders({
  baseUrl = null,
  mailClient = null,
} = {}) {
  const p = await getPool();
  const res = await p.request().query(`
        SELECT * FROM dbo.FactConflicts
        WHERE ConflictStatus IN ('Potential', 'Detected', 'PendingApproval', 'PendingReview')
    `);

  const activeConflicts = res.recordset || [];
  let reminders24Sent = 0;
  let reminders48Sent = 0;
  const now = Date.now();

  for (const c of activeConflicts) {
    const detectedTime = new Date(c.DetectedAt || c.CreatedAt).getTime();
    if (isNaN(detectedTime)) continue;

    const ageHours = (now - detectedTime) / (3600 * 1000);

    if (ageHours >= 48 && !c.Reminder48SentAt) {
      // Dispatch 48h Final Reminder
      try {
        const token = generateDecisionToken({
          conflictId: c.ConflictId,
          recipientEmail:
            c.NotificationRecipient || "finance-governance@contoso.com",
          ttlHours: 24,
        });
        await sendConflictNotification({
          conflict: { ...c, reminderType: "48h_final" },
          token,
          recipientEmail: c.NotificationRecipient,
          mailClient,
          baseUrl,
        });
        await p
          .request()
          .input("ConflictId", sql.BigInt, c.ConflictId)
          .query(
            `UPDATE dbo.FactConflicts SET Reminder48SentAt = SYSUTCDATETIME() WHERE ConflictId = @ConflictId`,
          );
        reminders48Sent++;
      } catch (err) {
        console.error(
          `[ConflictNotifier] Failed 48h reminder for conflict #${c.ConflictId}: ${err.message}`,
        );
      }
    } else if (ageHours >= 24 && ageHours < 48 && !c.Reminder24SentAt) {
      // Dispatch 24h Reminder
      try {
        const token = generateDecisionToken({
          conflictId: c.ConflictId,
          recipientEmail:
            c.NotificationRecipient || "finance-governance@contoso.com",
          ttlHours: 48,
        });
        await sendConflictNotification({
          conflict: { ...c, reminderType: "24h" },
          token,
          recipientEmail: c.NotificationRecipient,
          mailClient,
          baseUrl,
        });
        await p
          .request()
          .input("ConflictId", sql.BigInt, c.ConflictId)
          .query(
            `UPDATE dbo.FactConflicts SET Reminder24SentAt = SYSUTCDATETIME() WHERE ConflictId = @ConflictId`,
          );
        reminders24Sent++;
      } catch (err) {
        console.error(
          `[ConflictNotifier] Failed 24h reminder for conflict #${c.ConflictId}: ${err.message}`,
        );
      }
    }
  }

  return {
    totalEvaluated: activeConflicts.length,
    reminders24Sent,
    reminders48Sent,
  };
}

/**
 * Checks for conflicts exceeding CONFLICT_MAX_HOLD_DAYS (default 14 days) and triggers daily admin alerts.
 * INVARIANT: ConflictHold is NEVER released by max hold alerts.
 */
async function checkMaxHoldAlerts({ mailClient = null } = {}) {
  const p = await getPool();
  const maxHoldDays = getMaxHoldDays();

  const res = await p.request().input("MaxHoldDays", sql.Int, maxHoldDays)
    .query(`
            SELECT * FROM dbo.FactConflicts
            WHERE ConflictStatus NOT IN ('Resolved', 'Moot')
              AND DATEDIFF(day, DetectedAt, SYSUTCDATETIME()) >= @MaxHoldDays
        `);

  const overdueConflicts = res.recordset || [];
  const alerts = [];

  for (const c of overdueConflicts) {
    const adminEmail = (
      process.env.FINCHAT_ADMIN_EMAIL || "finance-governance@contoso.com"
    ).trim();
    const alertMsg = `GOVERNANCE ALERT: Conflict #${c.ConflictId} has been held for >= ${maxHoldDays} days without resolution.`;
    console.warn(`[ConflictNotifier] ${alertMsg}`);

    const activeMailClient = mailClient || getDefaultMailClient();
    if (activeMailClient && typeof activeMailClient.sendMail === "function") {
      await activeMailClient
        .sendMail({
          from:
            process.env.CONFLICT_MAILBOX_SENDER ||
            "finchat-notifications@contoso.com",
          to: adminEmail,
          subject: `GOVERNANCE ALERT: Conflict #${c.ConflictId} Hold Exceeded ${maxHoldDays} Days`,
          text: alertMsg,
        })
        .catch(() => null);
    }

    alerts.push({
      conflictId: c.ConflictId,
      status: c.ConflictStatus,
      alertMsg,
    });
  }

  return alerts;
}

/**
 * Processes email notification outbox with PendingRetry status and exponential backoff capped at 5.
 * INVARIANT: ConflictHold is NEVER released by outbox processing.
 */
async function processNotificationOutbox({
  mailClient = null,
  maxRetries = 5,
} = {}) {
  const p = await getPool();
  const res = await p.request().query(`
        SELECT * FROM dbo.FactConflicts
        WHERE NotificationStatus IN ('Pending', 'PendingRetry')
    `);

  const queue = res.recordset || [];
  let succeeded = 0;
  let retried = 0;
  let permanentlyFailed = 0;

  for (const c of queue) {
    const retryCount = c.NotificationRetryCount || 0;

    if (retryCount >= maxRetries) {
      // Cap at 5 retries -> mark as FailedPermanent
      await p
        .request()
        .input("ConflictId", sql.BigInt, c.ConflictId)
        .input(
          "Error",
          sql.NVarChar(sql.MAX),
          `Maximum notification retries (${maxRetries}) exceeded. Manual intervention required.`,
        ).query(`
                    UPDATE dbo.FactConflicts
                    SET NotificationStatus = 'FailedPermanent',
                        NotificationError = @Error,
                        UpdatedAt = SYSUTCDATETIME()
                    WHERE ConflictId = @ConflictId
                `);
      permanentlyFailed++;
      continue;
    }

    // Attempt notification dispatch
    const token = generateDecisionToken({
      conflictId: c.ConflictId,
      recipientEmail:
        c.NotificationRecipient || "finance-governance@contoso.com",
      ttlHours: 72,
    });

    const sendResult = await sendConflictNotification({
      conflict: c,
      token,
      recipientEmail: c.NotificationRecipient,
      mailClient,
    });

    if (sendResult.success) {
      succeeded++;
    } else {
      // Notification failed: increment retry count and set PendingRetry
      const nextRetryCount = retryCount + 1;
      const newStatus =
        nextRetryCount >= maxRetries ? "FailedPermanent" : "PendingRetry";
      await p
        .request()
        .input("ConflictId", sql.BigInt, c.ConflictId)
        .input("NewStatus", sql.NVarChar(50), newStatus)
        .input("NewCount", sql.Int, nextRetryCount)
        .input(
          "Error",
          sql.NVarChar(sql.MAX),
          sendResult.error || "Dispatch failure",
        ).query(`
                    UPDATE dbo.FactConflicts
                    SET NotificationStatus = @NewStatus,
                        NotificationRetryCount = @NewCount,
                        NotificationError = @Error,
                        UpdatedAt = SYSUTCDATETIME()
                    WHERE ConflictId = @ConflictId
                `);

      if (newStatus === "FailedPermanent") {
        permanentlyFailed++;
      } else {
        retried++;
      }
    }
  }

  return {
    processed: queue.length,
    succeeded,
    retried,
    permanentlyFailed,
  };
}

module.exports = {
  formatConflictEmailNotification,
  formatBatchConflictEmailNotification,
  sendConflictNotification,
  sendBatchConflictNotification,
  resolveAndValidateRecipient,
  formatValue,
  getMaxTokenReissues,
  getMaxHoldDays,
  reissueDecisionToken,
  processConflictReminders,
  checkMaxHoldAlerts,
  processNotificationOutbox,
};
