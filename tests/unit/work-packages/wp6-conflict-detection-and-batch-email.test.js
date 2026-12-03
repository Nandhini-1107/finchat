const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
    detectFinancialFactConflicts,
    buildFactIdentityKey,
    normalizePeriodForIdentity
} = require('../../../src/services/conflict-resolver');

const {
    formatConflictEmailNotification,
    formatBatchConflictEmailNotification,
    sendBatchConflictNotification
} = require('../../../src/services/conflict-notifier');

const {
    getConflictComparisonFacts,
    resolveConflictDecisionTransaction,
    setPool,
    resetPool
} = require('../../../src/services/sql');

test('WP6 Conflict Detection Unblock & Consolidated Per-Document Email', async (t) => {

    await t.test('1. getConflictComparisonFacts queries active + NeedsReview + held baselines without touching vw_FinancialFacts_Complete', async () => {
        const capturedQueries = [];
        const mockPool = {
            connected: true,
            request: () => {
                const req = {
                    input: () => req,
                    query: async (q) => {
                        capturedQueries.push(q);
                        return {
                            recordset: [
                                { FactId: 101, DocumentId: 20044, IngestionStatus: 'NeedsReview', MappingStatus: 'Approved', ContentHash: 'hash-a' },
                                { FactId: 102, DocumentId: 20061, IngestionStatus: 'PendingApproval', ConflictHold: 1, MappingStatus: 'Pending', ContentHash: 'hash-b' }
                            ]
                        };
                    }
                };
                return req;
            }
        };

        setPool(mockPool);
        try {
            const rows = await getConflictComparisonFacts();
            assert.equal(rows.length, 2);
            const sqlText = capturedQueries[0] || '';
            assert.ok(sqlText.includes('FROM dbo.FinancialFacts f'), 'Must query dbo.FinancialFacts directly');
            assert.ok(!sqlText.includes('vw_FinancialFacts_Complete'), 'Must bypass chat/reporting view');
            assert.ok(sqlText.includes("'NeedsReview'"), 'Must allow NeedsReview docs and facts');
            assert.ok(sqlText.includes("'PendingApproval'"), 'Must include held PendingApproval documents');
            assert.ok(sqlText.includes('d.ContentHash'), 'Must select ContentHash for duplicate deduplication');
            assert.ok(!sqlText.includes('ISNULL(d.ConflictHold, 0) = 0'), 'Must not filter out ConflictHold = 1 documents');
        } finally {
            resetPool();
        }
    });

    await t.test('2. detectFinancialFactConflicts matches NeedsReview & ConflictHold=1 baselines and skips Failed/Rejected/Superseded', () => {
        const incomingFacts = [
            {
                canonicalMetric: 'Revenue',
                entityName: 'Contoso Retail LLC',
                periodLabel: '2026 Q1',
                reportingBasis: 'Budget',
                reportingScope: 'Consolidated',
                normalizedValue: 100000,
                normalizedUnit: 'amount',
                currency: 'USD'
            }
        ];

        const existingFacts = [
            {
                FactId: 1,
                DocumentId: 20044,
                FileName: '08_Contoso_Retail_Budget_FY2026.xlsx',
                IngestionStatus: 'NeedsReview',
                MappingStatus: 'Approved',
                CanonicalMetric: 'Revenue',
                EntityName: 'Contoso Retail LLC',
                PeriodName: 'FY 2026 Q1',
                ReportingBasis: 'Budget',
                ReportingScope: 'Consolidated',
                NormalizedValue: 12000000,
                NormalizedUnit: 'amount',
                Currency: 'USD',
                ContentHash: 'master-hash-1'
            },
            {
                FactId: 2,
                DocumentId: 20061,
                FileName: 'Conflict_11.xlsx',
                IngestionStatus: 'PendingApproval',
                ConflictHold: 1,
                MappingStatus: 'Pending',
                CanonicalMetric: 'Revenue',
                EntityName: 'Contoso Retail LLC',
                PeriodName: 'Q1 2026',
                ReportingBasis: 'Budget',
                ReportingScope: 'Consolidated',
                NormalizedValue: 500000,
                NormalizedUnit: 'amount',
                Currency: 'USD',
                ContentHash: 'held-hash-2'
            },
            {
                FactId: 3,
                DocumentId: 20001,
                FileName: 'Failed_Upload.xlsx',
                IngestionStatus: 'Failed',
                MappingStatus: 'Approved',
                CanonicalMetric: 'Revenue',
                EntityName: 'Contoso Retail LLC',
                PeriodName: '2026 Q1',
                ReportingBasis: 'Budget',
                ReportingScope: 'Consolidated',
                NormalizedValue: 999999,
                NormalizedUnit: 'amount',
                Currency: 'USD',
                ContentHash: 'failed-hash-3'
            },
            {
                FactId: 4,
                DocumentId: 20002,
                FileName: 'Rejected_Fact.xlsx',
                IngestionStatus: 'Succeeded',
                MappingStatus: 'Rejected',
                CanonicalMetric: 'Revenue',
                EntityName: 'Contoso Retail LLC',
                PeriodName: '2026 Q1',
                ReportingBasis: 'Budget',
                ReportingScope: 'Consolidated',
                NormalizedValue: 888888,
                NormalizedUnit: 'amount',
                Currency: 'USD',
                ContentHash: 'rejected-hash-4'
            }
        ];

        const conflicts = detectFinancialFactConflicts(incomingFacts, existingFacts, {
            documentId: 20099,
            fileName: 'Incoming_Budget.xlsx'
        });

        assert.equal(conflicts.length, 2, 'Should detect NeedsReview and PendingApproval conflicts while skipping Failed and Rejected');
        assert.equal(conflicts[0].existingDocumentId, 20044, 'Approved fact must be prioritized first');
        assert.equal(conflicts[1].existingDocumentId, 20061, 'Pending/held fact must still be checked');
    });

    await t.test('3. normalizePeriodForIdentity unifies equivalent quarter, half-year, and FY labels', () => {
        assert.equal(normalizePeriodForIdentity('2026 Q1'), 'q1 2026');
        assert.equal(normalizePeriodForIdentity('FY 2026 Q1'), 'q1 2026');
        assert.equal(normalizePeriodForIdentity('Q1 2026'), 'q1 2026');
        assert.equal(normalizePeriodForIdentity('2026-H1'), 'h1 2026');
        assert.equal(normalizePeriodForIdentity('FY2026'), 'fy 2026');

        const idA = buildFactIdentityKey({ metric: 'Revenue', entity: 'Contoso', periodLabel: '2026 Q1', reportingBasis: 'Budget' });
        const idB = buildFactIdentityKey({ metric: 'Revenue', entity: 'Contoso', periodLabel: 'FY 2026 Q1', reportingBasis: 'Budget' });
        assert.equal(idA.keyHash, idB.keyHash);
    });

    await t.test('4. Duplicate copies with identical ContentHash and value produce a single conflict', () => {
        const incomingFacts = [
            { canonicalMetric: 'EBITDA', entityName: 'Contoso', periodLabel: 'Q1 2026', reportingBasis: 'Actual', normalizedValue: 250000 }
        ];
        const existingFacts = [
            {
                FactId: 10, DocumentId: 100, FileName: 'Master_Copy1.xlsx', ContentHash: 'dup-sha256',
                IngestionStatus: 'Succeeded', MappingStatus: 'Approved',
                CanonicalMetric: 'EBITDA', EntityName: 'Contoso', PeriodName: '2026 Q1', ReportingBasis: 'Actual', NormalizedValue: 300000
            },
            {
                FactId: 11, DocumentId: 105, FileName: 'Master_Copy2.xlsx', ContentHash: 'dup-sha256',
                IngestionStatus: 'Succeeded', MappingStatus: 'Approved',
                CanonicalMetric: 'EBITDA', EntityName: 'Contoso', PeriodName: 'FY 2026 Q1', ReportingBasis: 'Actual', NormalizedValue: 300000
            }
        ];

        const conflicts = detectFinancialFactConflicts(incomingFacts, existingFacts, { documentId: 200 });
        assert.equal(conflicts.length, 1);
        assert.equal(conflicts[0].existingDocumentId, 105, 'Newest DocumentId should be selected first');
    });

    await t.test('5. sendBatchConflictNotification sends 1 email containing all conflicts and omits Blob/SharePoint URLs', async () => {
        const sentPayloads = [];
        const executedAuditQueries = [];
        const mockMailClient = {
            sendMail: async (payload) => {
                sentPayloads.push(payload);
            }
        };
        const mockPool = {
            connected: true,
            request: () => {
                const req = {
                    inputs: {},
                    input: (k, _type, v) => {
                        req.inputs[k] = v;
                        return req;
                    },
                    query: async (q) => {
                        executedAuditQueries.push({ q, inputs: req.inputs });
                        return { recordset: [] };
                    }
                };
                return req;
            }
        };

        const batchConflicts = [
            {
                conflictId: 81,
                metric: 'Revenue',
                entity: 'Contoso Retail LLC',
                periodLabel: '2026 Q1',
                existingFileName: '08_Contoso_Retail_Budget_FY2026.xlsx',
                existingValue: 12000000,
                incomingValue: 100000,
                differencePercentage: 99.17,
                currency: 'USD',
                unit: 'amount',
                token: 'token-81'
            },
            {
                conflictId: 82,
                metric: 'Gross Profit',
                entity: 'Contoso Retail LLC',
                periodLabel: '2026 Q1',
                existingFileName: '08_Contoso_Retail_Budget_FY2026.xlsx',
                existingValue: 4800000,
                incomingValue: 40000,
                differencePercentage: 99.17,
                currency: 'USD',
                unit: 'amount',
                token: 'token-82'
            }
        ];

        setPool(mockPool);
        try {
            const res = await sendBatchConflictNotification({
                conflicts: batchConflicts,
                fileName: 'Conflict_11.xlsx',
                recipientEmail: 'finance.owner@contoso.com',
                mailClient: mockMailClient,
                baseUrl: 'https://finchat.example.com'
            });

            assert.equal(res.success, true);
            assert.equal(res.count, 2);
            assert.equal(sentPayloads.length, 1, 'Must dispatch exactly ONE email for the whole document');

            const mail = sentPayloads[0];
            assert.ok(mail.subject.includes('2 Financial Fact Conflicts Detected'), 'Subject must state total conflict count');
            assert.ok(mail.subject.includes('Conflict_11.xlsx'));
            assert.ok(mail.html.includes('#81') && mail.html.includes('#82'), 'HTML must present all conflicts');
            assert.ok(mail.html.includes('Revenue') && mail.html.includes('Gross Profit'));
            assert.ok(mail.html.includes('token-81') && mail.html.includes('token-82'), 'Must include per-conflict review links');
            assert.ok(mail.html.includes('/api/confirmConflict?token=token-81') && mail.html.includes('>Resolve<'), 'Must render single Resolve button to confirmation page');
            assert.ok(!mail.html.includes('Option A') && !mail.html.includes('Option B'), 'Batch email must NOT duplicate Option A/B buttons');
            assert.ok(!mail.text.includes('Option A') && !mail.text.includes('Option B'), 'Plain text must NOT duplicate Option A/B links');
            assert.ok(!mail.html.includes('View on SharePoint Web') && !mail.html.includes('View Read-Only Blob'), 'Must omit SharePoint/Blob URLs');
            assert.ok(!mail.text.includes('SharePoint Web Portal') && !mail.text.includes('Secure Blob Read-Only View'), 'Must omit SharePoint/Blob URLs in plain text');

            assert.equal(executedAuditQueries.length, 1);
            assert.equal(executedAuditQueries[0].inputs.ConflictId0, 81);
            assert.equal(executedAuditQueries[0].inputs.ConflictId1, 82);
            assert.equal(executedAuditQueries[0].inputs.Status, 'Sent');
        } finally {
            resetPool();
        }
    });

    await t.test('6. Single and batch email templates link to review page without Option A/B or Blob/SharePoint URLs', () => {
        const single = formatConflictEmailNotification({
            conflict: { conflictId: 1, metric: 'Revenue', periodLabel: 'Q1 2026', existingValue: 10, incomingValue: 20 },
            token: 'tok-single',
            baseUrl: 'https://finchat.example.com'
        });
        assert.ok(single.htmlBody.includes('https://finchat.example.com/api/confirmConflict?token=tok-single'));
        assert.ok(single.htmlBody.includes('Review &amp; Resolve Conflict'));
        assert.ok(!single.htmlBody.includes('Option A') && !single.htmlBody.includes('Option B'));

        const batch = formatBatchConflictEmailNotification({
            conflicts: [
                { conflictId: 1, metric: 'Revenue', periodLabel: 'Q1 2026', existingValue: 10, incomingValue: 20, token: 'tok-1' },
                { conflictId: 2, metric: 'EBITDA', periodLabel: 'Q1 2026', existingValue: 5, incomingValue: 8, token: 'tok-2' }
            ],
            fileName: 'Test.xlsx',
            baseUrl: 'https://finchat.example.com'
        });
        assert.ok(!batch.htmlBody.includes('View on SharePoint Web') && !batch.htmlBody.includes('blobSasUrl'));
        assert.ok(!batch.htmlBody.includes('Option A') && !batch.htmlBody.includes('Option B'));
        assert.ok(batch.textBody.includes('Conflict #1') && batch.textBody.includes('Conflict #2'));
    });

    await t.test('7. resolveConflictDecisionTransaction accepts Escalated conflicts', async () => {
        const queries = [];
        const makeTxReq = () => {
            const req = {
                input: () => req,
                query: async (q) => {
                    queries.push(q);
                    if (q.includes('FROM dbo.FactConflicts c WITH (UPDLOCK, ROWLOCK)')) {
                        return {
                            recordset: [{
                                ConflictId: 55,
                                ConflictStatus: 'Escalated',
                                SelectedFactId: null,
                                ExistingFactId: 10,
                                IncomingFactId: 20,
                                ExistingDocumentId: 1,
                                IncomingDocumentId: 2,
                                ExistingValue: 100,
                                IncomingValue: 200
                            }]
                        };
                    }
                    if (q.includes('UPDATE dbo.FactConflicts') && q.includes('ConflictStatus = @Status')) {
                        return { rowsAffected: [1] };
                    }
                    if (q.includes('SELECT COUNT(*) AS PendingCount')) {
                        return { recordset: [{ PendingCount: 0 }] };
                    }
                    if (q.includes('SELECT \n')) {
                        return { recordset: [{ ApprovedCount: 1, RejectedCount: 0, TotalCount: 1 }] };
                    }
                    return { recordset: [] };
                }
            };
            return req;
        };

        const mockTx = {
            begin: async () => {},
            commit: async () => {},
            rollback: async () => {},
            request: makeTxReq
        };
        const mockPool = {
            connected: true,
            transaction: () => mockTx,
            request: makeTxReq
        };

        setPool(mockPool);
        try {
            const res = await resolveConflictDecisionTransaction({
                conflictId: 55,
                action: 'accept_incoming',
                reviewerEmail: 'admin@contoso.com'
            });
            assert.equal(res.success, true);
            assert.equal(res.newStatus, 'ApprovedIncoming');
            const updateSql = queries.find(q => q.includes('SET SelectedFactId = @SelectedFactId'));
            assert.ok(updateSql.includes("'Escalated'"), 'UPDATE guard must include Escalated');
        } finally {
            resetPool();
        }
    });

    await t.test('8. Chat leak-guard view dbo.vw_FinancialFacts_Complete stays strictly intact', () => {
        const sqlSource = fs.readFileSync(path.resolve(__dirname, '../../../src/services/sql.js'), 'utf8');
        assert.ok(sqlSource.includes("WHERE f.MappingStatus = 'Approved' \r\n              AND ISNULL(d.ConflictHold, 0) = 0\r\n              AND d.IngestionStatus = 'Succeeded'") ||
            sqlSource.includes("WHERE f.MappingStatus = 'Approved'\n              AND ISNULL(d.ConflictHold, 0) = 0\n              AND d.IngestionStatus = 'Succeeded'") ||
            /WHERE f\.MappingStatus = 'Approved'\s+AND ISNULL\(d\.ConflictHold, 0\) = 0\s+AND d\.IngestionStatus = 'Succeeded'/.test(sqlSource),
            'vw_FinancialFacts_Complete leak guard must remain unchanged');
    });
});
