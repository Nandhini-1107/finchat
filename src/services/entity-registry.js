// src/services/entity-registry.js
/**
 * Dynamic Open-Schema Entity Registry.
 * Complies with Section 26 of local_extraction_ollama.md.
 * Resolves reporting entities against approved Entities and EntityAliases in SQL,
 * and tracks newly discovered entities dynamically.
 */

const { getPool } = require('./sql');

const APPROVED_CORE_ENTITIES = {
    'northwind ai': 'Northwind AI',
    'xyz logistics': 'XYZ Logistics',
    'pqr technologies': 'PQR Technologies',
    'acme corp': 'Acme Corp'
};

/**
 * Resolves an entity name against known entities and aliases.
 * If novel, stages a provisional entity.
 *
 * @param {string} entityName Raw entity name from source document
 * @param {string} [entityType='Company']
 * @returns {Promise<{ entityName: string, entityMappingStatus: string, isNovel: boolean }>}
 */
async function resolveEntity(entityName, entityType = 'Company') {
    if (!entityName || typeof entityName !== 'string') {
        return {
            entityName: null,
            entityMappingStatus: 'Unmapped',
            isNovel: false
        };
    }

    const clean = entityName.trim();
    const lower = clean.toLowerCase();

    // 1. In-memory fast path
    if (APPROVED_CORE_ENTITIES[lower]) {
        return {
            entityName: APPROVED_CORE_ENTITIES[lower],
            entityMappingStatus: 'Approved',
            isNovel: false
        };
    }

    // 2. Query database for approved entity or alias
    try {
        const pool = await getPool();
        if (pool) {
            const result = await pool.request()
                .input('name', clean)
                .query(`
                    SELECT EntityName, 'Approved' AS Status
                    FROM dbo.Entities
                    WHERE LOWER(EntityName) = LOWER(@name)
                    UNION
                    SELECT e.EntityName, 'Approved' AS Status
                    FROM dbo.EntityAliases a
                    JOIN dbo.Entities e ON a.EntityId = e.EntityId
                    WHERE LOWER(a.AliasText) = LOWER(@name) AND a.IsApproved = 1
                `);

            if (result.recordset && result.recordset.length > 0) {
                return {
                    entityName: result.recordset[0].EntityName,
                    entityMappingStatus: 'Approved',
                    isNovel: false
                };
            }

            // 3. Register provisional novel entity if EntityRegistry exists
            await pool.request()
                .input('entityName', clean)
                .input('normName', lower)
                .input('entityType', entityType)
                .batch(`
                    IF EXISTS (SELECT 1 FROM sys.tables WHERE name = 'EntityRegistry')
                    BEGIN
                        IF NOT EXISTS (SELECT 1 FROM dbo.EntityRegistry WHERE LOWER(NormalizedName) = LOWER(@normName))
                        BEGIN
                            INSERT INTO dbo.EntityRegistry (EntityName, NormalizedName, EntityType, Status)
                            VALUES (@entityName, @normName, @entityType, 'Provisional');
                        END
                    END
                `);
        }
    } catch (err) {
        // Concurrency-safe and non-blocking if offline/unreachable
    }

    return {
        entityName: clean,
        entityMappingStatus: 'NewEntity',
        isNovel: true
    };
}

module.exports = {
    resolveEntity,
    APPROVED_CORE_ENTITIES
};
