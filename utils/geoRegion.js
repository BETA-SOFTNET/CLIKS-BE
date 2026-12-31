let geoip = null;
try {
  geoip = require('geoip-lite');
} catch {
  geoip = null;
}

const EU_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR',
  'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL',
  'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'GB', 'UK', 'NO',
  'IS', 'LI', 'CH', 'EU'
]);

const DEFAULT_LANG_BY_COUNTRY = {
  DE: 'de',
  AT: 'de',
  CH: 'de',
  FR: 'fr',
  BE: 'fr',
  LU: 'fr',
  ES: 'es',
  IT: 'it'
};

const extractClientIp = (req) => {
  const cfIp = req.headers?.['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) {
    return cfIp.trim();
  }

  const realIp = req.headers?.['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }

  const forwarded = req.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }

  const rawIp = req.ip || req.socket?.remoteAddress || '';
  return String(rawIp).replace(/^::ffff:/, '').trim();
};

const isPrivateIp = (ip) => {
  if (!ip) return true;
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
  return false;
};

const mapCountryToRegionMeta = (countryCode, source) => {
  const serverRegion = (process.env.APP_REGION || 'IN').trim().toUpperCase();
  const normalizedCountry = (countryCode || '').trim().toUpperCase();

  if (!normalizedCountry) {
    return {
      region: serverRegion,
      country: serverRegion === 'EU' ? 'EU' : 'IN',
      currency: serverRegion === 'EU' ? 'EUR' : 'INR',
      defaultLang: 'en',
      source: 'server_default'
    };
  }

  const region = EU_COUNTRIES.has(normalizedCountry) ? 'EU' : 'IN';
  const currency = normalizedCountry === 'GB' || normalizedCountry === 'UK'
    ? 'GBP'
    : region === 'EU'
      ? 'EUR'
      : 'INR';

  return {
    region,
    country: normalizedCountry === 'UK' ? 'GB' : normalizedCountry,
    currency,
    defaultLang: DEFAULT_LANG_BY_COUNTRY[normalizedCountry] || 'en',
    source
  };
};

const detectCountryFromRequest = (req) => {
  const cfCountry = (req.headers?.['cf-ipcountry'] || '').toString().trim().toUpperCase();
  if (cfCountry && cfCountry !== 'XX' && cfCountry !== 'T1') {
    return mapCountryToRegionMeta(cfCountry, 'cf_ipcountry');
  }

  const clientIp = extractClientIp(req);
  if (geoip && clientIp && !isPrivateIp(clientIp)) {
    const lookup = geoip.lookup(clientIp);
    if (lookup?.country) {
      return mapCountryToRegionMeta(lookup.country, 'geoip_lite');
    }
  }

  return mapCountryToRegionMeta(null, 'server_default');
};

module.exports = {
  detectCountryFromRequest,
  extractClientIp,
  EU_COUNTRIES
};
