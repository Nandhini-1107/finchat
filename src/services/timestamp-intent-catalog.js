'use strict';

const fs = require('node:fs');
const defaults = require('./timestamp-intent-catalog.json');

function loadCatalog(path = process.env.TIMESTAMP_INTENT_CATALOG_PATH) {
    let overrides = {};
    if (path) {
        try {
            overrides = JSON.parse(fs.readFileSync(path, 'utf8'));
        } catch (error) {
            console.warn('Timestamp phrase catalog could not be read. Using bundled defaults.');
        }
    }
    return Object.fromEntries(Object.entries(defaults).map(([key, pattern]) => {
        const candidate = overrides?.[key];
        try {
            return [key, new RegExp(typeof candidate === 'string' && candidate.trim() && candidate.length <= 2000 ? candidate : pattern, 'i')];
        } catch {
            console.warn(`Invalid timestamp phrase rule "${key}". Using the bundled rule.`);
            return [key, new RegExp(pattern, 'i')];
        }
    }));
}

module.exports = { rules: loadCatalog(), loadCatalog };
