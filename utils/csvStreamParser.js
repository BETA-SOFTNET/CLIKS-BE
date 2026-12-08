const fs = require('fs');

/**
 * Streams a CSV file in constant memory and invokes `onBatch` every `batchSize` rows.
 * Supports RFC-4180 quoted fields, escaped quotes (""), CRLF/LF, and UTF-8 BOM.
 */
async function streamCsvRows(filePath, { onHeaders, onBatch, batchSize = 2000 }) {
    return new Promise((resolve, reject) => {
        const stream = fs.createReadStream(filePath, {
            encoding: 'utf8',
            highWaterMark: 64 * 1024
        });

        let headers = null;
        let batch = [];
        let row = [''];
        let inQuotes = false;
        let prevWasQuoteInQuoted = false;
        let isFirstChunk = true;
        let totalDataRows = 0;

        const flushRow = async () => {
            const isEmptyRow = row.length === 1 && row[0] === '';
            const currentRow = row;
            row = [''];
            if (isEmptyRow) return;

            if (!headers) {
                headers = currentRow.map((h) => String(h || '').trim());
                if (onHeaders) await onHeaders(headers);
                return;
            }

            totalDataRows++;
            batch.push({ rowNumber: totalDataRows + 1, values: currentRow });
            if (batch.length >= batchSize) {
                const toProcess = batch;
                batch = [];
                if (onBatch) await onBatch(toProcess, headers);
            }
        };

        stream.on('data', async (chunk) => {
            stream.pause();
            try {
                let text = chunk;
                if (isFirstChunk) {
                    isFirstChunk = false;
                    if (text.charCodeAt(0) === 0xFEFF) {
                        text = text.slice(1);
                    }
                }

                for (let i = 0; i < text.length; i++) {
                    const ch = text[i];

                    if (inQuotes) {
                        if (prevWasQuoteInQuoted) {
                            prevWasQuoteInQuoted = false;
                            if (ch === '"') {
                                row[row.length - 1] += '"';
                                continue;
                            }
                            inQuotes = false;
                            // Fall through to handle `ch` outside quotes
                        } else if (ch === '"') {
                            prevWasQuoteInQuoted = true;
                            continue;
                        } else {
                            row[row.length - 1] += ch;
                            continue;
                        }
                    }

                    if (ch === '"') {
                        inQuotes = true;
                    } else if (ch === ',') {
                        row.push('');
                    } else if (ch === '\n') {
                        await flushRow();
                    } else if (ch === '\r') {
                        // Ignore \r; \n will flush row (or flush if standalone)
                    } else {
                        row[row.length - 1] += ch;
                    }
                }

                stream.resume();
            } catch (err) {
                stream.destroy();
                reject(err);
            }
        });

        stream.on('end', async () => {
            try {
                if (prevWasQuoteInQuoted) {
                    inQuotes = false;
                    prevWasQuoteInQuoted = false;
                }
                if (row.length > 1 || row[0] !== '') {
                    await flushRow();
                }
                if (batch.length > 0 && onBatch) {
                    const remaining = batch;
                    batch = [];
                    await onBatch(remaining, headers);
                }
                resolve({ totalDataRows, headers: headers || [] });
            } catch (err) {
                reject(err);
            }
        });

        stream.on('error', reject);
    });
}

module.exports = { streamCsvRows };
