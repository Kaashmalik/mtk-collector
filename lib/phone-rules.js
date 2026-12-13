'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const PREFIX = { PK: '92', AE: '971', SA: '966', GB: '44', US: '1', CA: '1' };
  function result(raw, e164, type) { return { raw: String(raw || '').trim(), e164: e164 || '', type: type || 'unknown' }; }
  function parsePhone(value, country) {
    const raw = String(value ?? '').trim();
    const compact = raw.replace(/[\s().-]/g, '');
    if (!compact) return result(raw, '', 'unknown');
    const digits = compact.replace(/\D/g, '');
    if (country === 'PK') {
      if (/^(?:\+?92)?111\d{6}$/.test(compact) || /^042111\d{6}$/.test(digits)) {
        const local = digits.startsWith('92') ? digits.slice(2) : digits;
        return result(raw, `+92${local.startsWith('0') ? local.slice(1) : local}`, 'uan');
      }
      if (/^03\d{9}$/.test(digits)) return result(raw, `+92${digits.slice(1)}`, 'mobile');
      if (/^92?3\d{9}$/.test(digits)) return result(raw, `+92${digits.slice(-10)}`, 'mobile');
      if (/^0\d{2,3}\d{6,8}$/.test(digits)) return result(raw, `+92${digits.slice(1)}`, 'fixed');
      if (/^92\d{9,11}$/.test(digits)) return result(raw, `+${digits}`, digits.slice(2, 3) === '3' ? 'mobile' : 'fixed');
      return result(raw, '', 'unknown');
    }
    if (country === 'AE' || country === 'SA') {
      const dial = PREFIX[country];
      const mobilePrefix = country === 'AE' ? '5' : '5';
      const localDigits = digits.startsWith(dial) ? digits.slice(dial.length) : digits.replace(/^0/, '');
      if (/^5\d{8}$/.test(localDigits)) return result(raw, `+${dial}${localDigits}`, 'mobile');
      if (digits.startsWith(dial) && digits.length >= 10) return result(raw, `+${digits}`, 'fixed');
      return result(raw, '', 'unknown');
    }
    if (country === 'GB') {
      const local = digits.startsWith('44') ? digits.slice(2) : digits.replace(/^0/, '');
      if (/^7\d{9}$/.test(local)) return result(raw, `+44${local}`, 'mobile');
      if (/^[123]\d{8,9}$/.test(local)) return result(raw, `+44${local}`, 'fixed');
      return result(raw, '', 'unknown');
    }
    if (country === 'US' || country === 'CA') {
      const local = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
      if (/^[2-9]\d{2}[2-9]\d{6}$/.test(local)) return result(raw, `+1${local}`, 'fixed');
      return result(raw, '', 'unknown');
    }
    return result(raw, '', 'unknown');
  }
  MTK.parsePhone = parsePhone;
})();
