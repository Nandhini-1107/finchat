const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const sqlService = require('../../src/services/sql');

function createRecordingPool(captures) {
    return {
        connected: true,
        request() {
            const req = {
                _inputs: [],
                input(name, type, value) {
                    const maxLen = type && typeof type.length === 'number' ? type.length : null;
                    captures.push({ name, maxLen, value });
                    req._inputs.push({ name, maxLen, value });
                    return req;
                },
                async query() {
                    return {
                        recordset: [{
                            DocumentId: 101,
                            EntityId: 11,
                            MetricId: 22,
                            PeriodId: 33,
                            FactId: 44
                        }]
                    };
                }
            };
            return req;
        }
    };
}

function assertAllNVarCharInputsWithinBounds(captures) {
    for (const item of captures) {
        if (typeof item.value === 'string' && typeof item.maxLen === 'number' && item.maxLen > 0) {
            assert.ok(
                item.value.length <= item.maxLen,
                `Parameter "@${item.name}" length ${item.value.length} exceeds sql.NVarChar(${item.maxLen})`
            );
        }
        if (item.value instanceof Date) {
            assert.ok(!Number.isNaN(item.value.getTime()), `Parameter "@${item.name}" is Invalid Date`);
        }
    }
}

describe('sql.js TDS 0xE7 NVarChar length and Date safety', () => {
    afterEach(() => {
        sqlService.resetPool();
    });

    it('preserves uniqueness while bounding 101+ char SharePoint driveId|driveItemId in LogicalDocumentId', () => {
        const prefix67 = 'b!' + 'A'.repeat(64) + '|';
        const key1 = prefix67 + '01' + 'X'.repeat(31) + '1';
        const key2 = prefix67 + '01' + 'X'.repeat(31) + '2';

        assert.equal(key1.length, 101);
        assert.equal(key2.length, 101);

        const fit1 = sqlService.fitBoundedIdentifier(key1, 100);
        const fit2 = sqlService.fitBoundedIdentifier(key2, 100);

        assert.ok(fit1.length <= 100);
        assert.ok(fit2.length <= 100);
        assert.notEqual(fit1, fit2);
        assert.equal(sqlService.fitBoundedIdentifier(key1, 100), fit1);
        assert.equal(sqlService.fitBoundedIdentifier('DOC-12345', 100), 'DOC-12345');
    });

    it('caps LogicalDocumentId, FileName, DocumentIssuer and sanitizes invalid ModifiedDate in createDocument', async () => {
        const captures = [];
        sqlService.setPool(createRecordingPool(captures));

        const spKey = 'b!' + 'Z'.repeat(64) + '|' + '01' + 'Q'.repeat(40);
        const docId = await sqlService.createDocument({
            fileName: 'A'.repeat(300) + '.pdf',
            sourceType: 'SharePoint',
            authorityRank: 2,
            logicalDocumentId: spKey,
            documentIssuer: 'E'.repeat(250),
            modifiedDate: 'not-a-valid-date'
        });

        assert.equal(docId, 101);
        assertAllNVarCharInputsWithinBounds(captures);

        const logicalParam = captures.find(c => c.name === 'LogicalDocumentId');
        assert.ok(logicalParam && logicalParam.value.length === 100);
        const modifiedAtParam = captures.find(c => c.name === 'ModifiedAt');
        assert.equal(modifiedAtParam.value, null);
    });

    it('caps oversized @EntityName, Metric, PeriodName, and fact fields without exceeding TDS metadata length', async () => {
        const captures = [];
        sqlService.setPool(createRecordingPool(captures));

        await sqlService.resolveEntityAlias('Corp ' + 'X'.repeat(240));
        await sqlService.findOrCreateEntity('Corp ' + 'X'.repeat(240));
        await sqlService.resolveMetricAlias('Metric ' + 'Y'.repeat(240));
        await sqlService.findOrCreateMetric('Metric ' + 'Y'.repeat(240));
        await sqlService.findOrCreatePeriod('Period ' + 'P'.repeat(140), 'bad-date', '2025-12-31');

        await sqlService.insertFinancialFacts(101, [{
            entity: 'Corp ' + 'X'.repeat(240),
            metric: 'Metric ' + 'Y'.repeat(240),
            originalLabel: 'Label ' + 'L'.repeat(350),
            periodLabel: 'Period ' + 'P'.repeat(140),
            numericValue: 12345,
            unit: 'AED',
            reportingBasis: 'Actual',
            sourceLocation: 'Page 1 ' + 'S'.repeat(400),
            sourceLocationText: 'Page 1 ' + 'S'.repeat(600),
            currency: 'CURRENCY_LONGER_THAN_10'
        }], 2, 'F'.repeat(300) + '.pdf');

        await sqlService.updateDocumentMetadata(101, {
            DocumentIssuer: 'Issuer ' + 'I'.repeat(250),
            LogicalDocumentId: 'b!' + 'Z'.repeat(64) + '|' + '01' + 'Q'.repeat(40),
            ModifiedAt: 'invalid-date-string'
        });

        assertAllNVarCharInputsWithinBounds(captures);
    });
});
