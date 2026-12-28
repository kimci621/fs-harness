const DAY = 86_400_000;
// Нерабочие праздники с постоянной датой, «ММ-ДД».
// ponytail: переносов выходных тут нет, производственный календарь сюда не тянем. Мешает - брать список из конфига.
const HOLIDAYS = new Set(['01-01', '01-02', '01-03', '01-04', '01-05', '01-06', '01-07', '01-08', '02-23', '03-08', '05-01', '05-09', '06-12', '11-04']);
const FROM_HOUR = 10;
const TO_HOUR = 18;

const two = (n) => String(n).padStart(2, '0');
// «ГГГГ-ММ-ДД» по местному времени.
export const localDay = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
export const dayMonth = (ms) => { const d = new Date(ms); return `${two(d.getDate())}.${two(d.getMonth() + 1)}`; };

export function isWorkday(ms) {
  const d = new Date(ms);
  return ![0, 6].includes(d.getDay()) && !HOLIDAYS.has(`${two(d.getMonth() + 1)}-${two(d.getDate())}`);
}

const midnight = (ms, days = 0) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime(); };

// Сколько полных рабочих дней прошло: пятница вечер → понедельник вечер - один.
export function workdaysBetween(from, to) {
  let n = 0;
  // Конец отрезка берём по тому же времени суток: иначе «вчера вечером» утром уже считалось бы днём.
  for (let t = from + DAY; t <= to; t += DAY) if (isWorkday(t)) n += 1;
  return n;
}

// 0 - сейчас рабочее время, иначе сколько миллисекунд до его начала.
export function untilWork(now) {
  const h = new Date(now).getHours();
  if (isWorkday(now) && h >= FROM_HOUR && h < TO_HOUR) return 0;
  let days = isWorkday(now) && h < FROM_HOUR ? 0 : 1;
  while (!isWorkday(midnight(now, days))) days += 1;
  return midnight(now, days) + FROM_HOUR * 3600_000 - now;
}
