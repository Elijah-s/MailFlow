/**
 * Neutralize CSV/Excel spreadsheet formula injection on string cells.
 * Preserves numeric, boolean, and empty values untouched.
 */
const FORMULA_TRIGGER_PATTERN = /^[\s]*[=+\-@\t\r]/;

function sanitizeSpreadsheetCell(value) {
    if (typeof value !== 'string' || value.length === 0) {
        return value;
    }
    if (FORMULA_TRIGGER_PATTERN.test(value)) {
        return `'${value}`;
    }
    return value;
}

module.exports = {
    sanitizeSpreadsheetCell,
};
