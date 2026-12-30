// Kinds of clothes. Names are what is saved with each item, so never rename one: change LABELS instead.
// Each line: name, part of the outfit, usual formality (1 to 5), usual weather.
const HM = ['Hot', 'Mild'], MC = ['Mild', 'Cool'], C = ['Cool'], H = ['Hot'], ANY = ['Hot', 'Mild', 'Cool'];
const EVERYWHERE = [
  ['Shirt', 'top', 3, ANY], ['T-shirt', 'top', 2, H], ['Polo', 'top', 2, HM], ['Blouse', 'top', 3, HM], ['Tank top', 'top', 1, H], ['Native top', 'top', 4, HM],
  ['Trousers', 'bottom', 3, ANY], ['Jeans', 'bottom', 2, ANY], ['Shorts', 'bottom', 1, H], ['Skirt', 'bottom', 3, HM], ['Leggings', 'bottom', 1, MC], ['Joggers', 'bottom', 1, MC], ['Native trousers', 'bottom', 4, HM],
  ['Dress', 'full', 3, HM], ['Jumpsuit', 'full', 3, HM], ['Native set', 'full', 4, HM],
  ['Suit jacket', 'outer', 5, MC], ['Blazer', 'outer', 4, MC], ['Jacket', 'outer', 2, MC], ['Coat', 'outer', 3, C], ['Raincoat', 'outer', 3, ['Mild', 'Cool', 'Rain-safe']], ['Sweater', 'outer', 2, MC], ['Hoodie', 'outer', 1, MC], ['Cardigan', 'outer', 3, MC], ['Waistcoat', 'outer', 4, MC],
  ['Shoes', 'footwear', 4, ANY], ['Trainers', 'footwear', 2, ANY], ['Boots', 'footwear', 3, MC], ['Heels', 'footwear', 4, HM], ['Sandals', 'footwear', 2, H], ['Slippers', 'footwear', 1, H],
  ['Belt', 'accessory', 3, HM], ['Tie', 'accessory', 4, HM], ['Cap', 'accessory', 1, HM], ['Hat', 'accessory', 2, HM], ['Scarf', 'accessory', 3, C], ['Headscarf', 'accessory', 3, ANY], ['Gloves', 'accessory', 2, C],
  ['Jewellery', 'accessory', 3, ANY], ['Watch', 'accessory', 3, HM], ['Bag', 'accessory', null, HM], ['Other', 'accessory', null, HM]
];
// Traditional clothes with their own name. Offered first in these countries, and to anyone who asks to see them all.
const REGIONAL = [
  ['Agbada', 'full', 5, HM, 'NG BJ TG GH SN'], ['Kaftan', 'full', 4, HM, 'NG GH BJ TG CI SN ML NE BF GM GN SL LR CM MA DZ TN EG'], ['Senator set', 'full', 4, HM, 'NG'],
  ['Dashiki', 'top', 3, HM, 'GH TG BJ CI'], ['Kitenge dress', 'full', 4, HM, 'KE TZ UG RW BI ZM CD MW MZ'], ['Kanzu', 'full', 4, HM, 'UG TZ KE'], ['Habesha kemis', 'full', 5, HM, 'ET ER'],
  ['Kurta', 'top', 4, HM, 'IN PK BD NP LK'], ['Sari', 'full', 5, HM, 'IN BD NP LK MU'], ['Salwar kameez', 'full', 4, HM, 'IN PK BD NP AF'], ['Lehenga', 'full', 5, HM, 'IN PK BD NP'], ['Sherwani', 'full', 5, HM, 'IN PK BD'],
  ['Abaya', 'full', 4, HM, 'SA AE QA KW BH OM YE IQ JO EG SD LY SO DJ'], ['Thobe', 'full', 4, HM, 'SA AE QA KW BH OM YE IQ JO SD LY'], ['Djellaba', 'full', 4, HM, 'MA DZ TN'],
  ['Kimono', 'full', 5, HM, 'JP'], ['Yukata', 'full', 3, H, 'JP'], ['Hanbok', 'full', 5, HM, 'KR'], ['Qipao', 'full', 5, HM, 'CN HK TW MO SG MY'], ['Ao dai', 'full', 5, HM, 'VN'],
  ['Batik shirt', 'top', 4, HM, 'ID MY SG BN'], ['Kebaya', 'top', 5, HM, 'ID MY SG BN'], ['Sarong', 'bottom', 3, HM, 'ID MY SG BN LK MV MM'], ['Barong', 'top', 5, HM, 'PH'],
  ['Guayabera', 'top', 4, HM, 'MX CU CO PR DO PA'], ['Poncho', 'outer', 3, MC, 'PE BO EC CL AR CO MX'], ['Kilt', 'bottom', 5, MC, 'GB'], ['Dirndl', 'full', 4, HM, 'DE AT'], ['Lederhosen', 'bottom', 3, HM, 'DE AT']
].map(([n, s, f, w, cc]) => [n, s, f, w, cc.split(' ')]);
const ALL = [...EVERYWHERE, ...REGIONAL];
export const SLOT_OF = Object.fromEntries(ALL.map(c => [c[0], c[1]]));
export const USUAL_FORMALITY = Object.fromEntries(ALL.filter(c => c[2]).map(c => [c[0], c[2]]));
export const USUAL_WEATHER = Object.fromEntries(ALL.map(c => [c[0], c[3]]));
export const TRADITIONAL = new Set(['Native top', 'Native trousers', 'Native set', ...REGIONAL.map(c => c[0])]);

// "Native" is the everyday word in Nigeria. Everywhere else the same clothes are called traditional.
const LABELS = { 'Native top': 'Traditional top', 'Native trousers': 'Traditional trousers', 'Native set': 'Traditional outfit' };
export const clothesLabel = (name, country) => country === 'NG' ? name : LABELS[name] || name;

/** Names to offer: the worldwide ones, this country's own, and any already in the wardrobe. `all` adds every country's. */
export const clothesFor = (country, used, all) => ALL.filter(c => !c[4] || all || c[4].includes(country) || used.includes(c[0])).map(c => c[0]);

const ANKARA = 'NG GH BJ TG CI SN ML NE BF GM GN SL LR CM GA CG CD KE TZ UG RW BI ZM MW MZ AO ZA ZW'.split(' ');
export const fabricsFor = (country, used) => ['Cotton', 'Linen', 'Wool', 'Silk', 'Polyester', 'Lace', 'Ankara', 'Leather', 'Suede', 'Denim', 'Other'].filter(f => f !== 'Ankara' || ANKARA.includes(country) || f === used);
