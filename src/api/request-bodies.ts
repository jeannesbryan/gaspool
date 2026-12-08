/**
 * Bentuk body JSON yang dikirim klien ke endpoint di `api.ts`.
 *
 * ⚠️ Ini **kontrak**, bukan validasi. Tidak satu pun tipe di sini diperiksa saat
 * runtime: isinya tetap JSON mentah dari klien, dan handler tetap merapikannya
 * sendiri dengan `String()`, `Number()`, `Array.isArray()`, dan
 * `normalize*()`. Karena itu field yang nilainya belum pasti ditulis `unknown`,
 * bukan `string`/`number` — supaya TypeScript memaksa normalisasi eksplisit dan
 * tidak ada yang mengira nilainya sudah bersih.
 *
 * Kenapa tidak `any`: sejak hono 5, `c.req.json()` mengembalikan `unknown`.
 * `as any` memang membuat typecheck hijau, tapi juga mematikan pemeriksaan nama
 * field — salah tulis `is_favorit` akan lolos jadi bug runtime. Dengan tipe di
 * sini, nama field salah tetap jadi error saat typecheck.
 *
 * Field ditandai `?` kalau handler memang menanganinya saat tidak dikirim
 * (mis. `body?.notes !== undefined`). Field tanpa `?` adalah yang handler pakai
 * langsung tanpa penjagaan, jadi klien wajib mengirimnya.
 */

/** `POST /route_plan` — rute dibuat lewat OpenRouteService. */
export type RoutePlanBody = {
  /** Titik rute; handler menerima dua nama lama, `waypoints` atau `points`. */
  waypoints?: unknown;
  points?: unknown;
  /** Profil ORS; hanya nilai di daftar putih yang dipakai. */
  profile?: unknown;
  /** Alternatif `profile`, mis. `ride`/`run`. */
  activity_type?: unknown;
  name?: unknown;
  checkpoints?: unknown;
};

/** `POST /route_plan_gpx` — rute diimpor dari GPX, dinormalkan `normalizeGPXRoute`. */
export type GpxRouteBody = {
  points?: unknown;
  coordinates?: unknown;
  profile?: unknown;
  activity_type?: unknown;
  name?: unknown;
  checkpoints?: unknown;
};

/** `POST /route_plan/:id/favorite` — UI mengirim boolean, `1`, atau `"1"`. */
export type RouteFavoriteBody = {
  is_favorite?: boolean | number | string;
};

/** `POST /peleton_route` — menautkan room Peleton ke sebuah rute. */
export type PeletonRouteBody = {
  room?: unknown;
  route_id?: unknown;
  /** Nama lama di UI; handler menerima keduanya. */
  routeId?: unknown;
};

/** `PUT /route_plan/:id` — ganti nama rute. */
export type RouteRenameBody = {
  name?: unknown;
};

/**
 * `POST /` (simpan aktivitas, dikirim bertahap per chunk).
 *
 * `total_chunks`, `distance`, dan `duration` sengaja tidak opsional: handler
 * memakainya langsung untuk aritmetika (`chunk_index === total_chunks - 1`,
 * `duration > 0`, dibagi ke km/jam) tanpa penjagaan, jadi body tanpa angka itu
 * memang bukan body yang valid. `uuid` dan `chunk_index` tetap opsional karena
 * keduanya diperiksa eksplisit sebelum dipakai.
 */
export type RideSaveBody = {
  uuid?: string;
  chunk_index?: number;
  total_chunks: number;
  points?: unknown;
  name?: unknown;
  distance: number;
  duration: number;
  activity_type?: unknown;
  avg_temp?: number;
  total_elevation?: number;
  max_speed?: number;
  participants?: unknown;
  source?: unknown;
  stages?: unknown;
  rest_blocks?: unknown;
  nutrition_summary?: unknown;
  signal_logs?: unknown;
  finish_review?: unknown;
  skipped_clock_gap_seconds?: unknown;
  live_clock?: unknown;
  start_date?: unknown;
  finish_date?: unknown;
  start_timezone_offset_min?: unknown;
  finish_timezone_offset_min?: unknown;
  start_timezone_name?: unknown;
  finish_timezone_name?: unknown;
  planned_route_id?: unknown;
  is_public?: boolean | number | string;
};

/** `POST /activity_doctor/:id/apply` — perbaikan otomatis butuh konfirmasi eksplisit. */
export type DoctorApplyBody = {
  confirm_auto_repair?: boolean | string;
  confirm?: boolean | string;
  expected_actions?: unknown;
  /** Nama lama (camelCase) yang masih dikirim UI. */
  expectedActions?: unknown;
};

/** `PUT /activity_doctor/:id` / `POST /rides/:id/update` — ubah nama atau catatan. */
export type RideUpdateBody = {
  name?: unknown;
  notes?: unknown;
};

/** `POST /ride_visibility/:id` — sama seperti favorite: boolean, `1`, atau `"1"`. */
export type RideVisibilityBody = {
  is_public?: boolean | number | string;
};

/** `POST /segments` — potong segmen pribadi dari sebuah aktivitas. */
export type SegmentCreateBody = {
  source_ride_id?: unknown;
  /** Nama lama; handler menerima keduanya. */
  ride_id?: unknown;
  start_index?: unknown;
  end_index?: unknown;
  name?: unknown;
};

/** `PUT /segments/:id` — ganti nama segmen. */
export type SegmentRenameBody = {
  name?: unknown;
};

/** `POST /live_start` — tautan siaran solo. */
export type LiveStartBody = {
  user?: unknown;
};

/**
 * `POST /radar_sync` — posisi peserta Peleton.
 *
 * `lat`/`lng`/`speed` bertipe `number` karena handler memakai nilainya sebagai
 * angka (disimpan apa adanya ke KV dan dihitung di `appendRadarTrailPoint`),
 * bukan karena sudah divalidasi. Rentangnya tetap diperiksa di sana.
 */
export type RadarSyncBody = {
  room?: unknown;
  user?: unknown;
  lat?: number;
  lng?: number;
  speed?: number;
};

/** `POST /radio_cleanup` — hapus rekaman radio satu room. */
export type RadioCleanupBody = {
  room?: unknown;
};
