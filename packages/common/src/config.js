/** Truy cập biến môi trường có kiểm tra, fail-fast khi thiếu cấu hình bắt buộc. */
export function env(key, fallback = undefined) {
  const v = process.env[key];
  if (v === undefined || v === '') {
    if (fallback === undefined) throw new Error(`Missing required env var: ${key}`);
    return fallback;
  }
  return v;
}
export const envInt = (k, f) => parseInt(env(k, String(f)), 10);
export const envBool = (k, f = false) => ['1', 'true', 'yes'].includes(env(k, String(f)).toLowerCase());
