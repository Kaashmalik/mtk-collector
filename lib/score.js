'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const BEAUTY_RULES = [
    ['Barbershop', ['barber']],
    ['Nail Salon', ['nail']],
    ['Spa', ['spa', 'massage', 'hammam', 'wellness']],
    ['Beauty Clinic', ['beauty clinic', 'skin clinic', 'laser clinic', 'aesthetic', 'derma', 'cosmetology', 'cosmetic clinic']],
    ['Bridal / Makeup Studio', ['bridal', 'makeup studio', 'makeup artist']],
    ['Hair Salon', ['hair salon', 'hair studio', 'hairdresser']],
    ['Beauty Salon', ['salon', 'parlour', 'parlor', 'beauty']]
  ];
  const BEAUTY_SIGNALS = ['salon', 'spa', 'beauty', 'hair', 'nail', 'barber', 'makeup', 'make up', 'bridal', 'skin', 'laser', 'aesthetic', 'cosmetology', 'cosmetic', 'threading', 'waxing', 'facial', 'massage', 'hammam', 'derma', 'parlour', 'parlor', 'wellness'];
  const BEAUTY_EXCLUSIONS = ['supply', 'wholesale', 'distributor', 'academy', 'school', 'college', 'training', 'institute', 'pharmacy', 'hospital', 'dental', 'dentist', 'medical center', 'general store', 'supermarket', 'cosmetics store', 'beauty store'];
  const TYPE_RULES = [
    ['Software House / IT Services', ['software house', 'software company', 'software firm', 'it company', 'it firm', 'tech company', 'technology company', 'web development', 'app development', 'game development', 'digital agency', 'digital marketing', 'seo company', 'software testing', 'systems integration', 'it park']],
    ['Printing / Publishing', ['printing press', 'printers', 'printing', 'publisher', 'publishing', 'book shop', 'bookstore', 'stationery']],
    ['Manufacturer / Industrial', ['industries', 'industry', 'mill', 'factory', 'manufacturing', 'engineering', 'steel', 'foundry', 'forging', 'plastic', 'rubber', 'chemical', 'packaging', 'textile', 'spinning', 'processing', 'fabrication', 'workshop']],
    ['Auto / Machinery', ['auto parts', 'automobile', 'motors', 'tyre', 'tire', 'spare parts', 'machinery', 'tractor', 'engine', 'auto market', 'motorcycle']],
    ['Healthcare / Medical', ['hospital', 'clinic', 'dental', 'dentist', 'diagnostic', 'laboratory', 'lab', 'pharmaceutical', 'pharma', 'surgical', 'medical store', 'medical center', 'physio', 'veterinary', 'pharmacy']],
    ['Construction / Real Estate', ['real estate', 'estate agency', 'estate agent', 'builders', 'builder', 'construction', 'architect', 'property', 'tile', 'sanitary', 'hardware', 'paint', 'glass', 'marble', 'granite', 'building materials', 'cement', 'timber', 'wood works', 'furniture', 'interior design', 'lighting']],
    ['Wholesale / Distribution', ['wholesale', 'wholesaler', 'wholesalers', 'trader', 'traders', 'trading', 'distributor', 'distribution', 'supplier', 'suppliers', 'importer', 'exporter', 'general order', 'mandi']],
    ['Electronics / IT Hardware', ['electronics', 'electric', 'appliances', 'mobile shop', 'mobile phone', 'computer', 'laptop', 'cctv', 'solar', 'led', 'sound system', 'networking']],
    ['Education / Schools', ['school', 'schools', 'college', 'academy', 'institute', 'tuition center', 'tuition centre', 'coaching center', 'coaching centre', 'training center', 'training centre', 'montessori', 'o levels', 'a levels']],
    ['Gym / Fitness', ['gym', 'fitness center', 'fitness centre', 'health club', 'crossfit']],
    ['Agriculture / Dairy', ['dairy farm', 'dairy', 'cattle farm', 'livestock', 'poultry farm', 'poultry', 'agriculture', 'agri farm']],
    ['Sports & Media', ['sports academy', 'sports club', 'cricket academy', 'cricket ground', 'football club', 'sports complex', 'sports facility']],
    ['Restaurant / Hospitality', ['restaurant', 'cafe', 'café', 'coffee', 'bakery', 'catering', 'hotel', 'guest house', 'fast food', 'food street', 'sweet', 'bakers', 'dhaba', 'banquet']],
    ['Corporate / Professional Services', ['corporate office', 'head office', 'insurance', 'bank', 'banking', 'finance', 'consultant', 'consulting', 'chartered', 'accountant', 'audit', 'tax', 'law firm', 'advocate', 'legal', 'hr', 'recruitment', 'employment agency', 'advertising agency', 'marketing agency', 'media', 'multimedia', 'logistics', 'cargo', 'courier', 'shipping', 'travel agency']],
    ['Retail / Consumer Brands', ['store', 'shop', 'mart', 'superstore', 'garments', 'clothing', 'fashion', 'boutique', 'footwear', 'shoes', 'jewellers', 'jewelry', 'cosmetics', 'toys']]
  ];
  const TYPE_POINTS = {
    'Education / Schools': 9, 'Retail / Consumer Brands': 8, 'Restaurant / Hospitality': 7,
    'Healthcare / Medical': 7, 'Wholesale / Distribution': 7, 'Manufacturer / Industrial': 7,
    'Construction / Real Estate': 7, 'Gym / Fitness': 6, 'Electronics / IT Hardware': 6,
    'Corporate / Professional Services': 6, 'Agriculture / Dairy': 6, 'Auto / Machinery': 5,
    'Sports & Media': 5, 'Beauty Salon': 5, Spa: 5, 'Hair Salon': 4, 'Beauty Clinic': 4,
    'Nail Salon': 4, 'Bridal / Makeup Studio': 4, Barbershop: 3, 'Printing / Publishing': 3,
    'Software House / IT Services': -30, Other: -10
  };
  const TIER_POINTS = { A: 8, B: 3, C: -5 };
  const PRODUCT_CODES = {
    health: 'meds', agriculture: 'dairy', education: 'edu', commerce: 'tijarat', food: 'tijarat',
    fashion: 'laraib', retail_finance: 'instalease', security: 'alertpro', sports: 'sports',
    procurement: 'procurement', media: 'radar', realestate: 'codex'
  };
  const DEFAULTS = {
    competitor_types: ['Software House / IT Services'],
    competitor_exclusions: ['software house', 'software company', 'software firm', 'it company', 'it firm', 'it services', 'tech company', 'technology company', 'web development', 'app development', 'web design', 'software developer', 'systems integration', 'web hosting', 'digital marketing agency', 'digital agency', 'seo agency', 'seo company'],
    education_signals: ['school', 'schools', 'academy', 'college', 'institute', 'tuition center', 'coaching center', 'training center', 'learning center', 'o levels', 'a levels', 'montessori'],
    structural_exclusions: ['mosque', 'masjid', 'park', 'playground', 'residence', 'apartment', 'housing society', 'museum', 'library', 'monument', 'shrine', 'tourist attraction', 'imambargah', 'church', 'gurdwara', 'temple', 'graveyard', 'cemetery', 'government office', 'police station', 'fire station'],
    scoring: { no_website: 20, social_no_website: 8, site_no_social: 4, review_budget: { 400: 18, 151: 15, 51: 10, 11: 5, 1: 2, 0: -3 }, email_present: 4, phone_present: 3, recent_reviews: 5, online_booking_penalty: 4, competitor_cap: 25 }
  };
  function hasKeyword(value, keyword) {
    const text = ` ${MTK.normText(value)} `;
    const phrase = MTK.normText(keyword);
    if (!phrase) return false;
    const words = phrase.split(' ');
    const stem = words.pop();
    const body = [...words, `${stem}(?:ies|es|s)?`].join('\\s+');
    return new RegExp(`(?:^|\\s)${body}(?:$|\\s)`, 'u').test(text);
  }
  function hasAny(value, keywords) { return keywords.some((keyword) => hasKeyword(value, keyword)); }
  function classifyBusinessType(category = '', name = '', services = []) {
    const serviceList = Array.isArray(services) ? services : String(services || '').split(',').map((value) => value.trim()).filter(Boolean);
    const primary = MTK.normText(`${category} ${name}`);
    for (const [type, keywords] of BEAUTY_RULES) if (hasAny(primary, keywords)) return type;
    for (const [type, keywords] of TYPE_RULES) if (hasAny(primary, keywords)) return type;
    const combined = `${primary} ${MTK.normText(serviceList.join(' '))}`;
    for (const [type, keywords] of BEAUTY_RULES) if (hasAny(combined, keywords)) return type;
    for (const [type, keywords] of TYPE_RULES) if (hasAny(combined, keywords)) return type;
    return 'Other';
  }
  function isLocalityNoise(name = '') {
    const tokens = MTK.normText(name).split(' ').filter(Boolean);
    const locality = new Set(['dha', 'bahria', 'cda', 'defence', 'defense', 'phase', 'block', 'sector', 'society', 'colony', 'campus', 'town', 'city', 'village', 'extension', 'ext', 'street', 'road', 'rd', 'avenue', 'boulevard', 'chowk', 'morh', 'mori', 'market', 'bazaar', 'bazar', 'plaza', 'complex', 'building', 'stop', 'lahore', 'pakistan', 'punjab', 'the', 'and']);
    return !tokens.some((token) => !locality.has(token) && !/^\d+$/.test(token) && token.length > 1);
  }
  function isMtkCodexBusiness(lead, config = DEFAULTS) {
    const text = `${lead.category || ''} ${lead.name || ''}`;
    if (!MTK.normText(text)) return false;
    if (hasAny(text, config.structural_exclusions || DEFAULTS.structural_exclusions)) return false;
    if (hasAny(text, config.competitor_exclusions || DEFAULTS.competitor_exclusions)) return false;
    if (hasAny(text, BEAUTY_SIGNALS)) return !hasAny(text, BEAUTY_EXCLUSIONS);
    if (hasAny(text, config.education_signals || DEFAULTS.education_signals)) return true;
    if (hasAny(text, ['mosque', 'masjid', 'park', 'garden', 'playground', 'residence', 'apartment', 'housing society', 'museum', 'library', 'monument', 'shrine', 'tourist attraction', 'university', 'college', 'school', 'academy', 'institute'])) return false;
    return classifyBusinessType(lead.category, lead.name) !== 'Other' || hasAny(text, ['company', 'co', 'corporation', 'enterprise', 'group', 'association', 'society', 'centre', 'center', 'agency', 'office', 'pvt', 'private limited', 'ltd', 'limited']);
  }
  function matchIndustry(lead, industries = []) {
    const select = (text) => industries.filter((industry) => (industry.tags || []).some((tag) => (tag.values || []).some((keyword) => hasKeyword(text, keyword))))
      .sort((a, b) => Number(b.weight || 0) - Number(a.weight || 0))[0] || null;
    return select(`${lead.category || ''} ${lead.name || ''}`) || select(lead.query?.keyword || '') || null;
  }
  function int(value) { const parsed = Number(String(value ?? '').replace(/,/g, '').match(/-?\d+/)?.[0]); return Number.isFinite(parsed) ? parsed : 0; }
  function rating(value) { const parsed = Number(String(value ?? '').replace(',', '.').match(/\d+(?:\.\d+)?/)?.[0]); return Number.isFinite(parsed) ? parsed : 0; }
  function recencyPoints(value, now = new Date()) {
    if (!value) return 4;
    const time = Date.parse(value);
    if (!Number.isFinite(time)) return 4;
    const age = Math.floor((now.getTime() - time) / 86_400_000);
    if (age <= 90) return 15;
    if (age <= 365) return 10;
    if (age <= 730) return 5;
    return 0;
  }
  function budgetPoints(count, scoring) {
    const levels = Object.entries(scoring.review_budget || DEFAULTS.scoring.review_budget).map(([threshold, points]) => [Number(threshold), Number(points)]).sort((a, b) => b[0] - a[0]);
    return levels.find(([threshold]) => count >= threshold)?.[1] ?? -3;
  }
  function growth(lead, reviewCount, stars, now = new Date()) {
    let score = reviewCount >= 400 ? 40 : reviewCount >= 151 ? 36 : reviewCount >= 51 ? 28 : reviewCount >= 11 ? 18 : reviewCount >= 1 ? 8 : 0;
    score += stars >= 4.7 ? 20 : stars >= 4.4 ? 16 : stars >= 4 ? 10 : stars >= 3.5 ? 4 : 0;
    score += recencyPoints(lead.latest_review_date, now);
    score += lead.website ? 4 : 0;
    score += lead.has_online_booking === 'yes' || lead.has_online_booking === true ? 3 : 0;
    return Math.max(0, Math.min(score, 100));
  }
  function scoreLead(input, industries = [], config = DEFAULTS, now = new Date()) {
    const lead = { ...input };
    const businessType = lead.business_type || classifyBusinessType(lead.category, lead.name, lead.services || []);
    const industry = matchIndustry(lead, industries);
    const count = Math.max(0, int(lead.review_count ?? lead.google_review_count));
    const stars = rating(lead.rating ?? lead.google_rating);
    const socialLinks = lead.social_links || {};
    const hasSocial = Boolean(lead.instagram_url || lead.facebook_url || Object.values(socialLinks).some(Boolean));
    const hasWebsite = Boolean(lead.website || lead.has_website === 'yes');
    const hasBooking = lead.has_online_booking === 'yes' || lead.has_online_booking === true || Boolean(lead.booking_provider);
    const scoring = config.scoring || DEFAULTS.scoring;
    let score = 50 + budgetPoints(count, scoring);
    if (stars >= 4.5) score += 8;
    else if (stars >= 4) score += 4;
    else if (stars > 0 && stars < 3.8) score -= 8;
    if (!hasWebsite) {
      score += Number(scoring.no_website);
      if (hasSocial) score += Number(scoring.social_no_website);
    } else {
      if (!hasSocial) score += Number(scoring.site_no_social);
      if (hasBooking) score -= Number(scoring.online_booking_penalty);
    }
    if (lead.email || lead.email_list?.length) score += Number(scoring.email_present);
    if (lead.phone_e164) score += Number(scoring.phone_present);
    const recent = recencyPoints(lead.latest_review_date, now);
    if (recent >= 15) score += Number(scoring.recent_reviews);
    else if (recent === 0) score -= 4;
    score += TIER_POINTS[String(lead.area_tier || 'C').toUpperCase()] ?? -5;
    score += TYPE_POINTS[businessType] ?? 1;
    const isClosed = lead.closed === 'yes' || /closed/i.test(lead.business_status || '');
    const isCompetitor = (config.competitor_types || DEFAULTS.competitor_types).includes(businessType);
    const structuralExcluded = hasAny(`${lead.category || ''} ${lead.name || ''}`, config.structural_exclusions || DEFAULTS.structural_exclusions);
    const excluded = isLocalityNoise(lead.name) || structuralExcluded || (!isMtkCodexBusiness(lead, config) && !isCompetitor);
    if (isClosed || excluded) score = 0;
    else if (isCompetitor) score = Math.max(0, Math.min(score, Number(scoring.competitor_cap)));
    else if (businessType === 'Other') score = Math.min(score, 30);
    score = isClosed || excluded ? 0 : Math.max(0, Math.min(score, 100));
    const tier = isClosed ? 'Closed' : score >= 75 ? 'A' : score >= 55 ? 'B' : 'C';
    const productCodes = industry && PRODUCT_CODES[industry.id] ? [PRODUCT_CODES[industry.id]] : [];
    const reasons = [];
    if (!hasWebsite) reasons.push('No website found');
    if (hasSocial && !hasWebsite) reasons.push('Social profile link found on business website');
    if (count >= 150) reasons.push(`Established business (${count} listing ratings)`);
    else if (count >= 20) reasons.push(`Growing listing count (${count})`);
    if (stars >= 4.5) reasons.push(`High rating (${stars})`);
    if (lead.email || lead.email_list?.length) reasons.push('Email available');
    if (lead.phone_e164) reasons.push('Valid phone available');
    if (isCompetitor) reasons.push('Software/IT competitor; score capped');
    if (excluded) reasons.push('Excluded business or locality/place card');
    const result = {
      ...lead,
      icp: 'mtkcodex',
      business_type: businessType,
      industry: industry?.id || lead.industry || 'other',
      products: productCodes.length ? productCodes : lead.products || [],
      lead_score: score,
      lead_tier: tier,
      priority: tier === 'A' ? 'High' : tier === 'B' ? 'Medium' : tier === 'Closed' ? 'Suppress' : 'Low',
      recommended_pitch: industry?.pitch || lead.recommended_pitch || 'MTK Codex: business software and automation consultation.',
      growth_score: growth(lead, count, stars, now),
      growth_level: growth(lead, count, stars, now) >= 70 ? 'High' : growth(lead, count, stars, now) >= 45 ? 'Medium' : 'Low',
      fit_reasons: reasons.join('; '),
      has_website: hasWebsite ? 'yes' : 'no',
      has_online_booking: hasBooking ? 'yes' : lead.has_online_booking === 'no' || lead.has_online_booking === false ? 'no' : 'unknown',
      has_social: hasSocial,
      excluded
    };
    return result;
  }
  MTK.SCORE_DEFAULTS = DEFAULTS;
  MTK.classifyBusinessType = classifyBusinessType;
  MTK.isMtkCodexBusiness = isMtkCodexBusiness;
  MTK.isLocalityNoise = isLocalityNoise;
  MTK.matchIndustry = matchIndustry;
  MTK.scoreLead = scoreLead;
})();
