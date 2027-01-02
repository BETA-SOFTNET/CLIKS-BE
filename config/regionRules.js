const REGION_RULES = {
  IN: {
    region: 'IN',
    currency: { code: 'INR', symbol: '₹', locale: 'en-IN' },
    fiscalYearStartMonth: 4, // April–March
    fiscalYearLabel: 'Apr – Mar',
    taxSystem: 'GST',
    taxLabel: 'GST',
    taxIdLabel: 'GSTIN',
    taxRates: [0, 5, 12, 18, 28],
    bankCodeLabel: 'IFSC Code',
    bankCodePlaceholder: 'HDFC0000123',
    supportsUpi: true,
    eInvoiceStandard: 'NIC_IRN_EWB'
  },
  EU: {
    region: 'EU',
    currency: { code: 'EUR', symbol: '€', locale: 'en-IE' },
    fiscalYearStartMonth: 1, // January–December
    fiscalYearLabel: 'Jan – Dec',
    taxSystem: 'EU_VAT',
    taxLabel: 'EU VAT',
    taxIdLabel: 'VAT Number',
    taxRates: [0, 5, 9, 13.5, 19, 20, 21, 23],
    bankCodeLabel: 'BIC / SWIFT',
    bankCodePlaceholder: 'DEUTDEFF',
    supportsUpi: false,
    eInvoiceStandard: 'PEPPOL_EN16931'
  },
  GB: {
    region: 'EU',
    currency: { code: 'GBP', symbol: '£', locale: 'en-GB' },
    fiscalYearStartMonth: 1,
    fiscalYearLabel: 'Jan – Dec',
    taxSystem: 'UK_VAT',
    taxLabel: 'UK VAT',
    taxIdLabel: 'UK VAT Number',
    taxRates: [0, 5, 20],
    bankCodeLabel: 'Sort Code / BIC',
    bankCodePlaceholder: 'BARCGB22',
    supportsUpi: false,
    eInvoiceStandard: 'MTD_UK_VAT'
  },
  DE: {
    region: 'EU',
    currency: { code: 'EUR', symbol: '€', locale: 'de-DE' },
    fiscalYearStartMonth: 1,
    fiscalYearLabel: 'Jan – Dec',
    taxSystem: 'EU_VAT',
    taxLabel: 'MwSt / VAT',
    taxIdLabel: 'USt-IdNr.',
    taxRates: [0, 7, 19],
    bankCodeLabel: 'BIC / SWIFT',
    bankCodePlaceholder: 'DEUTDEFF',
    supportsUpi: false,
    eInvoiceStandard: 'ZUGFERD_XRECHNUNG'
  },
  FR: {
    region: 'EU',
    currency: { code: 'EUR', symbol: '€', locale: 'fr-FR' },
    fiscalYearStartMonth: 1,
    fiscalYearLabel: 'Jan – Dec',
    taxSystem: 'EU_VAT',
    taxLabel: 'TVA / VAT',
    taxIdLabel: 'N° TVA',
    taxRates: [0, 5.5, 10, 20],
    bankCodeLabel: 'BIC / SWIFT',
    bankCodePlaceholder: 'BNPAFRPP',
    supportsUpi: false,
    eInvoiceStandard: 'FACTUR_X'
  },
  NL: {
    region: 'EU',
    currency: { code: 'EUR', symbol: '€', locale: 'nl-NL' },
    fiscalYearStartMonth: 1,
    fiscalYearLabel: 'Jan – Dec',
    taxSystem: 'EU_VAT',
    taxLabel: 'BTW / VAT',
    taxIdLabel: 'BTW-nummer',
    taxRates: [0, 9, 21],
    bankCodeLabel: 'BIC / SWIFT',
    bankCodePlaceholder: 'INGBNL2A',
    supportsUpi: false,
    eInvoiceStandard: 'PEPPOL_EN16931'
  },
  ES: {
    region: 'EU',
    currency: { code: 'EUR', symbol: '€', locale: 'es-ES' },
    fiscalYearStartMonth: 1,
    fiscalYearLabel: 'Jan – Dec',
    taxSystem: 'EU_VAT',
    taxLabel: 'IVA / VAT',
    taxIdLabel: 'NIF / VAT',
    taxRates: [0, 4, 10, 21],
    bankCodeLabel: 'BIC / SWIFT',
    bankCodePlaceholder: 'BBVAESMM',
    supportsUpi: false,
    eInvoiceStandard: 'FACTURAE_PEPPOL'
  },
  IT: {
    region: 'EU',
    currency: { code: 'EUR', symbol: '€', locale: 'it-IT' },
    fiscalYearStartMonth: 1,
    fiscalYearLabel: 'Jan – Dec',
    taxSystem: 'EU_VAT',
    taxLabel: 'IVA / VAT',
    taxIdLabel: 'Partita IVA',
    taxRates: [0, 4, 10, 22],
    bankCodeLabel: 'BIC / SWIFT',
    bankCodePlaceholder: 'UNCRITMM',
    supportsUpi: false,
    eInvoiceStandard: 'FATTURAPA_PEPPOL'
  },
  IE: {
    region: 'EU',
    currency: { code: 'EUR', symbol: '€', locale: 'en-IE' },
    fiscalYearStartMonth: 1,
    fiscalYearLabel: 'Jan – Dec',
    taxSystem: 'EU_VAT',
    taxLabel: 'EU VAT',
    taxIdLabel: 'Irish VAT No.',
    taxRates: [0, 9, 13.5, 23],
    bankCodeLabel: 'BIC / SWIFT',
    bankCodePlaceholder: 'AIBKIE2D',
    supportsUpi: false,
    eInvoiceStandard: 'PEPPOL_EN16931'
  }
};

const getRegionRules = (countryOrRegion) => {
  const serverRegion = (process.env.APP_REGION || 'IN').trim().toUpperCase();
  const key = (countryOrRegion || serverRegion).trim().toUpperCase();
  if (REGION_RULES[key]) return REGION_RULES[key];
  return REGION_RULES[serverRegion] || REGION_RULES.IN;
};

module.exports = {
  REGION_RULES,
  getRegionRules
};
