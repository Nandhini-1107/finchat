const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveTimerSchedule } = require('../../../src/utils/config');

function withEnv(overrides, fn) {
    const previous = {};
    for (const key of Object.keys(overrides)) {
        previous[key] = process.env[key];
        if (overrides[key] === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = overrides[key];
        }
    }

    try {
        return fn();
    } finally {
        for (const key of Object.keys(overrides)) {
            if (previous[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = previous[key];
            }
        }
    }
}

function loadFresh(relativePath) {
    const resolved = require.resolve(relativePath);
    delete require.cache[resolved];
    return require(resolved);
}

test('Timer Cron Schedules: Strict Env-Only Resolution', async (t) => {

    await t.test('1. Throws when required cron env variable is missing or blank (zero fallback)', () => {
        withEnv({ TEST_MISSING_CRON: undefined }, () => {
            assert.throws(
                () => resolveTimerSchedule('TEST_MISSING_CRON'),
                /Missing required timer schedule environment variable: TEST_MISSING_CRON/
            );
        });

        withEnv({ TEST_EMPTY_CRON: '   ' }, () => {
            assert.throws(
                () => resolveTimerSchedule('TEST_EMPTY_CRON'),
                /Missing required timer schedule environment variable: TEST_EMPTY_CRON/
            );
        });
    });

    await t.test('2. Normalizes 5-field Unix cron to 6-field NCRONTAB and preserves 6-field NCRONTAB', () => {
        withEnv({ TEST_UNIX_CRON: '*/10 * * * *' }, () => {
            assert.equal(resolveTimerSchedule('TEST_UNIX_CRON'), '0 */10 * * * *');
        });

        withEnv({ TEST_NCRON: '30   */5 * * * *' }, () => {
            assert.equal(resolveTimerSchedule('TEST_NCRON'), '30 */5 * * * *');
        });
    });

    await t.test('3. Expands %VAR_NAME% placeholders against process.env and throws if unresolved', () => {
        withEnv({
            TEST_PLACEHOLDER_CRON: '%TEST_INNER_CRON%',
            TEST_INNER_CRON: '*/2 * * * *'
        }, () => {
            assert.equal(resolveTimerSchedule('TEST_PLACEHOLDER_CRON'), '0 */2 * * * *');
        });

        withEnv({
            TEST_PLACEHOLDER_CRON: '%TEST_UNSET_INNER_CRON%',
            TEST_UNSET_INNER_CRON: undefined
        }, () => {
            assert.throws(
                () => resolveTimerSchedule('TEST_PLACEHOLDER_CRON'),
                /Missing required timer schedule environment variable: TEST_PLACEHOLDER_CRON/
            );
        });
    });

    await t.test('4. Rejects malformed cron expressions with invalid field counts', () => {
        withEnv({ TEST_BAD_CRON: '* * *' }, () => {
            assert.throws(
                () => resolveTimerSchedule('TEST_BAD_CRON'),
                /Invalid cron expression for TEST_BAD_CRON/
            );
        });

        withEnv({ TEST_BAD_CRON_7: '0 0 0 1 * * 2026' }, () => {
            assert.throws(
                () => resolveTimerSchedule('TEST_BAD_CRON_7'),
                /Invalid cron expression for TEST_BAD_CRON_7/
            );
        });
    });

    await t.test('5. All 4 timer modules resolve all 6 schedules strictly from process.env', () => {
        withEnv({
            DOCUMENT_QUEUE_CRON: '0 */3 * * * *',
            RECONCILER_CRON: '*/20 * * * *',
            SHAREPOINT_SCAN_CRON: '0 0 2 1 * *',
            CONFLICT_REMINDERS_CRON: '0 15 * * * *',
            CONFLICT_HOLD_ALERT_CRON: '0 0 9 * * *',
            NOTIFICATION_OUTBOX_CRON: '*/7 * * * *'
        }, () => {
            const docQueue = loadFresh('../../../src/functions/processDocumentQueue');
            const reconciler = loadFresh('../../../src/functions/reconcilerTimer');
            const scanner = loadFresh('../../../src/functions/sharepointScanner');
            const lifecycle = loadFresh('../../../src/functions/conflictLifecycleTimer');

            assert.equal(docQueue.documentQueueSchedule, '0 */3 * * * *');
            assert.equal(reconciler.schedule, '0 */20 * * * *');
            assert.equal(scanner.scanSchedule, '0 0 2 1 * *');
            assert.equal(lifecycle.conflictRemindersSchedule, '0 15 * * * *');
            assert.equal(lifecycle.conflictHoldAlertSchedule, '0 0 9 * * *');
            assert.equal(lifecycle.notificationOutboxSchedule, '0 */7 * * * *');
        });
    });

    await t.test('6. Timer modules throw at startup if their env variable is missing', () => {
        const cases = [
            { file: '../../../src/functions/processDocumentQueue', envVar: 'DOCUMENT_QUEUE_CRON' },
            { file: '../../../src/functions/reconcilerTimer', envVar: 'RECONCILER_CRON' },
            { file: '../../../src/functions/sharepointScanner', envVar: 'SHAREPOINT_SCAN_CRON' },
            { file: '../../../src/functions/conflictLifecycleTimer', envVar: 'CONFLICT_REMINDERS_CRON' }
        ];

        for (const c of cases) {
            withEnv({ [c.envVar]: undefined }, () => {
                assert.throws(
                    () => loadFresh(c.file),
                    new RegExp(`Missing required timer schedule environment variable: ${c.envVar}`)
                );
            });
        }
    });

    await t.test('7. Timer source files contain zero hardcoded cron fallback literals', () => {
        const timerFiles = [
            'src/functions/processDocumentQueue.js',
            'src/functions/reconcilerTimer.js',
            'src/functions/sharepointScanner.js',
            'src/functions/conflictLifecycleTimer.js'
        ];
        const cronLiteralRe = /['"`]\s*(?:\d+|\*\/?\d*|\*)\s+(?:\d+|\*\/?\d*|\*)\s+(?:\d+|\*\/?\d*|\*)\s+(?:\d+|\*\/?\d*|\*)\s+(?:\d+|\*\/?\d*|\*)(?:\s+(?:\d+|\*\/?\d*|\*))?\s*['"`]/;

        for (const rel of timerFiles) {
            const content = fs.readFileSync(path.resolve(__dirname, '../../../', rel), 'utf8');
            assert.equal(
                cronLiteralRe.test(content),
                false,
                `${rel} must not contain any hardcoded cron schedule literals`
            );
        }
    });
});
