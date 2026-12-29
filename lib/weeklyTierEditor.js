import { MAX_AUTO_TIERS, MAX_TIER_POINTS, normalizePointAutoTiers } from './pointAutoRules.js';

// Keep empty inputs editable until validation. Stored tiers are always integer minutes.
export function toTierDraft(tiers = []) {
  return normalizePointAutoTiers(tiers).reverse().map(({ minMinutes, points, label }) => ({
    hours: String(Math.floor(minMinutes / 60)), minutes: String(minMinutes % 60), points: String(points), label,
  }));
}

function validInteger(value, min, max) {
  return /^\d+$/.test(String(value)) && Number(value) >= min && Number(value) <= max;
}

export function readTierDraft(rows) {
  if (!Array.isArray(rows) || rows.length > MAX_AUTO_TIERS) return { error: '구간은 최대 ' + MAX_AUTO_TIERS + '개까지 설정할 수 있습니다.' };
  const tiers = [];
  const seen = new Map();
  for (const [index, row] of rows.entries()) {
    const n = index + 1;
    if (!validInteger(row?.hours, 0, 168) || !validInteger(row?.minutes, 0, 59)) {
      return { error: n + '번째 구간의 시간과 분을 정수로 입력하세요. 분은 0~59까지입니다.' };
    }
    const minMinutes = Number(row.hours) * 60 + Number(row.minutes);
    if (minMinutes > 7 * 24 * 60) return { error: n + '번째 구간이 한 주의 전체 시간인 168시간을 넘습니다.' };
    if (!validInteger(row.points, 1, MAX_TIER_POINTS)) return { error: n + '번째 구간의 상점은 1~' + MAX_TIER_POINTS + '점 사이의 정수로 입력하세요.' };
    if (seen.has(minMinutes)) return { error: seen.get(minMinutes) + '번째와 ' + n + '번째 구간의 기준 시간이 같습니다. 서로 다른 시간을 입력하세요.' };
    seen.set(minMinutes, n);
    tiers.push({ minMinutes, points: Number(row.points), label: String(row.label || '').trim() });
  }
  return { tiers: normalizePointAutoTiers(tiers) };
}
