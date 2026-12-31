const { app } = require('@azure/functions');
const { resolveTimerSchedule } = require('../utils/config');
const { purgeExpiredTurns } = require('../services/chat-turns');
const { purgeExpiredMemories } = require('../services/user-memory');

const retentionPurgeSchedule = resolveTimerSchedule('CHAT_SESSION_PURGE_CRON');

app.timer('retentionPurgeTimer', {
    schedule: retentionPurgeSchedule,
    handler: async (_myTimer, context) => {
        context.log('[Timer] Starting ChatTurns & UserMemories Retention Purge...');
        try {
            const turnSummary = await purgeExpiredTurns();
            const memorySummary = await purgeExpiredMemories();
            const summary = { ...turnSummary, ...memorySummary };
            context.log(`[Timer] Retention Purge completed: ${JSON.stringify(summary)}`);
            return summary;
        } catch (err) {
            context.error(`[Timer] Retention Purge error: ${err.message}`);
            throw err;
        }
    }
});

module.exports = { retentionPurgeSchedule };
