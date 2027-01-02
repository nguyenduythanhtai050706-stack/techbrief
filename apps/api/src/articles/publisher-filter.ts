// The patterns use syntax shared by JS and PostgreSQL.
const wired = '^https?://(www[.])?wired[.]com/';
const couponPath =
  wired +
  '(coupons?(/|$)|story/[^/?#]*-(coupons?(-codes?)?|promo-codes?|discount-codes?)(/|[?#]|$))';
const couponTitle = '(^| )(coupons?|promo|discount) codes?([ :|]|$)';
const publisher = new RegExp(wired, 'i');
const path = new RegExp(couponPath, 'i');
const headline = new RegExp(couponTitle, 'i');

export function wiredCoupon(url: string, title: string) {
  return path.test(url) || (publisher.test(url) && headline.test(title));
}

export const couponSql = `article.canonical_url ~* '${couponPath}' OR
  (article.canonical_url ~* '${wired}' AND article.title ~* '${couponTitle}')`;
