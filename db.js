/**
 * IndexedDB 기반 차계부 저장소
 *
 * 누계 업데이트 규칙:
 *  - 일 누계: 저장 버튼 클릭마다 업데이트 (dailyTrips 합산)
 *  - 월 누계: 매일 자정에 당일 총거리를 monthlyByYearMonth에 누적
 *  - 연 누계: 월말 자정에 당월 monthlyByYearMonth를 annualByYear에 누적
 */

const DB_NAME = 'CarLogDB';
const DB_VERSION = 4;  // 버전 올려서 기존 DB 초기화
const STORE_VEHICLE_FILES = 'vehicleFiles';

let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    if (db) { resolve(db); return; }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => { db = req.result; resolve(db); };
    req.onupgradeneeded = (e) => {
      const database = e.target.result;
      // 기존 스토어 삭제 후 재생성 → DB 초기화
      if (database.objectStoreNames.contains(STORE_VEHICLE_FILES)) {
        database.deleteObjectStore(STORE_VEHICLE_FILES);
      }
      database.createObjectStore(STORE_VEHICLE_FILES, { keyPath: 'vehicleId' });
    };
  });
}

function yearMonthKey(year, month) {
  return `${year}_${String(month).padStart(2, '0')}`;
}

/** "YYYY_MM_DD" → Date */
function parseDateKey(str) {
  const [y, m, d] = str.split('_').map(Number);
  return new Date(y, m - 1, d);
}

/** Date → "YYYY_MM_DD" */
function formatDateKey(d) {
  return `${d.getFullYear()}_${String(d.getMonth() + 1).padStart(2, '0')}_${String(d.getDate()).padStart(2, '0')}`;
}

/** 오늘 날짜 키 "YYYY_MM_DD" */
function todayKey() {
  return formatDateKey(new Date());
}

/** 해당 날짜가 그 달의 말일인지 확인 */
function isLastDayOfMonth(year, month, day) {
  return day === new Date(year, month, 0).getDate();
}

/** 빈 차량 파일 구조 */
function createEmptyFile(vehicleId) {
  return {
    vehicleId,
    lastOpenedAt: 0,
    lastDailyRolloverDate: '',  // 마지막으로 일→월 처리한 날 "YYYY_MM_DD"
    annualByYear: {},           // { "2026": 1234.5 } 월말 자정에만 업데이트
    monthlyByYearMonth: {},     // { "2026_02": 100.5 } 매일 자정에 업데이트
    dailyTrips: {},             // { "2026_02_24": [trip, ...] } 당일 기록만
  };
}

/**
 * 자정 롤오버 처리
 *  - 마지막 처리일 다음날부터 어제까지 각 날짜를 순서대로 처리
 *  - 당일 트립 합계 → monthlyByYearMonth 누적 → dailyTrips 삭제
 *  - 말일이면 monthlyByYearMonth → annualByYear 누적
 */
function performRollover(file) {
  const todayStr = todayKey();
  const dailyTrips = Object.assign({}, file.dailyTrips || {});
  const monthlyByYearMonth = Object.assign({}, file.monthlyByYearMonth || {});
  const annualByYear = Object.assign({}, file.annualByYear || {});
  let lastRollover = file.lastDailyRolloverDate || '';

  let datesToProcess = [];

  if (lastRollover) {
    const start = new Date(parseDateKey(lastRollover).getTime() + 86400000);
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    yesterday.setHours(0, 0, 0, 0);
    let cur = new Date(start);
    cur.setHours(0, 0, 0, 0);
    while (cur <= yesterday) {
      datesToProcess.push(formatDateKey(cur));
      cur = new Date(cur.getTime() + 86400000);
    }
  } else {
    // 처음 실행: dailyTrips에 있는 과거 날짜만 처리
    datesToProcess = Object.keys(dailyTrips).filter((k) => k < todayStr).sort();
  }

  if (datesToProcess.length === 0) return file;

  datesToProcess.forEach((dateKey) => {
    const d = parseDateKey(dateKey);
    const year = d.getFullYear();
    const month = d.getMonth() + 1;
    const day = d.getDate();
    const mKey = yearMonthKey(year, month);

    const trips = dailyTrips[dateKey] || [];
    const dayTotal = Math.round(trips.reduce((a, t) => a + (t.distanceKm || 0), 0) * 10) / 10;

    // 월 누계에 당일 합계 추가
    monthlyByYearMonth[mKey] = Math.round(((monthlyByYearMonth[mKey] || 0) + dayTotal) * 10) / 10;

    // 당일 트립 기록은 삭제하지 않음 → 운행기록 창에서 계속 조회 가능

    // 말일이면 월 누계 → 연 누계
    if (isLastDayOfMonth(year, month, day)) {
      const yKey = String(year);
      annualByYear[yKey] = Math.round(((annualByYear[yKey] || 0) + monthlyByYearMonth[mKey]) * 10) / 10;
    }

    lastRollover = dateKey;
  });

  return {
    ...file,
    dailyTrips,
    monthlyByYearMonth,
    annualByYear,
    lastDailyRolloverDate: lastRollover,
  };
}

/** 차량 파일 조회 (롤오버 처리 후 반환) */
async function getVehicleFile(vehicleId) {
  const idb = await openDB();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(STORE_VEHICLE_FILES, 'readonly');
    const req = tx.objectStore(STORE_VEHICLE_FILES).get(vehicleId);
    req.onsuccess = () => {
      let file = req.result;
      if (!file) { resolve(null); return; }
      file = performRollover(file);
      resolve(file);
    };
    req.onerror = () => reject(req.error);
  });
}

/** 차량 파일 저장 */
async function saveVehicleFile(file) {
  const idb = await openDB();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(STORE_VEHICLE_FILES, 'readwrite');
    tx.objectStore(STORE_VEHICLE_FILES).put(file);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** 차량 등록: 새 파일 생성 */
async function registerVehicle(vehicleId) {
  const idb = await openDB();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(STORE_VEHICLE_FILES, 'readwrite');
    const store = tx.objectStore(STORE_VEHICLE_FILES);
    store.get(vehicleId).onsuccess = (e) => {
      if (e.target.result) { resolve(); return; }
      store.put(createEmptyFile(vehicleId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
  });
}

/** 저장된 차량 ID 목록 */
async function getVehicleIds() {
  const idb = await openDB();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(STORE_VEHICLE_FILES, 'readonly');
    const req = tx.objectStore(STORE_VEHICLE_FILES).getAll();
    req.onsuccess = () => {
      resolve((req.result || []).map((r) => r.vehicleId).sort());
    };
    req.onerror = () => reject(req.error);
  });
}

/** 최근 차량 ID (lastOpenedAt 최대) */
async function getRecentVehicleId() {
  const idb = await openDB();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(STORE_VEHICLE_FILES, 'readonly');
    const req = tx.objectStore(STORE_VEHICLE_FILES).getAll();
    req.onsuccess = () => {
      const list = req.result || [];
      if (!list.length) { resolve(null); return; }
      const used = list.filter((r) => r.lastOpenedAt > 0);
      if (!used.length) { resolve(null); return; }
      const best = used.reduce((a, b) => (a.lastOpenedAt >= b.lastOpenedAt ? a : b));
      resolve(best.vehicleId);
    };
    req.onerror = () => reject(req.error);
  });
}

/** 차량 삭제 */
async function deleteVehicle(vehicleId) {
  const idb = await openDB();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(STORE_VEHICLE_FILES, 'readwrite');
    tx.objectStore(STORE_VEHICLE_FILES).delete(vehicleId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * 해당 월의 모든 운행 기록 (dailyTrips에서 YYYY_MM_* 키를 모아 반환)
 * 롤오버 후에도 삭제하지 않으므로 한 달치 전체 이력을 볼 수 있음
 */
function getMonthTripsFromDailyTrips(file, year, month) {
  if (!file || !file.dailyTrips) return [];
  const prefix = yearMonthKey(year, month) + '_'; // "2026_02_"
  const allTrips = [];
  Object.keys(file.dailyTrips)
    .filter((k) => k.startsWith(prefix))
    .forEach((k) => {
      const trips = file.dailyTrips[k] || [];
      allTrips.push(...trips);
    });
  return allTrips;
}

/** 오늘의 운행 기록 */
function getTodayTripsFromFile(file) {
  if (!file || !file.dailyTrips) return [];
  return (file.dailyTrips[todayKey()] || []).slice();
}

/** 일 누계: 오늘 저장된 트립 합산 */
function getDailyCumulativeFromFile(file) {
  if (!file) return 0;
  const trips = (file.dailyTrips || {})[todayKey()] || [];
  return Math.round(trips.reduce((a, t) => a + (t.distanceKm || 0), 0) * 10) / 10;
}

/** 월 누계: 자정 처리된 값만 (오늘 주행분은 제외, 자정 이후 반영) */
function getMonthlyCumulativeFromFile(file, year, month) {
  if (!file) return 0;
  return (file.monthlyByYearMonth || {})[yearMonthKey(year, month)] || 0;
}

/** 연 누계 */
function getAnnualCumulativeFromFile(file, year) {
  if (!file) return 0;
  return (file.annualByYear || {})[String(year)] || 0;
}
