const path = require('path');
const fs = require('fs');
require('dotenv').config();

// Auto-load local.settings.json in development environments
if (!process.env.AZURE_SQL_SERVER) {
    const localSettingsPath = path.resolve(__dirname, '../../local.settings.json');
    if (fs.existsSync(localSettingsPath)) {
        try {
            const raw = fs.readFileSync(localSettingsPath, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed.Values) {
                for (const [key, val] of Object.entries(parsed.Values)) {
                    if (!process.env[key]) {
                        process.env[key] = String(val);
                    }
                }
            }
        } catch (_) {}
    }
}

/**
 * Evaluates whether authentication and authorization enforcement is active.
 * Phase 2 Boundary Guardrail (Operating Rule A.7).
 * Reads process.env.ENFORCE_AUTH at call time without mutating process.env.
 * Defaults to false if ENFORCE_AUTH is unset, empty, or false.
 */
function isAuthEnforced() {
    const val = (process.env.ENFORCE_AUTH || '').trim().toLowerCase();
    return val === 'true' || val === '1';
}

/**
 * Resolves an Azure Functions 6-field NCRONTAB schedule strictly from process.env.
 * - Throws if the environment variable is missing or blank (zero code fallbacks).
 * - Expands "%VAR_NAME%" placeholders against process.env and throws if unresolved.
 * - Normalizes 5-field Unix cron ("*\/15 * * * *") -> 6-field NCRONTAB ("0 *\/15 * * * *").
 * - Throws if the resolved value does not have 5 or 6 whitespace-separated fields.
 */
function resolveTimerSchedule(envVarName) {
    let raw = (process.env[envVarName] || '').trim();

    if (raw.startsWith('%') && raw.endsWith('%') && raw.length > 2) {
        const innerKey = raw.slice(1, -1).trim();
        raw = (process.env[innerKey] || '').trim();
    }

    if (!raw) {
        throw new Error(
            `Missing required timer schedule environment variable: ${envVarName}. Set it in .env, local.settings.json, or Azure App Settings.`
        );
    }

    const parts = raw.split(/\s+/);
    if (parts.length === 5) {
        return `0 ${parts.join(' ')}`;
    }
    if (parts.length === 6) {
        return parts.join(' ');
    }

    throw new Error(
        `Invalid cron expression for ${envVarName}: "${raw}". Expected 5-field Unix cron or 6-field NCRONTAB.`
    );
}

module.exports = {
    isAuthEnforced,
    resolveTimerSchedule
};
