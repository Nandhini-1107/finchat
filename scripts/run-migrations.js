// scripts/run-migrations.js
// Automated CLI migration runner for database/migrations/*.sql against Azure SQL / SQL Server.

require('../src/utils/config');
const fs = require('fs');
const path = require('path');
const { parseArgs } = require('node:util');
const sql = require('mssql');

async function runMigrations() {
    const { values: { force, only, plan } } = parseArgs({
        options: { force: { type: 'boolean' }, only: { type: 'string' }, plan: { type: 'boolean' } }
    });
    const migrationsDir = path.resolve(__dirname, '../database/migrations');
    const allMigrations = fs.readdirSync(migrationsDir).filter(file => file.endsWith('.sql')).sort();
    const migrationFiles = only === undefined
        ? allMigrations
        : allMigrations.filter(file => file === only || file.startsWith(`${only}_`));
    if (only !== undefined && migrationFiles.length !== 1) {
        throw new Error(`--only must match one migration number or filename. Available: ${allMigrations.join(', ')}`);
    }
    if (plan) {
        console.log('Selected migrations (no database connection):');
        migrationFiles.forEach(file => console.log(file));
        return;
    }

    console.log('================================================================');
    console.log('       FINORA AI — AZURE SQL DATABASE MIGRATION RUNNER          ');
    console.log('================================================================\n');

    const parsedPort = parseInt(process.env.AZURE_SQL_PORT, 10);
    const config = {
        server: process.env.AZURE_SQL_SERVER,
        port: Number.isFinite(parsedPort) ? parsedPort : 1433,
        database: process.env.AZURE_SQL_DATABASE,
        user: process.env.AZURE_SQL_USER,
        password: process.env.AZURE_SQL_PASSWORD,
        options: {
            encrypt: process.env.AZURE_SQL_ENCRYPT !== 'false',
            trustServerCertificate: process.env.AZURE_SQL_TRUST_CERT === 'true' || process.env.AZURE_SQL_ENCRYPT === 'false'
        },
        connectionTimeout: 30000,
        requestTimeout: 60000
    };

    if (!config.server || !config.database || !config.user) {
        console.error('Error: AZURE_SQL_SERVER, AZURE_SQL_DATABASE, and AZURE_SQL_USER must be configured.');
        process.exit(1);
    }

    console.log(`Connecting to SQL Server: ${config.server}:${config.port} / ${config.database} (User: ${config.user})...`);
    let pool;
    try {
        pool = await sql.connect(config);
        console.log('[OK] Connected to SQL Server successfully.\n');
    } catch (err) {
        console.error('[ERROR] Failed to connect to SQL Server:', err.message);
        process.exit(1);
    }

    // Check existing SchemaMigrations history if table exists
    const appliedSet = new Set();
    try {
        const histRes = await pool.request().query(`
            IF OBJECT_ID('dbo.SchemaMigrations', 'U') IS NOT NULL
                SELECT MigrationName FROM dbo.SchemaMigrations WHERE Status IN ('Applied', 'BaselineSkipped');
        `);
        for (const row of (histRes.recordset || [])) {
            appliedSet.add(row.MigrationName);
        }
    } catch (_) {
        // Ignore if SchemaMigrations does not exist yet
    }

    console.log(`Selected ${migrationFiles.length} migration file(s) in database/migrations/:\n`);

    for (const file of migrationFiles) {
        if (!force && appliedSet.has(file)) {
            console.log(`[SKIP] ${file} (already recorded in dbo.SchemaMigrations)`);
            continue;
        }

        const filePath = path.join(migrationsDir, file);
        console.log(`--- Applying Migration: ${file} ---`);
        const sqlContent = fs.readFileSync(filePath, 'utf8');

        // Split by T-SQL 'GO' batch separators
        const batches = sqlContent
            .split(/\r?\n[gG][oO]\s*(?:\r?\n|$)/)
            .map(b => b.trim())
            .filter(b => b.length > 0);

        try {
            for (const batch of batches) {
                await pool.request().batch(batch);
            }
            console.log(`[PASS] Successfully applied ${file} (${batches.length} batch(es))\n`);
        } catch (err) {
            console.error(`[FAIL] Error executing migration ${file}:`, err.message);
            console.error('Aborting further migrations.');
            await pool.close();
            process.exit(1);
        }
    }

    console.log('\n================================================================');
    console.log('  MIGRATION RUN COMPLETED SUCCESSFULLY!                         ');
    console.log('================================================================');

    await pool.close();
}

runMigrations().catch(err => {
    console.error('Fatal error during migration:', err);
    process.exit(1);
});
